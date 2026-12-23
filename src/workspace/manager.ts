import type { RuntimeProviderId } from '../runtime/provider.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { isRepoAllowed, type ServerConfig } from '../config.js'
import { StateStore, type JobRecord, type WorkspaceRecord } from './store.js'
import { hasWorkspaceGrant, WORKSPACE_ID } from './grants.js'
import { listManualClients } from '../auth/client-registry.js'
import { GitBroker, type WorkerGit } from './git-broker.js'
import { runSandbox } from '../runtime/sandbox-runner.js'
import { sandboxStartupProbeDir } from '../runtime/disk.js'

const PROTECTED_BRANCHES = new Set(['main', 'master', 'production', 'prod'])

/** Default upper bound for waiting on a workspace lease before failing closed. */
const DEFAULT_LEASE_TIMEOUT_MS = 60_000

interface GitResult {
  code: number
  stdout: string
  stderr: string
}

/**
 * Workspace lease contract
 * ------------------------
 * Every workspace has one lease namespace with two classes of holder:
 *
 * - `read`  — observation only (Git status, tree measurement, log scans). Any number of
 *             readers may hold a read lease at the same time, but never with a writer.
 * - `write` — exclusive. A background shell job, a publish, a fast-forward or a purge holds
 *             one for its whole duration. A write lease waits for all readers to drain and
 *             blocks new readers until it is released.
 *
 * Ordering is FIFO over a single queue per workspace: a queued writer is not overtaken by a
 * later reader, and readers queued behind a writer are granted together once it releases.
 * This keeps writers from starving, at the cost of momentarily serialising readers behind
 * one waiting writer — the intended trade-off for a control plane with few writers.
 *
 * Deadlock is prevented by two rules:
 * 1. Leases are not reentrant and must not be nested: holding any lease on workspace X and
 *    then acquiring another lease on X throws (detected through AsyncLocalStorage in
 *    `withWorkspaceLease`). Callers that need two operations must serialise them instead.
 * 2. Every acquisition takes a bounded timeout (or an AbortSignal) and every successful
 *    acquisition is released in a `finally`; a timeout or cancellation only removes the
 *    pending waiter and never leaves a half-granted lease behind.
 *
 * `reserveWorkspace` remains as the legacy synchronous bridge used by the job manager: it
 * performs a non-blocking exclusive acquisition (and keeps its historical isolated-profile
 * gate). Adopting `acquireWorkspaceLease(id, 'write')` in the job manager gives the full
 * contract in every deployment profile.
 */
export type WorkspaceLeaseKind = 'read' | 'write'

export interface WorkspaceLeaseOptions {
  /** Omit for the 60 s default; `Infinity` waits until granted. */
  timeoutMs?: number
  /** Cancels a pending acquisition (never a granted lease; release those explicitly). */
  signal?: AbortSignal
}

export interface WorkspaceLease {
  readonly workspaceId: string
  readonly kind: WorkspaceLeaseKind
  /** Idempotent; a second call is a no-op. */
  release(): void
}

export interface WorkspaceLeaseInfo {
  readers: number
  writer: boolean
  waiting: number
}

interface LeaseWaiter {
  kind: WorkspaceLeaseKind
  grant: (lease: WorkspaceLease) => void
  fail: (error: Error) => void
}

interface LeaseState {
  readers: number
  writer: boolean
  queue: LeaseWaiter[]
}

/** Per-workspace reader/writer lease bookkeeping; see the contract above. */
class WorkspaceLeaseRegistry {
  private readonly states = new Map<string, LeaseState>()

  private stateOf(id: string): LeaseState {
    let state = this.states.get(id)
    if (!state) {
      state = { readers: 0, writer: false, queue: [] }
      this.states.set(id, state)
    }
    return state
  }

  private prune(id: string, state: LeaseState): void {
    if (state.readers === 0 && !state.writer && state.queue.length === 0) this.states.delete(id)
  }

  private lease(id: string, kind: WorkspaceLeaseKind): WorkspaceLease {
    const registry = this
    let released = false
    return {
      workspaceId: id,
      kind,
      release() {
        if (released) return
        released = true
        registry.release(id, kind)
      },
    }
  }

