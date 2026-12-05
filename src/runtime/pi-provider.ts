import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { performance } from 'node:perf_hooks'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ServerConfig } from '../config.js'
import { launchIdentity, workerTempDir, type WorkerIdentity } from './worker-launch.js'
import { encodePiFrame, PI_MAX_REQUEST_BYTES, PI_MAX_RESPONSE_BYTES, readPiFrames } from './pi-ipc.js'
import type {
  AuthorizedWorkspaceContext,
  RuntimeHandle,
  RuntimeProbe,
  RuntimeProvider,
  RuntimeResult,
  RuntimeToolCall,
  RuntimeToolDefinition,
  RuntimeToolMode,
} from './provider.js'

export interface ResolvedPiInstall {
  packageRoot: string
  entryPath: string
  packageName: string
  version: string
}

const KNOWN_PI_PACKAGES = new Set([
  '@earendil-works/pi-coding-agent',
  '@mariozechner/pi-coding-agent',
])

const PI_WORKER_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'pi-worker.js')
const DEFAULT_MAX_WORKERS = 4
const DEFAULT_IDLE_MS = 60_000
const CANCEL_GRACE_MS = 1_500
const TERM_GRACE_MS = 500

type PiProviderConfig = Pick<ServerConfig, 'runtimeInstallPath' | 'execBackend' | 'deploymentProfile' | 'maxJobTimeoutMs' | 'workerIdentity'>
type PiProviderOptions = { maxWorkers?: number; idleMs?: number }
type PiWorkerReply = Record<string, unknown> & { id: number; ok: boolean }

function parseNodeMajorMinor(versionStr: string): [number, number] {
  const m = /^v?(\d+)\.(\d+)/.exec(versionStr)
  return m ? [Number(m[1]), Number(m[2])] : [0, 0]
}

export function resolvePiInstall(installPath: string): ResolvedPiInstall | null {
  if (!installPath || !path.isAbsolute(installPath)) return null
  const normalized = path.resolve(installPath)
  if (!fs.existsSync(normalized)) return null
  const stat = fs.statSync(normalized)

  let packageRoot: string
  let entryPath: string

  if (stat.isFile()) {
    entryPath = normalized
    let cur = path.dirname(normalized)
    packageRoot = cur
    for (let i = 0; i < 4; i++) {
      if (fs.existsSync(path.join(cur, 'package.json'))) {
        packageRoot = cur
        break
      }
      const parent = path.dirname(cur)
      if (parent === cur) break
      cur = parent
    }
  } else if (stat.isDirectory()) {
    const directPkg = path.join(normalized, 'package.json')
    if (fs.existsSync(directPkg)) {
      packageRoot = normalized
      entryPath = path.join(normalized, 'dist', 'index.js')
    } else {
      let found: string | null = null
      for (const pkgName of KNOWN_PI_PACKAGES) {
        const candidate = path.join(normalized, 'node_modules', ...pkgName.split('/'))
        if (fs.existsSync(path.join(candidate, 'package.json'))) {
          found = candidate
          break
        }
      }
      if (!found) return null
      packageRoot = found
      entryPath = path.join(found, 'dist', 'index.js')
    }
  } else {
    return null
  }

  const pkgJsonPath = path.join(packageRoot, 'package.json')
  if (!fs.existsSync(pkgJsonPath)) return null
  let pkg: { name?: unknown; version?: unknown; main?: unknown }
  try {
    pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as { name?: unknown; version?: unknown; main?: unknown }
  } catch {
    return null
  }
  const packageName = typeof pkg.name === 'string' ? pkg.name : ''
  const version = typeof pkg.version === 'string' ? pkg.version : 'unknown'
  if (typeof pkg.main === 'string' && !stat.isFile()) {
    const fromMain = path.resolve(packageRoot, pkg.main)
    if (fs.existsSync(fromMain)) entryPath = fromMain
  }
  if (!fs.existsSync(entryPath)) return null
  return { packageRoot, entryPath, packageName, version }
}

function buildScrubbedWorkerEnv(workspaceRoot: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    LANG: process.env.LANG ?? 'C.UTF-8',
    TERM: 'dumb',
    NO_COLOR: '1',
    CI: 'true',
    HOME: workspaceRoot,
    GIT_TERMINAL_PROMPT: '0',
    ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
  }
}

type PendingPiRequest = {
  id: number
  finish: (error?: Error, reply?: PiWorkerReply) => void
  failure?: Error
}

class PersistentPiWorker {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly stopped: Promise<void>
  private pending?: PendingPiRequest
  private nextId = 1
  private stopping = false
  private exited = false
  private termTimer?: NodeJS.Timeout
  private killTimer?: NodeJS.Timeout

