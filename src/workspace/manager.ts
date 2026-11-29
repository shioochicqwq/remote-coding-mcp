import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { isRepoAllowed, type ServerConfig } from '../config.js'
import { StateStore, type WorkspaceRecord } from './store.js'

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
  constructor(
    private readonly config: ServerConfig,
    private readonly store: StateStore,
  ) {}

  async init(): Promise<void> {
    await fs.mkdir(path.join(this.config.dataDir, 'workspaces'), { recursive: true })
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
  }): Promise<WorkspaceRecord> {
    const repo = input.repository.trim()
    this.assertRepoAllowed(repo)

    const id = `ws_${crypto.randomBytes(5).toString('hex')}`
    const branch = this.sanitizeBranchName(input.branch ?? `task/${id}`)
    const wsRoot = path.join(this.config.dataDir, 'workspaces', id)
    const checkoutDir = path.join(wsRoot, 'checkout')
    await fs.mkdir(wsRoot, { recursive: true })

    // Remote URL never contains embedded credentials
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

  async listWorkspaces(): Promise<WorkspaceRecord[]> {
    return this.store.listWorkspaces()
  }

  async requireWorkspace(workspaceId: string): Promise<WorkspaceRecord> {
    const ws = await this.store.getWorkspace(workspaceId)
    if (!ws) {
      throw new Error(
        `Workspace "${workspaceId}" not found. Call list_workspaces to inspect available workspaces or open_workspace to create one.`,
      )
    }
    this.assertRepoAllowed(ws.repository)
    return ws
  }

  async getWorkspaceStatus(workspaceId: string): Promise<{
    workspace: WorkspaceRecord
    currentBranch: string
    headCommit: string
    aheadBehind: string
    dirty: boolean
    shortStatus: string
    recentCommits: string
  }> {
    const ws = await this.requireWorkspace(workspaceId)
    return this.store.withWorkspaceLock(ws.id, async () => {
      const [branchRes, headRes, statusRes, logRes] = await Promise.all([
        runControlGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: ws.checkoutDir }),
        runControlGit(['rev-parse', '--short', 'HEAD'], { cwd: ws.checkoutDir }),
        runControlGit(['status', '--porcelain=v1'], { cwd: ws.checkoutDir }),
        runControlGit(['log', '--oneline', '-n', '5'], { cwd: ws.checkoutDir }),
      ])
      const currentBranch = branchRes.stdout.trim()
      const shortStatus = statusRes.stdout.trim()
      const aheadRes = await runControlGit(
        ['rev-list', '--left-right', '--count', `${ws.baseCommit}...HEAD`],
        { cwd: ws.checkoutDir },
      )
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
    opts: { branch?: string; setUpstream?: boolean } = {},
  ): Promise<{ branch: string; headCommit: string; output: string }> {
    const ws = await this.requireWorkspace(workspaceId)
    return this.store.withWorkspaceLock(ws.id, async () => {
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