  private release(id: string, kind: WorkspaceLeaseKind): void {
    const state = this.states.get(id)
    if (!state) return
    if (kind === 'read') {
      if (state.readers > 0) state.readers -= 1
    } else {
      state.writer = false
    }
    this.drain(id, state)
    this.prune(id, state)
  }

  /** Grants queued waiters strictly in FIFO order. */
  private drain(id: string, state: LeaseState): void {
    while (state.queue.length > 0) {
      const head = state.queue[0]
      if (head.kind === 'write') {
        if (state.writer || state.readers > 0) return
        state.queue.shift()
        state.writer = true
        head.grant(this.lease(id, 'write'))
        continue
      }
      if (state.writer) return
      state.queue.shift()
      state.readers += 1
      head.grant(this.lease(id, 'read'))
    }
  }

  /** Non-blocking exclusive acquisition; `null` means the workspace is busy or has waiters. */
  tryAcquireWrite(id: string): WorkspaceLease | null {
    const state = this.stateOf(id)
    if (state.writer || state.readers > 0 || state.queue.length > 0) {
      this.prune(id, state)
      return null
    }
    state.writer = true
    return this.lease(id, 'write')
  }

  acquire(id: string, kind: WorkspaceLeaseKind, options: WorkspaceLeaseOptions = {}): Promise<WorkspaceLease> {
    const state = this.stateOf(id)
    if (kind === 'read' && !state.writer && state.queue.length === 0) {
      state.readers += 1
      return Promise.resolve(this.lease(id, 'read'))
    }
    if (kind === 'write' && !state.writer && state.readers === 0 && state.queue.length === 0) {
      state.writer = true
      return Promise.resolve(this.lease(id, 'write'))
    }

    return new Promise<WorkspaceLease>((resolve, reject) => {
      let settled = false
      let timer: NodeJS.Timeout | undefined
      let waiter: LeaseWaiter

      const finish = (error?: Error, lease?: WorkspaceLease): void => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
        const index = state.queue.indexOf(waiter)
        if (index >= 0) {
          state.queue.splice(index, 1)
          // Dropping a waiter may unblock the next one; ordering is preserved by `drain`.
          this.drain(id, state)
          this.prune(id, state)
        }
        if (error) reject(error)
        else if (lease) resolve(lease)
        else reject(new Error(`Workspace "${id}" lease waiter finished without a lease.`))
      }
      function onAbort(): void {
        finish(new Error(`The ${kind} lease request for workspace "${id}" was cancelled.`))
      }

      waiter = {
        kind,
        grant: (lease) => finish(undefined, lease),
        fail: (error) => finish(error),
      }

      if (options.signal) {
        if (options.signal.aborted) {
          finish(new Error(`The ${kind} lease request for workspace "${id}" was cancelled.`))
          return
        }
        options.signal.addEventListener('abort', onAbort, { once: true })
      }

      const timeoutMs = options.timeoutMs ?? DEFAULT_LEASE_TIMEOUT_MS
      if (timeoutMs === Infinity) {
        // Wait until a holder releases; the caller keeps the ability to cancel through `signal`.
      } else if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        // Keep this timer referenced: a queued waiter is real pending work, and an unref'd
        // timeout can let an embedding process exit with the promise still unsettled.
        // It stays bounded by timeoutMs (60 s by default) and is cleared on grant/cancel.
        timer = setTimeout(() => {
          finish(new Error(`Timed out after ${timeoutMs} ms waiting for a ${kind} lease on workspace "${id}".`))
        }, timeoutMs)
      } else {
        finish(new Error(`Timed out after ${timeoutMs} ms waiting for a ${kind} lease on workspace "${id}".`))
        return
      }

      state.queue.push(waiter)
      this.drain(id, state)
    })
  }

  info(id: string): WorkspaceLeaseInfo {
    const state = this.states.get(id)
    return state
      ? { readers: state.readers, writer: state.writer, waiting: state.queue.length }
      : { readers: 0, writer: false, waiting: 0 }
  }
}

/**
 * Thin exported wrapper so callers that only hold a manager reference can adopt the lease API
 * without relying on the method name. Equivalent to `workspaces.acquireWorkspaceLease(...)`.
 */
