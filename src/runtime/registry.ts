import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { SERVICE_VERSION, type ServerConfig } from '../config.js'
import { CodexAppServerProvider } from './codex-provider.js'
import { DshBridgeProvider } from './dsh-provider.js'
import { PiRuntimeProvider, resolvePiInstall } from './pi-provider.js'
import type { RuntimeProbe, RuntimeProvider, RuntimeProviderId } from './provider.js'

function findBinary(name: string, explicitPath?: string): string | null {
  if (explicitPath && path.isAbsolute(explicitPath) && fs.existsSync(explicitPath)) {
    return explicitPath
  }
  const pathEnv = process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin'
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue
    const candidate = path.join(dir, name)
    try {
      fs.accessSync(candidate, fs.constants.X_OK)
      return candidate
    } catch {
      // continue
    }
  }
  return null
}

function readBinaryVersion(binPath: string): string | null {
  try {
    const res = spawnSync(binPath, ['--version'], {
      encoding: 'utf8',
      timeout: 5000,
      env: { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8' },
    })
    if (res.status !== 0) return null
    const line = (res.stdout || res.stderr || '').split('\n').map((l) => l.trim()).find(Boolean)
    return line ?? null
  } catch {
    return null
  }
}

function discoverPiCandidatePaths(explicitPath?: string): string[] {
  const candidates: string[] = []
  if (explicitPath) candidates.push(explicitPath)
  const piBin = findBinary('pi')
  if (piBin) {
    try {
      const real = fs.realpathSync(piBin)
      let cur = path.dirname(real)
      for (let i = 0; i < 4; i++) {
        if (fs.existsSync(path.join(cur, 'package.json'))) {
          candidates.push(cur)
          break
        }
        const parent = path.dirname(cur)
        if (parent === cur) break
        cur = parent
      }
    } catch {
      // ignore
    }
  }
  for (const root of ['/usr/local/lib/node_modules', '/usr/lib/node_modules']) {
    for (const pkg of ['@earendil-works/pi-coding-agent', '@mariozechner/pi-coding-agent']) {
      candidates.push(path.join(root, ...pkg.split('/')))
    }
  }
  return [...new Set(candidates)]
}

export async function probeRuntimeProvider(
  id: RuntimeProviderId,
  options: { installPath?: string; config?: Pick<ServerConfig, 'execBackend' | 'deploymentProfile' | 'maxJobTimeoutMs'> } = {},
): Promise<RuntimeProbe> {
  if (id === 'native') {
    return {
      id: 'native',
      available: true,
      status: 'ready',
      version: SERVICE_VERSION,
      installPath: null,
      supportedModes: ['compatible', 'native'],
      isolationModes: ['sandbox', 'full-access', 'development'],
      warnings: [],
    }
  }

  if (id === 'pi') {
    const candidates = discoverPiCandidatePaths(options.installPath)
    for (const candidate of candidates) {
      const resolved = resolvePiInstall(candidate)
      if (!resolved) continue
      const provider = new PiRuntimeProvider({
        runtimeInstallPath: resolved.entryPath,
        execBackend: options.config?.execBackend ?? 'local',
        deploymentProfile: options.config?.deploymentProfile ?? 'development',
        maxJobTimeoutMs: options.config?.maxJobTimeoutMs ?? 120_000,
      })
      return provider.probe()
    }
    return {
      id: 'pi',
      available: false,
      status: 'unavailable',
      version: null,
      installPath: options.installPath ?? null,
      packageName: null,
      supportedModes: ['native'],
      isolationModes: ['development', 'full-access', 'sandbox'],
      reason: options.installPath
        ? `No supported Pi SDK installation found at "${options.installPath}".`
        : 'Pi SDK (@earendil-works/pi-coding-agent or @mariozechner/pi-coding-agent) not detected on this host.',
      warnings: [],
    }
  }

  if (id === 'dsh') {
    const bin = findBinary('dsh', options.installPath)
    const version = bin ? readBinaryVersion(bin) : null
    return {
      id: 'dsh',
      available: Boolean(bin),
      status: bin ? 'experimental' : 'unavailable',
      version,
      installPath: bin,
      supportedModes: ['native'],
      isolationModes: [],
      reason: bin
        ? 'DSH binary detected, but DSH coding bridge is experimental and not yet enabled in v0.3.0-preview.'
        : 'dsh binary not detected on PATH.',
      warnings: [],
    }
  }

  const bin = findBinary('codex', options.installPath)
  if (!bin) {
    return {
      id: 'codex',
      available: false,
      status: 'unavailable',
      version: null,
      installPath: options.installPath ?? null,
      supportedModes: ['native'],
      isolationModes: ['development', 'full-access'],
      reason: 'codex binary not detected on PATH.',
      warnings: [],
    }
  }
  const codexProvider = new CodexAppServerProvider({
    runtimeInstallPath: bin,
    execBackend: options.config?.execBackend ?? 'local',
    deploymentProfile: options.config?.deploymentProfile ?? 'development',
    maxJobTimeoutMs: options.config?.maxJobTimeoutMs ?? 120_000,
    syncWaitMs: 3000,
    maxOutputBytes: 32 * 1024,
  })
  try {
    return await codexProvider.probe()
  } finally {
    await codexProvider.shutdown()
  }
}

export async function detectInstalledRuntimes(options: {
  piPath?: string
  dshPath?: string
  codexPath?: string
} = {}): Promise<RuntimeProbe[]> {
  return Promise.all([
    probeRuntimeProvider('native'),
    probeRuntimeProvider('pi', { installPath: options.piPath }),
    probeRuntimeProvider('dsh', { installPath: options.dshPath }),
    probeRuntimeProvider('codex', { installPath: options.codexPath }),
  ])
}

export function createExternalRuntimeProvider(config: ServerConfig): RuntimeProvider | null {
  if (config.runtimeProvider === 'native') return null
  if (config.runtimeProvider === 'pi') return new PiRuntimeProvider(config)
  if (config.runtimeProvider === 'codex') return new CodexAppServerProvider(config)
  if (config.runtimeProvider === 'dsh') return new DshBridgeProvider(config)
  throw new Error(`Runtime provider "${String(config.runtimeProvider)}" is not supported for execution in this release.`)
}
