import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import readline from 'node:readline'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ServerConfig } from '../config.js'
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
const MAX_WORKER_STDOUT = 2 * 1024 * 1024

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

class PersistentPiWorker {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly rl: readline.Interface
  private readonly pending = new Map<
    number,
    { resolve: (v: Record<string, unknown>) => void; reject: (err: Error) => void; timer: NodeJS.Timeout; cleanup: () => void }
  >()
  private readonly stderrTail: string[] = []
  private nextId = 1
  private closed = false

  constructor(
    readonly workspaceRoot: string,
    private readonly onExit: () => void,
  ) {
    this.child = spawn(process.execPath, [PI_WORKER_PATH], {
      cwd: workspaceRoot,
      env: buildScrubbedWorkerEnv(workspaceRoot),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.rl = readline.createInterface({ input: this.child.stdout, crlfDelay: Infinity })
    this.rl.on('line', (line) => {
      const trimmed = line.trim()
      if (!trimmed) return
      if (Buffer.byteLength(trimmed, 'utf8') > MAX_WORKER_STDOUT) {
        this.destroy(new Error('Pi worker output exceeded 2 MiB cap.'))
        return
      }
      let msg: Record<string, unknown>
      try {
        msg = JSON.parse(trimmed) as Record<string, unknown>
      } catch {
        return
      }
      const id = typeof msg.id === 'number' ? msg.id : undefined
      if (id === undefined) return
      const entry = this.pending.get(id)
      if (!entry) return
      this.pending.delete(id)
      clearTimeout(entry.timer)
      entry.cleanup()
      entry.resolve(msg)
    })
    this.child.stderr.on('data', (buf: Buffer) => {
      if (this.stderrTail.length < 16) {
        this.stderrTail.push(buf.toString('utf8'))
      }
    })
    this.child.stdin.on('error', () => { /* ignore */ })
    this.child.once('error', (err) => this.destroy(err))
    this.child.once('close', () => {
      const detail = this.stderrTail.join('').trim()
      this.destroy(new Error(detail || 'Pi worker exited unexpectedly.'))
    })
  }

  get isAlive(): boolean {
    return !this.closed
  }

  request(
    payload: Record<string, unknown>,
    timeoutMs = 120_000,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (this.closed) {
      return Promise.reject(new Error('Pi worker is closed.'))
    }
    if (signal?.aborted) {
      return Promise.reject(new Error('Pi tool execution aborted.'))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (!this.pending.has(id)) return
        this.pending.delete(id)
        clearTimeout(timer)
        this.destroy(new Error('Pi tool execution aborted.'))
        reject(new Error('Pi tool execution aborted.'))
      }
      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort)
      }
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return
        this.pending.delete(id)
        cleanup()
        this.destroy(new Error('Pi worker timed out.'))
        reject(new Error('Pi worker timed out.'))
      }, timeoutMs)
      signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(id, { resolve, reject, timer, cleanup })
      this.child.stdin.write(`${JSON.stringify({ ...payload, id })}\n`)
    })
  }

  async shutdown(): Promise<void> {
    if (this.closed) return
    try {
      await Promise.race([
        this.request({ action: 'shutdown' }, 1500),
        new Promise((r) => setTimeout(r, 1500)),
      ])
    } catch {
      // ignore
    }
    this.destroy(new Error('Pi worker shut down.'))
  }

  private destroy(err: Error): void {
    if (this.closed) return
    this.closed = true
    this.onExit()
    this.rl.close()
    for (const [id, entry] of this.pending) {
      this.pending.delete(id)
      clearTimeout(entry.timer)
      entry.cleanup()
      entry.reject(err)
    }
    try { this.child.kill('SIGKILL') } catch { /* ignore */ }
  }
}

async function runPiWorker(
  payload: Record<string, unknown>,
  workspaceRoot: string,
  timeoutMs = 120_000,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const worker = new PersistentPiWorker(workspaceRoot, () => {})
  try {
    return await worker.request(payload, timeoutMs, signal)
  } finally {
    await worker.shutdown()
  }
}

export class PiRuntimeProvider implements RuntimeProvider {
  readonly id = 'pi' as const
  private cachedTools: RuntimeToolDefinition[] | null = null
  private readonly sessions = new Map<string, PersistentPiWorker>()

  constructor(private readonly config: Pick<ServerConfig, 'runtimeInstallPath' | 'execBackend' | 'deploymentProfile' | 'maxJobTimeoutMs'>) {}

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
        isolationModes: ['development', 'full-access'],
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
        isolationModes: ['development', 'full-access'],
        reason: `@earendil-works/pi-coding-agent@${resolved.version} requires Node >= 22.19.0 (current: ${process.version}).`,
        warnings,
      }
    }

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rcm-pi-probe-'))
    try {
      const response = await runPiWorker(
        { action: 'describe', piEntry: resolved.entryPath, workspaceRoot: tmp },
        tmp,
        15_000,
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
          isolationModes: ['development', 'full-access'],
          reason: typeof response.error === 'string' ? response.error : 'Pi SDK probe returned no coding tools.',
          warnings,
        }
      }
      if (this.config.deploymentProfile === 'isolated' && this.config.execBackend === 'sandbox') {
        warnings.push('Pi worker currently runs with scrubbed env & path jail; bubblewrap-wrapped Pi worker requires host verification.')
      }
      return {
        id: 'pi',
        available: true,
        status: 'ready',
        version: resolved.version,
        installPath: resolved.entryPath,
        packageName: resolved.packageName,
        supportedModes: ['native'],
        isolationModes: ['development', 'full-access', 'sandbox'],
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
        isolationModes: ['development', 'full-access'],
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
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rcm-pi-desc-'))
    try {
      const response = await runPiWorker(
        { action: 'describe', piEntry: resolved.entryPath, workspaceRoot: tmp },
        tmp,
        15_000,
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
    try {
      const key = handle.workspaceId || handle.checkoutDir
      let worker = this.sessions.get(key)
      if (!worker || !worker.isAlive || worker.workspaceRoot !== handle.checkoutDir) {
        if (worker) await worker.shutdown()
        worker = new PersistentPiWorker(handle.checkoutDir, () => {
          if (this.sessions.get(key) === worker) this.sessions.delete(key)
        })
        this.sessions.set(key, worker)
      }
      const response = await worker.request(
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
    }
  }

  async close(_handle: RuntimeHandle): Promise<void> {}

  async shutdown(): Promise<void> {
    const all = [...this.sessions.values()]
    this.sessions.clear()
    await Promise.all(all.map((w) => w.shutdown().catch(() => {})))
  }
}
