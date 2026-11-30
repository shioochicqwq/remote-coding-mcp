import { spawn } from 'node:child_process'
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

async function runPiWorker(
  payload: Record<string, unknown>,
  workspaceRoot: string,
  timeoutMs = 120_000,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [PI_WORKER_PATH], {
      cwd: workspaceRoot,
      env: buildScrubbedWorkerEnv(workspaceRoot),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let settled = false

    const fail = (err: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      try { child.kill('SIGKILL') } catch { /* ignore */ }
      reject(err)
    }

    const onAbort = () => fail(new Error('Pi tool execution aborted.'))
    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    const timer = setTimeout(() => fail(new Error('Pi worker timed out.')), timeoutMs)

    child.stdout.on('data', (buf: Buffer) => {
      stdoutBytes += buf.length
      if (stdoutBytes > MAX_WORKER_STDOUT) {
        fail(new Error('Pi worker output exceeded 2 MiB cap.'))
        return
      }
      stdout.push(buf)
    })
    child.stderr.on('data', (buf: Buffer) => {
      if (stderrBytes < 16_384) {
        stderrBytes += buf.length
        stderr.push(buf)
      }
    })
    child.stdin.on('error', () => { /* ignore */ })
    child.once('error', (err) => fail(err))
    child.once('close', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      const raw = Buffer.concat(stdout).toString('utf8').trim()
      if (!raw) {
        const errText = Buffer.concat(stderr).toString('utf8').trim()
        reject(new Error(errText || 'Pi worker exited without output.'))
        return
      }
      try {
        resolve(JSON.parse(raw) as Record<string, unknown>)
      } catch {
        reject(new Error('Pi worker returned invalid JSON.'))
      }
    })
    child.stdin.end(Buffer.from(JSON.stringify(payload), 'utf8'))
  })
}

export class PiRuntimeProvider implements RuntimeProvider {
  readonly id = 'pi' as const
  private cachedTools: RuntimeToolDefinition[] | null = null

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
      const response = await runPiWorker(
        {
          action: 'call',
          piEntry: resolved.entryPath,
          workspaceRoot: handle.checkoutDir,
          toolName: call.name,
          args: call.arguments,
          readOnly: handle.readOnly,
        },
        handle.checkoutDir,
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
}
