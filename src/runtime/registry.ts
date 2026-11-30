import fs from 'node:fs'
import path from 'node:path'
import { SERVICE_VERSION, type ServerConfig } from '../config.js'
import type { WorkspaceManager } from '../workspace/manager.js'
import type { StateStore } from '../workspace/store.js'
import { CodexAppServerProvider } from './codex-provider.js'
import { DshBridgeProvider } from './dsh-provider.js'
import { PiRuntimeProvider, resolvePiInstall } from './pi-provider.js'
import {
  evaluateRuntimeMatrix,
  type RuntimeProbe,
  type RuntimeProvider,
  type RuntimeProviderId,
  type RuntimeToolDefinition,
} from './provider.js'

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
  options: {
    installPath?: string
    config?: Pick<ServerConfig, 'execBackend' | 'deploymentProfile' | 'maxJobTimeoutMs'>
    dshBridgeEnv?: ServerConfig['dshBridgeEnv']
    runtimePreset?: string
  } = {},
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
      isolationModes: ['development', 'full-access'],
      reason: options.installPath
        ? `No supported Pi SDK installation found at "${options.installPath}".`
        : 'Pi SDK (@earendil-works/pi-coding-agent or @mariozechner/pi-coding-agent) not detected on this host.',
      warnings: [],
    }
  }

  if (id === 'dsh') {
    const bin = options.installPath || process.env.DSH_INSTALL_PATH
    const dshBridgeEnv = options.dshBridgeEnv ?? {
      DSH_CLI_PATH: process.env.DSH_CLI_PATH,
      DSH_PARETO_PATH: process.env.DSH_PARETO_PATH,
      DSH_NODE_PATH: process.env.DSH_NODE_PATH,
    }
    if (!bin) {
      return {
        id: 'dsh',
        available: false,
        status: 'unavailable',
        version: null,
        installPath: options.installPath ?? null,
        supportedModes: ['native'],
        isolationModes: ['development', 'full-access'],
        reason: 'DSH coding bridge launcher not found; configure DSH_INSTALL_PATH.',
        warnings: [],
      }
    }
    const provider = new DshBridgeProvider({
      runtimeInstallPath: bin,
      runtimeInstallPaths: { dsh: bin },
      runtimePreset: options.runtimePreset ?? process.env.RUNTIME_PRESET ?? '',
      dshBridgeEnv,
      execBackend: options.config?.execBackend ?? 'local',
      deploymentProfile: options.config?.deploymentProfile ?? 'development',
    })
    try {
      return await provider.probe()
    } finally {
      await provider.shutdown()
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
    dataDir: '/tmp',
    runtimeInstallPath: bin,
    runtimeInstallPaths: { codex: bin },
    execBackend: options.config?.execBackend ?? 'local',
    deploymentProfile: options.config?.deploymentProfile ?? 'development',
    maxJobTimeoutMs: options.config?.maxJobTimeoutMs ?? 120_000,
    syncWaitMs: 3000,
    maxOutputBytes: 32 * 1024,
    maxConcurrentJobs: 2,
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

export interface RuntimePoolEntry {
  id: RuntimeProviderId
  provider: RuntimeProvider
  tools: RuntimeToolDefinition[]
}

/**
 * Holds initialized external runtime providers for workspace-bound routing.
 * Providers are validated against the isolation matrix at startup; no silent fallback.
 */
export class RuntimePool {
  private readonly entries = new Map<RuntimeProviderId, RuntimePoolEntry>()
  private codexProvider?: CodexAppServerProvider

  constructor(
    private readonly config: ServerConfig,
    private readonly store: StateStore,
    private readonly workspaces: WorkspaceManager,
  ) {}

  async init(): Promise<void> {
    if (this.config.deploymentProfile === 'preview') return
    for (const id of this.config.enabledRuntimeProviders) {
      if (id === 'native') continue
      const installPath = this.config.runtimeInstallPaths[id] ?? (id === this.config.runtimeProvider ? this.config.runtimeInstallPath : '')
      const matrix = evaluateRuntimeMatrix({
        runtimeProvider: id,
        runtimeToolMode: 'native',
        runtimeInstallPath: installPath,
        deploymentProfile: this.config.deploymentProfile,
        execBackend: this.config.execBackend,
        allowUnsandboxedExec: this.config.allowUnsandboxedExec,
      })
      if (!matrix.allowed) {
        throw new Error(matrix.reason ?? `Enabled runtime provider "${id}" is not allowed in this deployment profile.`)
      }
      let provider: RuntimeProvider
      if (id === 'pi') {
        provider = new PiRuntimeProvider({ ...this.config, runtimeInstallPath: installPath })
      } else if (id === 'codex') {
        this.codexProvider = new CodexAppServerProvider(
          { ...this.config, runtimeInstallPath: installPath, runtimeInstallPaths: { ...this.config.runtimeInstallPaths, codex: installPath } },
          this.store,
          this.workspaces,
        )
        provider = this.codexProvider
      } else if (id === 'dsh') {
        provider = new DshBridgeProvider({
          ...this.config,
          runtimeInstallPath: installPath,
          runtimeInstallPaths: { ...this.config.runtimeInstallPaths, dsh: installPath },
        })
      } else {
        throw new Error(`Unsupported runtime provider "${String(id)}".`)
      }
      const tools = await provider.describeTools('native')
      this.entries.set(id, { id, provider, tools })
    }
  }

  get(id: RuntimeProviderId): RuntimePoolEntry | undefined {
    return this.entries.get(id)
  }

  getCodex(): CodexAppServerProvider | undefined {
    return this.codexProvider
  }

  listExternal(): RuntimePoolEntry[] {
    return [...this.entries.values()]
  }

  enabledProviderIds(): RuntimeProviderId[] {
    return ['native', ...this.entries.keys()]
  }

  /** Automatically assign the least-loaded enabled harness for a principal (distributes subagents evenly). */
  async selectAutoProvider(principal?: string): Promise<RuntimeProviderId> {
    const enabled = this.enabledProviderIds()
    if (enabled.length <= 1) return 'native'
    const counts = new Map<RuntimeProviderId, number>(enabled.map((id) => [id, 0]))
    const workspaces = (await this.store.listWorkspaces()).filter((ws) => !principal || ws.principal === principal)
    for (const ws of workspaces) {
      const bound = (ws.runtimeProvider ?? 'native') as RuntimeProviderId
      if (counts.has(bound)) counts.set(bound, (counts.get(bound) ?? 0) + 1)
    }
    let best: RuntimeProviderId = enabled[0]!
    let bestCount = counts.get(best) ?? 0
    for (const id of enabled.slice(1)) {
      const count = counts.get(id) ?? 0
      if (count < bestCount) {
        best = id
        bestCount = count
      }
    }
    return best
  }

  /** Pre-clone validation called by openWorkspace; refuses unavailable/disallowed providers without fallback. */
  async assertProviderAvailable(id: RuntimeProviderId): Promise<void> {
    if (id === 'native') return
    if (!this.entries.has(id)) {
      throw new Error(
        `Runtime provider "${id}" is not enabled or unavailable on this server (enabled: ${this.enabledProviderIds().join(', ')}).`,
      )
    }
  }

  async shutdown(): Promise<void> {
    for (const entry of this.entries.values()) {
      await entry.provider.shutdown?.().catch(() => {})
    }
    this.entries.clear()
  }
}
