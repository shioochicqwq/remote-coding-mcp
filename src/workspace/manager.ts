import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { isRepoAllowed, type ServerConfig } from '../config.js'
import { StateStore, type WorkspaceRecord } from './store.js'
import { GitBroker } from './git-broker.js'
import { runSandbox } from '../runtime/sandbox-runner.js'

const PROTECTED_BRANCHES = new Set(['main', 'master', 'production', 'prod'])

interface GitResult {
  code: number
  stdout: string
  stderr: string
}

/**
 * Runs a control-plane git command with untrusted repo hooks disabled (`core.hooksPath=/dev/null`).
 * When `githubToken` is provided, injects credentials via an ephemeral `GIT_ASKPASS` script
 * that is deleted immediately in `finally` — never stored in `.git/config` or remote URLs.
 */
async function runControlGit(
  args: string[],
  opts: { cwd?: string; githubToken?: string; timeoutMs?: number } = {},
): Promise<GitResult> {
  let askpassDir: string | null = null
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: process.env.HOME ?? os.homedir(),
    GIT_TERMINAL_PROMPT: '0',
  }

  try {
    if (opts.githubToken) {
      askpassDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-askpass-'))
      const askpassFile = path.join(askpassDir, 'askpass.sh')
      const script = [
        '#!/bin/sh',
        'case "$1" in',
        '  *Username*|*username*) printf "%s\\n" "x-access-token" ;;',
        '  *) printf "%s\\n" "$RCM_EPHEMERAL_GH_TOKEN" ;;',
        'esac',
        '',
      ].join('\n')
      await fs.writeFile(askpassFile, script, { mode: 0o700 })
      env.GIT_ASKPASS = askpassFile
      env.RCM_EPHEMERAL_GH_TOKEN = opts.githubToken
    }

    const safeArgs = ['-c', 'core.hooksPath=/dev/null', ...args]

    return await new Promise<GitResult>((resolve, reject) => {
      const proc = spawn('git', safeArgs, {
        cwd: opts.cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stdout = ''
      let stderr = ''
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        proc.kill('SIGKILL')
      }, opts.timeoutMs ?? 120_000)

      proc.stdout.on('data', (c: Buffer) => {
        stdout += c.toString('utf8')
      })
      proc.stderr.on('data', (c: Buffer) => {
        stderr += c.toString('utf8')
      })
      proc.on('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
      proc.on('close', (code) => {
        clearTimeout(timer)
        const sanitize = (s: string) =>
          opts.githubToken ? s.split(opts.githubToken).join('***') : s
        resolve({
          code: timedOut ? 124 : code ?? 1,
          stdout: sanitize(stdout),
          stderr: sanitize(timedOut ? `${stderr}\n[git command timed out]` : stderr),
        })
      })
    })
  } finally {
    if (askpassDir) {
      await fs.rm(askpassDir, { recursive: true, force: true }).catch(() => {})
    }
  }
}

export class WorkspaceManager {
  private readonly broker?: GitBroker
  private readonly isolatedBusy = new Set<string>()

  constructor(
    private readonly config: ServerConfig,
    private readonly store: StateStore,
    testLocalRemotes?: ReadonlyMap<string, string>,
  ) {
    if (config.deploymentProfile === 'isolated') {
      this.broker = new GitBroker({
        rootDir: path.join(config.dataDir, 'git-broker'), allowedRepos: config.allowedRepos, token: config.githubToken,
        workerGit: (checkoutDir, args, stdin, maxOutputBytes, mode = 'rw') => runSandbox({
          workspaceDir: checkoutDir, workspaceMode: mode, command: '/usr/bin/git', args, stdin, maxOutputBytes,
        }),
        testLocalRemotes,
      })
    }
  }