  constructor(readonly workspaceRoot: string, onExit: () => void, identity?: WorkerIdentity) {
    const launch = launchIdentity(identity, process.execPath, [PI_WORKER_PATH], { cwd: workspaceRoot, env: buildScrubbedWorkerEnv(workspaceRoot) })
    this.child = spawn(launch.file, launch.args, {
      cwd: launch.cwd, env: launch.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const stopReading = readPiFrames(
      this.child.stdout,
      PI_MAX_RESPONSE_BYTES,
      (line) => this.receive(line),
      () => void this.shutdown(new Error('Pi worker output exceeded 2 MiB cap.')),
    )
    const pipeError = () => void this.shutdown(new Error('Pi worker IPC failed.'))
    this.child.stdin.on('error', pipeError)
    this.child.stdout.on('error', pipeError)
    this.child.stderr.on('error', pipeError)
    // Drain SDK diagnostics, but never reflect arbitrary stderr back to an MCP client.
    this.child.stderr.resume()
    this.stopped = new Promise<void>((resolve) => {
      const finish = () => {
        if (this.exited) return
        this.exited = true
        clearTimeout(this.termTimer)
        clearTimeout(this.killTimer)
        stopReading()
        this.child.stdin.destroy()
        this.child.stdout.destroy()
        this.child.stderr.destroy()
        this.pending?.finish(new Error('Pi worker exited unexpectedly.'))
        onExit()
        resolve()
      }
      this.child.once('exit', finish)
      this.child.once('close', finish)
      this.child.on('error', () => {
        if (this.child.pid === undefined) finish()
        else pipeError()
      })
    })
  }

  get isStopping(): boolean {
    return this.exited || this.stopping
  }

  private receive(line: string): void {
    if (this.isStopping) return
    let value: unknown
    try { value = JSON.parse(line) } catch { /* invalid frame */ }
    const pending = this.pending
    if (!value || typeof value !== 'object' || !pending ||
      !('id' in value) || value.id !== pending.id || !('ok' in value) || typeof value.ok !== 'boolean') {
      void this.shutdown(new Error('Pi worker returned an invalid response frame.'))
      return
    }
    pending.finish(undefined, value as PiWorkerReply)
  }

  request(payload: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<PiWorkerReply> {
    if (this.isStopping) return Promise.reject(new Error('Pi worker is closed.'))
    if (this.pending) return Promise.reject(new Error('Pi worker is busy.'))
    if (signal?.aborted) return Promise.reject(new Error('Pi tool execution aborted.'))

    const id = this.nextId++
    const frame = encodePiFrame({ ...payload, id }, PI_MAX_REQUEST_BYTES)
    if (!frame) return Promise.reject(new Error('Pi worker input exceeded 4 MiB limit.'))

    return new Promise((resolve, reject) => {
      let cancelTimer: NodeJS.Timeout | undefined
      const cancel = (failure: Error) => {
        if (this.pending !== pending || pending.failure) return
        pending.failure = failure
        clearTimeout(timeout)
        // Cancellation is an out-of-band frame: it does not wait for the active SDK tool.
        this.child.stdin.write(`${JSON.stringify({ action: 'cancel', id })}\n`)
        cancelTimer = setTimeout(() => void this.shutdown(failure), CANCEL_GRACE_MS)
      }
      const onAbort = () => cancel(new Error('Pi tool execution aborted.'))
      const timeout = setTimeout(() => cancel(new Error('Pi worker timed out.')), timeoutMs)
      const pending: PendingPiRequest = {
        id,
        finish: (error, reply) => {
          this.pending = undefined
          clearTimeout(timeout)
          clearTimeout(cancelTimer)
          signal?.removeEventListener('abort', onAbort)
          const failure = pending.failure ?? error
          if (failure) reject(failure)
          else resolve(reply!)
        },
      }
      this.pending = pending
      signal?.addEventListener('abort', onAbort, { once: true })
      this.child.stdin.write(frame)
    })
  }

  shutdown(reason = new Error('Pi worker shut down.')): Promise<void> {
    if (!this.isStopping) {
      this.stopping = true
      if (this.pending) this.pending.failure ??= reason
      // The worker aborts the active SDK tool before exiting, including Pi's bash process group.
      this.child.stdin.end('{"action":"shutdown"}\n')
      this.termTimer = setTimeout(() => {
        this.child.kill('SIGTERM')
        this.killTimer = setTimeout(() => this.child.kill('SIGKILL'), TERM_GRACE_MS)
      }, CANCEL_GRACE_MS)
    }
    return this.stopped
  }
}

async function runPiWorker(
  payload: Record<string, unknown>,
  workspaceRoot: string,
  timeoutMs: number, identity?: WorkerIdentity,
): Promise<PiWorkerReply> {
  const worker = new PersistentPiWorker(workspaceRoot, () => {}, identity)
  try {
    return await worker.request(payload, timeoutMs)
  } finally {
    await worker.shutdown()
  }
}

type PiWorkerEntry = {
  worker: PersistentPiWorker
  borrowed: boolean
  idleTimer?: NodeJS.Timeout
  lastUsed: number
}

const PI_ISOLATION_MODES = ['development', 'full-access'] as const

export class PiRuntimeProvider implements RuntimeProvider {
  readonly id = 'pi' as const
  private cachedTools: RuntimeToolDefinition[] | null = null
  private readonly sessions = new Map<string, PiWorkerEntry>()
  private readonly maxWorkers: number
  private readonly idleMs: number
  private stopping = false
  private shutdownTask?: Promise<void>

  constructor(private readonly config: PiProviderConfig, options: PiProviderOptions = {}) {
    this.maxWorkers = options.maxWorkers ?? DEFAULT_MAX_WORKERS
    this.idleMs = options.idleMs ?? DEFAULT_IDLE_MS
    if (!Number.isSafeInteger(this.maxWorkers) || this.maxWorkers < 1 ||
      !Number.isSafeInteger(this.idleMs) || this.idleMs < 1 || this.idleMs > 2 ** 31 - 1) {
      throw new Error('Invalid Pi worker pool limits.')
    }
  }

  private async borrow(key: string, workspaceRoot: string): Promise<PiWorkerEntry> {
    for (;;) {
      if (this.stopping) throw new Error('Pi runtime is shutting down.')
      const existing = this.sessions.get(key)
      if (existing) {
        if (existing.worker.isStopping) {
          await existing.worker.shutdown()
          continue
        }
        if (existing.borrowed) throw new Error('Pi workspace worker is busy; retry later.')
        if (existing.worker.workspaceRoot !== workspaceRoot) {
          await existing.worker.shutdown()
          continue
        }
        clearTimeout(existing.idleTimer)
        existing.borrowed = true
        return existing
      }
      if (this.sessions.size >= this.maxWorkers) {
        let oldest: PiWorkerEntry | undefined
        for (const entry of this.sessions.values()) {
          if (!entry.borrowed && !entry.worker.isStopping && (!oldest || entry.lastUsed < oldest.lastUsed)) oldest = entry
        }
        if (!oldest) throw new Error('Pi worker pool is full; retry later.')
        // Stopping workers keep their slots until confirmed exit, so a burst cannot exceed the cap.
        await oldest.worker.shutdown()
        continue
      }
      const worker = new PersistentPiWorker(workspaceRoot, () => {
        if (this.sessions.get(key) === entry) this.sessions.delete(key)
        clearTimeout(entry.idleTimer)
      }, this.config.workerIdentity)
      const entry: PiWorkerEntry = { worker, borrowed: true, lastUsed: performance.now() }
      this.sessions.set(key, entry)
      return entry
    }
  }

  private release(entry: PiWorkerEntry): void {
    entry.borrowed = false
    entry.lastUsed = performance.now()
    if (!this.stopping && !entry.worker.isStopping) {
      entry.idleTimer = setTimeout(() => void entry.worker.shutdown(), this.idleMs)
      entry.idleTimer.unref()
    }
  }

  async probe(): Promise<RuntimeProbe> {
    const resolved = resolvePiInstall(this.config.runtimeInstallPath)
    if (!resolved) {
      return {
        id: 'pi',
        available: false,
        status: 'unavailable',
        version: null,
        installPath: this.config.runtimeInstallPath || null,
        packageName: null,
        supportedModes: ['native'],
        isolationModes: [...PI_ISOLATION_MODES],
        reason: this.config.runtimeInstallPath
          ? `Could not resolve a Pi SDK installation at "${this.config.runtimeInstallPath}".`
          : 'RUNTIME_INSTALL_PATH is not set for Pi.',
        warnings: [],
      }
    }

    const warnings: string[] = []
    const [major, minor] = parseNodeMajorMinor(process.version)
    if (resolved.packageName === '@earendil-works/pi-coding-agent' && (major < 22 || (major === 22 && minor < 19))) {
      return {
        id: 'pi',
        available: false,
        status: 'unavailable',
        version: resolved.version,
        installPath: resolved.entryPath,
        packageName: resolved.packageName,
        supportedModes: ['native'],
        isolationModes: [...PI_ISOLATION_MODES],
        reason: `@earendil-works/pi-coding-agent@${resolved.version} requires Node >= 22.19.0 (current: ${process.version}).`,
        warnings,
      }
    }

    const tmp = fs.mkdtempSync(path.join(workerTempDir(this.config.workerIdentity), 'rcm-pi-probe-'))
    try {
      const response = await runPiWorker(
        { action: 'describe', piEntry: resolved.entryPath, workspaceRoot: tmp },
        tmp,
        15_000, this.config.workerIdentity,
      )
      if (!response.ok || !Array.isArray(response.tools) || response.tools.length === 0) {
        return {
          id: 'pi',
          available: false,
          status: 'unavailable',
          version: resolved.version,
          installPath: resolved.entryPath,
          packageName: resolved.packageName,
          supportedModes: ['native'],
          isolationModes: [...PI_ISOLATION_MODES],
          reason: typeof response.error === 'string' ? response.error : 'Pi SDK probe returned no coding tools.',
          warnings,
        }
      }
      if (this.config.deploymentProfile === 'isolated' && this.config.execBackend === 'sandbox') {
        warnings.push('Pi does not support isolated sandbox mode; a scrubbed environment and file path checks do not sandbox commands.')
      }
      return {
        id: 'pi',
        available: true,
        status: 'ready',
        version: resolved.version,
        installPath: resolved.entryPath,
        packageName: resolved.packageName,
        supportedModes: ['native'],
        isolationModes: [...PI_ISOLATION_MODES],
        warnings,
      }
    } catch (err) {
      return {
        id: 'pi',
        available: false,
        status: 'unavailable',
        version: resolved.version,
        installPath: resolved.entryPath,
        packageName: resolved.packageName,
        supportedModes: ['native'],
        isolationModes: [...PI_ISOLATION_MODES],
        reason: err instanceof Error ? err.message : String(err),
        warnings,
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  }

  async describeTools(mode: RuntimeToolMode): Promise<RuntimeToolDefinition[]> {
    if (mode !== 'native') {
      throw new Error('PiRuntimeProvider supports mode="native" only.')
    }
    if (this.cachedTools) return this.cachedTools
    const resolved = resolvePiInstall(this.config.runtimeInstallPath)
    if (!resolved) {
      throw new Error(`Pi SDK installation not found at "${this.config.runtimeInstallPath}".`)
    }
    const tmp = fs.mkdtempSync(path.join(workerTempDir(this.config.workerIdentity), 'rcm-pi-desc-'))
    try {
      const response = await runPiWorker(
        { action: 'describe', piEntry: resolved.entryPath, workspaceRoot: tmp },
        tmp,
        15_000, this.config.workerIdentity,
      )
      if (!response.ok || !Array.isArray(response.tools)) {
        throw new Error(typeof response.error === 'string' ? response.error : 'Failed to describe Pi tools.')
      }
      this.cachedTools = (response.tools as Array<Omit<RuntimeToolDefinition, 'sourceProvider' | 'sourceVersion'>>).map(
        (t) => ({
          ...t,
          sourceProvider: 'pi',
          sourceVersion: resolved.version,
        }),
      )
      return this.cachedTools
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  }

  async openWorkspace(ctx: AuthorizedWorkspaceContext): Promise<RuntimeHandle> {
    return {
      providerId: 'pi',
      workspaceId: ctx.workspaceId,
      checkoutDir: ctx.checkoutDir,
      readOnly: ctx.readOnly,
    }
  }

  async call(handle: RuntimeHandle, call: RuntimeToolCall, signal?: AbortSignal): Promise<RuntimeResult> {
    const resolved = resolvePiInstall(this.config.runtimeInstallPath)
    if (!resolved) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Error: Pi SDK installation not found at "${this.config.runtimeInstallPath}".` }],
      }
    }
    let entry: PiWorkerEntry | undefined
    try {
      if (signal?.aborted) throw new Error('Pi tool execution aborted.')
      entry = await this.borrow(handle.workspaceId, handle.checkoutDir)
      const response = await entry.worker.request(
        {
          action: 'call',
          piEntry: resolved.entryPath,
          workspaceRoot: handle.checkoutDir,
          toolName: call.name,
          args: call.arguments,
          readOnly: handle.readOnly,
        },
        Math.min(this.config.maxJobTimeoutMs, 300_000),
        signal,
      )
      if (!response.ok) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Error: ${typeof response.error === 'string' ? response.error : 'Pi tool call failed.'}` }],
        }
      }
      return response.result as RuntimeResult
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
      }
    } finally {
      if (entry) this.release(entry)
    }
  }

  async close(_handle: RuntimeHandle): Promise<void> {}

  shutdown(): Promise<void> {
    if (!this.shutdownTask) {
      this.stopping = true
      this.shutdownTask = Promise.all([...this.sessions.values()].map((entry) => {
        clearTimeout(entry.idleTimer)
        return entry.worker.shutdown()
      })).then(() => undefined)
    }
    return this.shutdownTask
  }
}