export function acquireWorkspaceLease(
  workspaces: WorkspaceManager,
  workspaceId: string,
  kind: WorkspaceLeaseKind,
  options: WorkspaceLeaseOptions = {},
): Promise<WorkspaceLease> {
  return workspaces.acquireWorkspaceLease(workspaceId, kind, options)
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
    const isWin32 = process.platform === 'win32'
    if (isWin32 && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot
    if (opts.githubToken) {
      askpassDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-askpass-'))
      if (isWin32) {
        const askpassFile = path.join(askpassDir, 'askpass.cmd')
        const script = [
          '@echo off',
          'setlocal EnableDelayedExpansion',
          'set "PROMPT=%~1"',
          'echo !PROMPT! | findstr /I "Username" >nul',
          'if %ERRORLEVEL%==0 (',
          '  echo x-access-token',
          ') else (',
          '  echo !RCM_EPHEMERAL_GH_TOKEN!',
          ')',
          '',
        ].join('\r\n')
        await fs.writeFile(askpassFile, script)
        env.GIT_ASKPASS = askpassFile
      } else {
        const askpassFile = path.join(askpassDir, 'askpass.sh')
        const script = [
          process.platform === 'android' ? `#!${path.join(path.dirname(process.execPath), 'sh')}` : '#!/bin/sh',
          'case "$1" in',
          '  *Username*|*username*) printf "%s\\n" "x-access-token" ;;',
          '  *) printf "%s\\n" "$RCM_EPHEMERAL_GH_TOKEN" ;;',
          'esac',
          '',
        ].join('\n')
        await fs.writeFile(askpassFile, script, { mode: 0o700 })
        env.GIT_ASKPASS = askpassFile
      }
      env.RCM_EPHEMERAL_GH_TOKEN = opts.githubToken
    }

    const nullDevice = isWin32 ? 'NUL' : '/dev/null'
    const safeArgs = ['-c', `core.hooksPath=${nullDevice}`, ...args]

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

/**
 * Full-access worker Git: the trusted broker still owns the credential and the pack handoff, but
 * the checkout-side Git call runs on the host. The environment is fixed and credential-free, and
 * output is bounded so a hostile repository cannot inflate memory through Git diagnostics.
 */
async function runHostWorkerGit(
  checkoutDir: string,
  args: readonly string[],
  stdin: Buffer | undefined,
  maxOutputBytes: number,
): ReturnType<WorkerGit> {
  return new Promise((resolve, reject) => {
    const isWin32 = process.platform === 'win32'
    const isLinux = process.platform === 'linux'
    const androidBin = process.platform === 'android' ? path.dirname(process.execPath) : null
    const nullDevice = isWin32 ? 'NUL' : '/dev/null'
    const env: NodeJS.ProcessEnv = {
      PATH: androidBin ?? (isLinux ? '/usr/bin:/bin' : (process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin')),
      HOME: checkoutDir,
      LANG: 'C.UTF-8',
      LC_ALL: 'C',
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: nullDevice,
      GIT_ALLOW_PROTOCOL: '',
      XDG_CONFIG_HOME: checkoutDir,
    }
    if (isWin32) {
      env.SystemRoot = process.env.SystemRoot
      env.USERPROFILE = checkoutDir
      env.TEMP = checkoutDir
      env.TMP = checkoutDir
    }
    const gitBin = androidBin ? path.join(androidBin, 'git') : isLinux ? '/usr/bin/git' : 'git'
    const proc = spawn(gitBin, ['--no-replace-objects', '-c', `core.hooksPath=${nullDevice}`, ...args], {
      cwd: checkoutDir, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    })
    const out: Buffer[] = []
    const err: Buffer[] = []
    let outBytes = 0
    let errBytes = 0
    const timer = setTimeout(() => proc.kill('SIGKILL'), 120_000)
    proc.stdout.on('data', (chunk: Buffer) => {
      if ((outBytes += chunk.length) <= maxOutputBytes) out.push(chunk)
      else proc.kill('SIGKILL')
    })
    proc.stderr.on('data', (chunk: Buffer) => {
      if ((errBytes += chunk.length) <= 16_384) err.push(chunk)
    })
    proc.stdin.on('error', () => { /* exit status is authoritative */ })
    proc.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    proc.once('close', (code) => {
      clearTimeout(timer)
      // stdout can be a binary Git pack; decode only at callers that expect text.
      resolve({ code: code ?? 1, stdout: Buffer.concat(out), stderr: Buffer.concat(err) })
    })
    proc.stdin.end(stdin)
  })
}

export class WorkspaceManager {
  private readonly broker?: GitBroker
  private readonly leases = new WorkspaceLeaseRegistry()
  private readonly leaseContext = new AsyncLocalStorage<ReadonlySet<string>>()
  /** Worker Git injection is for local tests only and replaces the sandbox launcher. */
  private readonly workerGit?: WorkerGit
  private readonly sandboxProbe: boolean = true

  constructor(
    private readonly config: ServerConfig,
    private readonly store: StateStore,
    private readonly testLocalRemotes?: ReadonlyMap<string, string>,
    testWorkerGit?: WorkerGit,
  ) {
    if (config.deploymentProfile === 'isolated') {
      const sandboxed = config.execBackend === 'sandbox' || Boolean(config.workerIdentity)
      const workerGit: WorkerGit = testWorkerGit ?? (sandboxed
        ? ((checkoutDir, args, stdin, maxOutputBytes, mode = 'rw') => runSandbox({
          workspaceDir: checkoutDir, workspaceMode: mode, command: '/usr/bin/git', args, stdin, maxOutputBytes,
          ...(config.workerIdentity ? { pinnedRoot: config.workspaceDir } : {}),
        }))
        : runHostWorkerGit)
      this.workerGit = workerGit
      this.sandboxProbe = testWorkerGit === undefined && sandboxed
      this.broker = new GitBroker({
        rootDir: path.join(config.dataDir, 'git-broker'), allowedRepos: config.allowedRepos, token: config.githubToken,
        workerGit,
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
      // The probe verifies that bubblewrap can bind the workspace directory. It is skipped only
      // when a trusted test hook replaced the sandbox launcher.
      if (this.sandboxProbe) {
        const probe = await sandboxStartupProbeDir(this.config.workspaceDir)
        const result = await runSandbox({ workspaceDir: probe, workspaceMode: 'ro', command: '/usr/bin/true', maxOutputBytes: 1024 })
        if (result.code !== 0) throw new Error('Workspace sandbox launcher failed its startup check.')
      }
    }
  }

  /**
   * Legacy synchronous exclusive reservation (isolated profile only). Returns a release
   * function. Prefer `acquireWorkspaceLease(id, 'write')`, which participates in the shared
   * lease namespace and honours reader/writer ordering.
   */
  reserveWorkspace(id: string): () => void {
    if (!this.broker) return () => {}
    const lease = this.leases.tryAcquireWrite(id)
    if (!lease) throw new Error('Workspace has an active operation; retry after it completes.')
    return () => lease.release()
  }

  /** Acquires a read or write lease. Always release it in a `finally`. */
  acquireWorkspaceLease(
    id: string,
    kind: WorkspaceLeaseKind,
    options: WorkspaceLeaseOptions = {},
  ): Promise<WorkspaceLease> {
    if (typeof id !== 'string' || id.length === 0) throw new Error('A workspace id is required for a workspace lease.')
    if (kind !== 'read' && kind !== 'write') throw new Error('Lease kind must be "read" or "write".')
    return this.leases.acquire(id, kind, options)
  }

  /** Non-blocking exclusive acquisition; `null` when the workspace is busy or has waiters. */
  tryAcquireWorkspaceWriteLease(id: string): WorkspaceLease | null {
    return this.leases.tryAcquireWrite(id)
  }

  /** Lease counters, for diagnostics and refusal messages only. */
  workspaceLeaseInfo(id: string): WorkspaceLeaseInfo {
    return this.leases.info(id)
  }

  /**
   * Runs `fn` under a lease and always releases it, including when `fn` throws.
   * Nested leases on the same workspace are rejected instead of deadlocking.
   */
  async withWorkspaceLease<T>(
    id: string,
    kind: WorkspaceLeaseKind,
    fn: () => Promise<T>,
    options: WorkspaceLeaseOptions = {},
  ): Promise<T> {
    const held = this.leaseContext.getStore()
    if (held?.has(id)) {
      throw new Error(
        `Nested workspace leases are not allowed (workspace "${id}" is already leased by this operation). ` +
        'Serialize the operations instead of nesting them.',
      )
    }
    const lease = await this.acquireWorkspaceLease(id, kind, options)
    const next = new Set<string>(held ?? [])
    next.add(id)
    try {
      return await this.leaseContext.run(next, fn)
    } finally {
      lease.release()
    }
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
    runtimeProvider?: RuntimeProviderId
    validateRuntimeProvider?: (provider: RuntimeProviderId) => Promise<void>
  }): Promise<WorkspaceRecord> {
    const repo = input.repository.trim()
    this.assertRepoAllowed(repo)
    const boundProvider: RuntimeProviderId = input.runtimeProvider ?? this.config.runtimeProvider
    if (input.validateRuntimeProvider) {
      await input.validateRuntimeProvider(boundProvider)
    }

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
          task: input.task.trim(), runtimeProvider: boundProvider, checkoutDir, createdAt: now, updatedAt: now,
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
    const cloneUrl = input.remoteUrlOverride ?? this.testLocalRemotes?.get(repo) ?? `https://github.com/${repo}.git`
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
      runtimeProvider: boundProvider,
      checkoutDir,
      createdAt: now,
      updatedAt: now,
    }
    await this.store.saveWorkspace(record)
    return record
  }

  private async workspaceAccess(ws: WorkspaceRecord, principal?: string): Promise<'owner' | 'shared' | null> {
    if (!principal || !ws.principal || !WORKSPACE_ID.test(ws.id) ||
        ws.checkoutDir !== path.join(this.config.workspaceDir, ws.id, 'checkout')) return null
    if (ws.principal === principal) return 'owner'
    if (!isRepoAllowed(ws.repository, this.config.allowedRepos) || !this.config.oauthClientRegistry) return null
    try {
      if (this.config.workspaceSharing === 'all') {
        // Any registered client may use any workspace; unregistered principals stay isolated.
        const clients = await listManualClients(this.config.oauthClientRegistry)
        return clients.some((client) => client.clientId === principal) ? 'shared' : null
      }
      return await hasWorkspaceGrant(this.config.oauthClientRegistry, ws, principal) ? 'shared' : null
    } catch {
      // Bad registry entries never widen access or disclose another client's workspaces.
      return null
    }
  }

  async listWorkspaces(principal?: string, includeArchived = false): Promise<WorkspaceRecord[]> {
    const workspaces = (await this.store.listWorkspaces()).filter(ws => includeArchived || ws.archivedAt === undefined)
    if (!this.broker) return workspaces
    const visible: WorkspaceRecord[] = []
    for (const ws of workspaces) {
      if (await this.workspaceAccess(ws, principal)) visible.push(ws)
    }
    return visible
  }

  async requireWorkspace(workspaceId: string, principal?: string): Promise<WorkspaceRecord> {
    const ws = await this.store.getWorkspace(workspaceId)
    if (!ws || (this.broker && (ws.id !== workspaceId || !await this.workspaceAccess(ws, principal)))) {
      throw new Error(
        `Workspace "${workspaceId}" not found. Call list_workspaces to inspect available workspaces or open_workspace to create one.`,
      )
    }
    this.assertRepoAllowed(ws.repository)
    return ws
  }

  /** Authorize after acquiring the lease, so queued work sees any intervening revocation. */
  async withAuthorizedWorkspace<T>(
    id: string, principal: string | undefined, fn: (workspace: WorkspaceRecord) => Promise<T>,
  ): Promise<T> {
    if (!this.broker) return this.withWorkspaceLock(id, async () => fn(await this.requireWorkspace(id, principal)))
    await this.requireWorkspace(id, principal)
    return this.withWorkspaceLock(id, async () => fn(await this.requireWorkspace(id, principal)))
  }

  /** Archive only hides a checkout from default lists. All files and sessions remain accessible by ID. */
  async manageWorkspace(workspaceId: string, principal: string | undefined, input: {
    action: 'rename' | 'group' | 'archive' | 'restore'
    value?: string
  }): Promise<WorkspaceRecord> {
    return this.withAuthorizedWorkspace(workspaceId, principal, async ws => {
      const record = { ...ws }
      if (input.action === 'rename' || input.action === 'group') {
        const value = input.value?.trim()
        if (value === undefined || value.length > 160 || /[\x00-\x1f\x7f]/.test(value) ||
            (input.action === 'rename' && !value)) throw new Error('Provide a name (or empty group) up to 160 characters.')
        if (input.action === 'rename') record.task = value
        else if (value) record.group = value
        else delete record.group
      } else if (input.action === 'archive') {
        record.archivedAt ??= Date.now()
      } else if (input.action === 'restore') {
        delete record.archivedAt
      } else {
        throw new Error('Unknown workspace action.')
      }
      record.updatedAt = Date.now()
      await this.store.saveWorkspace(record)
      return record
    })
  }

  /** Job data and control stay private to the initiating client. Old jobs belong to the workspace owner. */
  async canAccessJob(job: JobRecord, principal?: string): Promise<boolean> {
    if (!this.broker) return true
    if (!principal || (job.principal !== undefined && job.principal !== principal)) return false
    try {
      const ws = await this.requireWorkspace(job.workspaceId, principal)
      return (job.principal ?? ws.principal) === principal
    } catch {
      return false
    }
  }

  /**
   * Read-only (or explicitly read-write) Git invocation against a workspace checkout.
   * In the isolated profile this always goes through the sandboxed worker path; the checkout's
   * `.git` stays untrusted. In development it uses control-plane Git, which is not a boundary.
   */
  async runWorkspaceGit(
    record: WorkspaceRecord,
    args: readonly string[],
    opts: { mode?: 'ro' | 'rw'; timeoutMs?: number; maxOutputBytes?: number } = {},
  ): Promise<GitResult> {
    const mode = opts.mode ?? 'ro'
    if (this.workerGit) {
      const result = await this.workerGit(
        record.checkoutDir,
        ['--no-optional-locks', '--no-pager', '-c', 'core.hooksPath=/dev/null', ...args],
        undefined,
        opts.maxOutputBytes ?? 128 * 1024,
        mode,
      )
      return { code: result.code, stdout: result.stdout.toString('utf8'), stderr: result.stderr.toString('utf8') }
    }
    return runControlGit(['--no-pager', ...(mode === 'ro' ? ['--no-optional-locks'] : []), ...args], {
      cwd: record.checkoutDir,
      timeoutMs: opts.timeoutMs ?? 20_000,
    })
  }

  /** Branch the workspace is expected to publish to: the trusted assignment when present. */
  workspaceBranch(record: WorkspaceRecord): string {
    return record.assignedBranch ?? record.branch
  }

  /**
   * Tip of the assigned branch as last seen by the trusted side.
   * Isolated: the real remote, through the Git broker (network, trusted Git only).
   * Development: the checkout's own `refs/remotes/origin/<branch>`, which is not authoritative
   * but is the last published tip this trusted local checkout observed.
   */
  async publishedTip(record: WorkspaceRecord): Promise<string | null> {
    const branch = this.workspaceBranch(record)
    if (!branch) return null
    if (this.broker) {
      return (await this.broker.publishedState({ repository: record.repository, branch })).tip
    }
    const result = await this.runWorkspaceGit(record, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`])
    const tip = result.stdout.trim()
    return result.code === 0 && /^[a-f0-9]{40}$/.test(tip) ? tip : null
  }

  /**
   * Whether `commit` is reachable from the published tip of the assigned branch.
   * Isolated: answered by trusted Git against a fresh clone of the remote, so a tampered worker
   * repository cannot claim that unpublished commits were published.
   * Development: answered inside the checkout (there is no untrusted worker in that profile).
   */
  async isCommitPublished(
    record: WorkspaceRecord,
    commit: string,
  ): Promise<{ contained: boolean; tip: string | null }> {
    const branch = this.workspaceBranch(record)
    if (!branch) return { contained: false, tip: null }
    if (this.broker) return this.broker.publishedState({ repository: record.repository, branch, commit })
    const tip = await this.publishedTip(record)
    if (!tip) return { contained: false, tip: null }
    if (tip === commit) return { contained: true, tip }
    const ancestor = await this.runWorkspaceGit(record, ['merge-base', '--is-ancestor', commit, tip])
    return { contained: ancestor.code === 0, tip }
  }

  /**
   * Fast-forwards the checkout to the published assigned branch. Never resets, rebases or
   * forces: it only moves when the checkout is clean, attached to the assigned branch and the
   * current HEAD is already contained in the published tip.
   * The caller must hold a write lease on the workspace.
   */
  async syncAssignedBranch(
    record: WorkspaceRecord,
    opts: { timeoutMs?: number } = {},
  ): Promise<{
    updated: boolean
    upToDate: boolean
    reason?: string
    branch: string
    headCommit: string | null
    remoteTip: string | null
  }> {
    const branch = this.workspaceBranch(record)
    if (!branch) {
      return {
        updated: false, upToDate: false, reason: 'The workspace has no assigned branch.',
        branch: '', headCommit: null, remoteTip: null,
      }
    }
    if (this.broker) {
      const result = await this.broker.fastForward({
        repository: record.repository, checkoutDir: record.checkoutDir, assignedBranch: branch,
      })
      return { ...result, branch }
    }
    return this.syncWithControlGit(record, branch, opts.timeoutMs ?? 120_000)
  }

  /** Development-only sync path: control-plane fetch plus a strict `merge --ff-only`. */
  private async syncWithControlGit(
    record: WorkspaceRecord,
    branch: string,
    timeoutMs: number,
  ): Promise<{
    updated: boolean
    upToDate: boolean
    reason?: string
    branch: string
    headCommit: string | null
    remoteTip: string | null
  }> {
    const cwd = record.checkoutDir
    const git = (args: string[], githubToken?: string): Promise<GitResult> =>
      runControlGit(args, { cwd, timeoutMs, githubToken })

    const branchRes = await git(['rev-parse', '--abbrev-ref', 'HEAD'])
    const currentBranch = branchRes.stdout.trim()
    if (branchRes.code !== 0) {
      return { updated: false, upToDate: false, reason: 'The checkout branch could not be read.', branch, headCommit: null, remoteTip: null }
    }
    if (currentBranch !== branch) {
      return {
        updated: false, upToDate: false, branch, headCommit: null, remoteTip: null,
        reason: `The checkout is on "${currentBranch}", not the assigned branch "${branch}".`,
      }
    }
    const statusRes = await git(['status', '--porcelain=v1', '--untracked-files=normal'])
    if (statusRes.code !== 0) {
      return { updated: false, upToDate: false, reason: 'Git status could not be read.', branch, headCommit: null, remoteTip: null }
    }
    const headRes = await git(['rev-parse', 'HEAD'])
    const headCommit = headRes.stdout.trim() || null
    if (statusRes.stdout.trim().length > 0) {
      return {
        updated: false, upToDate: false, reason: 'The working tree has uncommitted or untracked changes.',
        branch, headCommit, remoteTip: null,
      }
    }
    if (!headCommit || !/^[a-f0-9]{40}$/.test(headCommit)) {
      return { updated: false, upToDate: false, reason: 'HEAD is not a full commit ID.', branch, headCommit, remoteTip: null }
    }

    const remoteRes = await git(['remote', 'get-url', 'origin'])
    const remoteUrl = remoteRes.stdout.trim()
    if (remoteRes.code !== 0 || !remoteUrl) {
      return { updated: false, upToDate: false, reason: 'The checkout has no "origin" remote.', branch, headCommit, remoteTip: null }
    }
    const token = remoteUrl.startsWith('https://') ? this.config.githubToken : ''
    const fetched = await git(['fetch', '--no-tags', '--quiet', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], token)
    if (fetched.code !== 0) {
      return {
        updated: false, upToDate: false, branch, headCommit, remoteTip: null,
        reason: `git fetch failed (exit ${fetched.code}); the published state could not be verified.`,
      }
    }
    const tipRes = await git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`])
    const remoteTip = tipRes.code === 0 ? tipRes.stdout.trim() : null
    if (!remoteTip || !/^[a-f0-9]{40}$/.test(remoteTip)) {
      return {
        updated: false, upToDate: false, branch, headCommit, remoteTip: null,
        reason: 'The assigned branch does not exist on the remote yet.',
      }
    }
    if (remoteTip === headCommit) {
      return { updated: false, upToDate: true, reason: 'The checkout is already at the published tip.', branch, headCommit, remoteTip }
    }
    const ancestor = await git(['merge-base', '--is-ancestor', headCommit, remoteTip])
    if (ancestor.code !== 0) {
      return {
        updated: false, upToDate: false, branch, headCommit, remoteTip,
        reason: 'The checkout has local commits that are not on the published branch; refusing to reset, rebase or force.',
      }
    }
    const merged = await git(['merge', '--ff-only', '--no-edit', '--quiet', remoteTip])
    if (merged.code !== 0) {
      return {
        updated: false, upToDate: false, branch, headCommit, remoteTip,
        reason: `git merge --ff-only failed (exit ${merged.code}).`,
      }
    }
    const afterRes = await git(['rev-parse', 'HEAD'])
    const after = afterRes.stdout.trim()
    if (after !== remoteTip) {
      return {
        updated: false, upToDate: false, branch, headCommit: after || headCommit, remoteTip,
        reason: 'The fast-forward did not reach the published tip.',
      }
    }
    return { updated: true, upToDate: false, branch, headCommit: after, remoteTip }
  }

  async getWorkspaceStatus(workspaceId: string, principal?: string, comparePublished = false): Promise<{
    workspace: WorkspaceRecord
    currentBranch: string
    headCommit: string
    aheadBehind: string
    published?: { tip: string | null; behind: number | null; ahead: number | null; state: string }
    dirty: boolean
    shortStatus: string
    recentCommits: string
  }> {
    return this.withAuthorizedWorkspace(workspaceId, principal, async (ws) => {
      const git = (args: string[]): Promise<GitResult> =>
        this.runWorkspaceGit(ws, args, { maxOutputBytes: 64 * 1024, timeoutMs: 10_000 })
      const branchRes = await git(['rev-parse', '--abbrev-ref', 'HEAD'])
      const headRes = await git(['rev-parse', '--short', 'HEAD'])
      const statusRes = await git(['status', '--porcelain=v1'])
      const logRes = await git(['log', '--oneline', '-n', '5'])
      if (this.workerGit && [branchRes, headRes, statusRes, logRes].some(result => result.code !== 0)) {
        throw new Error('Cannot read Git status from this workspace')
      }
      const currentBranch = branchRes.stdout.trim()
      const shortStatus = statusRes.stdout.trim()
      const aheadRes = await git(['rev-list', '--left-right', '--count', `${ws.baseCommit}...HEAD`])
      const aheadBehind = aheadRes.code === 0 ? aheadRes.stdout.trim().replace(/\s+/, ' behind / ') + ' ahead (vs baseCommit)' : 'unknown'

      let published: { tip: string | null; behind: number | null; ahead: number | null; state: string } | undefined
      if (comparePublished) {
        published = { tip: null, behind: null, ahead: null, state: 'unavailable' }
        try {
          const tip = await this.publishedTip(ws)
          published.tip = tip
          published.state = tip ? 'tip-known' : this.broker ? 'unpublished' : 'no-last-seen-tip'
          if (tip) {
            const counts = await git(['rev-list', '--left-right', '--count', tip + '...HEAD'])
            const match = counts.stdout.trim().match(/^(\d+)\s+(\d+)$/)
            if (counts.code === 0 && match) {
              published.behind = Number(match[1])
              published.ahead = Number(match[2])
              published.state = this.broker ? 'compared-remote' : 'compared-last-seen'
            }
          }
        } catch { /* Unavailable is not synchronized. */ }
      }
      return {
        workspace: ws,
        ...(published ? { published } : {}),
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
    return this.withAuthorizedWorkspace(workspaceId, opts.principal, async (ws) => {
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