  async init(): Promise<void> {
    await fs.mkdir(this.config.workspaceDir, { recursive: true, mode: 0o700 })
    if (this.broker) {
      const staging = path.join(this.config.dataDir, 'git-broker')
      await fs.mkdir(staging, { recursive: true, mode: 0o700 })
      await fs.access(this.config.workspaceDir, constants.R_OK | constants.W_OK)
      const probe = await fs.mkdtemp(path.join(this.config.workspaceDir, '.probe-'))
      try {
        const result = await runSandbox({ workspaceDir: probe, workspaceMode: 'ro', command: '/usr/bin/true', maxOutputBytes: 1024 })
        if (result.code !== 0) throw new Error('Workspace sandbox launcher failed its startup check.')
      } finally {
        await fs.rmdir(probe)
      }
    }
  }

  reserveWorkspace(id: string): () => void {
    if (!this.broker) return () => {}
    if (this.isolatedBusy.has(id)) throw new Error('Workspace has an active operation; retry after it completes.')
    this.isolatedBusy.add(id)
    return () => { this.isolatedBusy.delete(id) }
  }

  async withWorkspaceLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const release = this.reserveWorkspace(id)
    try {
      return await this.store.withWorkspaceLock(id, fn)
    } finally {
      release()
    }
  }

  private assertRepoAllowed(repo: string): void {
    if (!isRepoAllowed(repo, this.config.allowedRepos)) {
      throw new Error(
        `Repository "${repo}" is not in ALLOWED_REPOS. Authorized patterns: ${this.config.allowedRepos.join(', ') || '(none)'}.`,
      )
    }
  }

  private sanitizeBranchName(raw: string): string {
    const cleaned = raw.trim().replace(/[^a-zA-Z0-9._/-]/g, '-').replace(/\/+/g, '/').replace(/^\//, '').replace(/\/$/, '')
    if (!cleaned || cleaned.includes('..') || cleaned.startsWith('-')) {
      throw new Error(`Invalid branch name: "${raw}".`)
    }
    return cleaned
  }

  async openWorkspace(input: {
    repository: string
    task: string
    baseRef?: string
    branch?: string
    remoteUrlOverride?: string
    principal?: string
  }): Promise<WorkspaceRecord> {
    const repo = input.repository.trim()
    this.assertRepoAllowed(repo)

    const id = `ws_${crypto.randomBytes(12).toString('hex')}`
    const defaultBranch = `task/${id}`
    let branch = this.sanitizeBranchName(input.branch ?? defaultBranch)
    if (this.broker) {
      if (!input.principal || input.remoteUrlOverride) throw new Error('Isolated workspaces require an OAuth owner.')
      const slug = input.branch?.replace(/^task\//, '')
      if (slug !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,78}$/.test(slug)) {
        throw new Error('The optional branch name must be a task slug.')
      }
      branch = slug ? `${defaultBranch}/${slug}` : defaultBranch
    }
    const wsRoot = path.join(this.config.workspaceDir, id)
    const checkoutDir = path.join(wsRoot, 'checkout')
    await fs.mkdir(wsRoot, { mode: 0o700 })
    if (this.broker) {
      await fs.mkdir(checkoutDir, { mode: 0o700 })
      try {
        const { baseCommit, baseRef } = await this.broker.clone({ repository: repo, checkoutDir, branch, baseRef: input.baseRef })
        const now = Date.now()
        const record: WorkspaceRecord = {
          id, repository: repo, principal: input.principal, assignedBranch: branch, baseCommit, baseRef, branch,
          task: input.task.trim(), checkoutDir, createdAt: now, updatedAt: now,
        }
        await this.store.saveWorkspace(record)
        return record
      } catch (err) {
        // Only the newly created parent is trusted; never follow aliases inside the checkout.
        await fs.rm(wsRoot, { recursive: true, force: true }).catch(() => {})
        throw err
      }
    }

    // Development/trusted local mode only. Remote URL never contains embedded credentials
    const cloneUrl = input.remoteUrlOverride ?? `https://github.com/${repo}.git`
    const useToken = cloneUrl.startsWith('https://') ? this.config.githubToken : ''

    const cloneArgs = ['clone', cloneUrl, checkoutDir]
    const cloneRes = await runControlGit(cloneArgs, { githubToken: useToken })
    if (cloneRes.code !== 0) {
      await fs.rm(wsRoot, { recursive: true, force: true }).catch(() => {})
      throw new Error(`git clone failed (exit ${cloneRes.code}): ${cloneRes.stderr.trim() || cloneRes.stdout.trim()}`)
    }

    if (input.baseRef) {
      const checkoutBase = await runControlGit(['checkout', '--detach', input.baseRef], {
        cwd: checkoutDir,
      })
      if (checkoutBase.code !== 0) {
        await fs.rm(wsRoot, { recursive: true, force: true }).catch(() => {})
        throw new Error(
          `Failed to checkout base_ref "${input.baseRef}": ${checkoutBase.stderr.trim()}`,
        )
      }
    }

    const headRes = await runControlGit(['rev-parse', 'HEAD'], { cwd: checkoutDir })
    const baseCommit = headRes.stdout.trim()
    const baseRefRes = await runControlGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: checkoutDir })
    const baseRef = input.baseRef ?? (baseRefRes.stdout.trim() || 'HEAD')

    const branchRes = await runControlGit(['checkout', '-b', branch], { cwd: checkoutDir })
    if (branchRes.code !== 0) {
      await fs.rm(wsRoot, { recursive: true, force: true }).catch(() => {})
      throw new Error(`Failed to create task branch "${branch}": ${branchRes.stderr.trim()}`)
    }

    const now = Date.now()
    const record: WorkspaceRecord = {
      id,
      repository: repo,
      baseCommit,
      baseRef,
      branch,
      task: input.task.trim(),
      checkoutDir,
      createdAt: now,
      updatedAt: now,
    }
    await this.store.saveWorkspace(record)
    return record
  }

  async listWorkspaces(principal?: string): Promise<WorkspaceRecord[]> {
    const workspaces = await this.store.listWorkspaces()
    return !this.broker ? workspaces : workspaces.filter(ws => Boolean(principal && ws.principal === principal))
  }

  async requireWorkspace(workspaceId: string, principal?: string): Promise<WorkspaceRecord> {
    const ws = await this.store.getWorkspace(workspaceId)
    if (!ws || (this.broker && (!principal || ws.principal !== principal ||
        !/^ws_[a-f0-9]{24}$/.test(workspaceId) || ws.checkoutDir !== path.join(this.config.workspaceDir, workspaceId, 'checkout')))) {
      throw new Error(
        `Workspace "${workspaceId}" not found. Call list_workspaces to inspect available workspaces or open_workspace to create one.`,
      )
    }
    this.assertRepoAllowed(ws.repository)
    return ws
  }

  async getWorkspaceStatus(workspaceId: string, principal?: string): Promise<{
    workspace: WorkspaceRecord
    currentBranch: string
    headCommit: string
    aheadBehind: string
    dirty: boolean
    shortStatus: string
    recentCommits: string
  }> {
    const ws = await this.requireWorkspace(workspaceId, principal)
    const git = async (args: string[]): Promise<GitResult> => {
      if (!this.broker) return runControlGit(args, { cwd: ws.checkoutDir })
      const { code, stdout, stderr } = await runSandbox({
        workspaceDir: ws.checkoutDir, workspaceMode: 'ro', command: '/usr/bin/git',
        args: ['--no-optional-locks', '--no-pager', '-c', 'core.hooksPath=/dev/null', ...args],
        maxOutputBytes: 64 * 1024, timeoutMs: 10_000,
      })
      return { code, stdout: stdout.toString('utf8'), stderr: stderr.toString('utf8') }
    }
    return this.withWorkspaceLock(ws.id, async () => {
      const branchRes = await git(['rev-parse', '--abbrev-ref', 'HEAD'])
      const headRes = await git(['rev-parse', '--short', 'HEAD'])
      const statusRes = await git(['status', '--porcelain=v1'])
      const logRes = await git(['log', '--oneline', '-n', '5'])
      if (this.broker && [branchRes, headRes, statusRes, logRes].some(result => result.code !== 0)) {
        throw new Error('Cannot read Git status from this workspace')
      }
      const currentBranch = branchRes.stdout.trim()
      const shortStatus = statusRes.stdout.trim()
      const aheadRes = await git(['rev-list', '--left-right', '--count', `${ws.baseCommit}...HEAD`])
      const aheadBehind = aheadRes.code === 0 ? aheadRes.stdout.trim().replace(/\s+/, ' behind / ') + ' ahead (vs baseCommit)' : 'unknown'

      return {
        workspace: ws,
        currentBranch,
        headCommit: headRes.stdout.trim(),
        aheadBehind,
        dirty: shortStatus.length > 0,
        shortStatus,
        recentCommits: logRes.stdout.trim(),
      }
    })
  }

  async pushBranch(
    workspaceId: string,
    opts: { branch?: string; setUpstream?: boolean; principal?: string } = {},
  ): Promise<{ branch: string; headCommit: string; output: string }> {
    const ws = await this.requireWorkspace(workspaceId, opts.principal)
    return this.withWorkspaceLock(ws.id, async () => {
      if (this.broker) {
        if (!ws.assignedBranch) throw new Error('Workspace has no trusted branch assignment')
        if (opts.branch && opts.branch !== ws.assignedBranch) throw new Error('Only the assigned task branch can be pushed')
        const result = await this.broker.publish({ repository: ws.repository, checkoutDir: ws.checkoutDir,
          assignedBranch: ws.assignedBranch, branch: opts.branch, setUpstream: opts.setUpstream, baseCommit: ws.baseCommit })
        await this.store.saveWorkspace({ ...ws, updatedAt: Date.now() })
        return result
      }
      const curBranchRes = await runControlGit(['rev-parse', '--abbrev-ref', 'HEAD'], {
        cwd: ws.checkoutDir,
      })
      const targetBranch = opts.branch ? this.sanitizeBranchName(opts.branch) : curBranchRes.stdout.trim()

      if (!targetBranch || targetBranch === 'HEAD') {
        throw new Error('Cannot push detached HEAD. Switch to a task branch first.')
      }

      if (PROTECTED_BRANCHES.has(targetBranch.toLowerCase()) && !this.config.allowProtectedBranchPush) {
        throw new Error(
          `Refusing to push directly to protected branch "${targetBranch}". Push to your assigned task branch "${ws.branch}" and open a Pull Request.`,
        )
      }

      const remoteRes = await runControlGit(['remote', 'get-url', 'origin'], { cwd: ws.checkoutDir })
      const remoteUrl = remoteRes.stdout.trim()
      const useToken = remoteUrl.startsWith('https://') ? this.config.githubToken : ''

      const pushArgs = ['push']
      if (opts.setUpstream !== false) pushArgs.push('-u')
      pushArgs.push('origin', `HEAD:refs/heads/${targetBranch}`)

      const pushRes = await runControlGit(pushArgs, {
        cwd: ws.checkoutDir,
        githubToken: useToken,
      })
      if (pushRes.code !== 0) {
        throw new Error(
          `git push failed (exit ${pushRes.code}): ${pushRes.stderr.trim() || pushRes.stdout.trim()}`,
        )
      }

      const headRes = await runControlGit(['rev-parse', '--short', 'HEAD'], { cwd: ws.checkoutDir })
      ws.updatedAt = Date.now()
      ws.branch = targetBranch
      await this.store.saveWorkspace(ws)

      return {
        branch: targetBranch,
        headCommit: headRes.stdout.trim(),
        output: (pushRes.stderr + '\n' + pushRes.stdout).trim(),
      }
    })
  }
}
