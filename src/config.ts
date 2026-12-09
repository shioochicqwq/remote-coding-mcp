import os from 'node:os'
import { sharedArtifactsFromEnv, type SharedRuntimeArtifacts } from './runtime/runtime-artifacts.js'
import type { WorkerIdentity } from './runtime/worker-launch.js'
import type { AgentDshConfig } from './delegation/dsh.js'
import type { AgentDevBridgeConfig } from './delegation/dev-bridge.js'
import type { AgentAgyRemoteConfig } from './delegation/agy-remote.js'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { parseDependencyAllowHosts } from './net/host-policy.js'
import { evaluateRuntimeMatrix, type RuntimeProviderId, type RuntimeToolMode } from './runtime/provider.js'

export const SERVICE_VERSION = '0.5.8-agent.1'

export type AuthMode = 'oauth21' | 'bearer' | 'none'
export type ExecBackend = 'local' | 'podman' | 'sandbox'
export type { RuntimeProviderId, RuntimeToolMode } from './runtime/provider.js'

export interface ServerConfig {
  host: string
  port: number
  publicBaseUrl: string
  dataDir: string
  allowedRepos: string[]
  githubToken: string
  githubApiBaseUrl: string
  authMode: AuthMode
  bearerToken: string
  oauthAdminPassword: string
  oauthRedirectUri: string
  oauthClientRegistry: string
  oauthAccessTtlSec: number
  oauthRefreshTtlSec: number
  syncWaitMs: number
  maxOutputBytes: number
  defaultReadLines: number
  maxJobTimeoutMs: number
  maxConcurrentJobs: number
  allowProtectedBranchPush: boolean
  execBackend: ExecBackend
  allowUnsandboxedExec: boolean
  /** Explicit operator opt-in to public HTTPS for the unsandboxed macOS LaunchAgent. */
  allowPublicMacos?: boolean
  /** Explicit native Windows single-user OAuth; actual ACLs checked before serving. */
  allowWindowsOAuth?: boolean
  deploymentProfile: 'development' | 'preview' | 'isolated'
  workspaceDir: string
  diskFloorBytes?: number
  installEstimateBytes?: number
  /** Operator-provisioned runtime artifacts only; never SDK homes or credential stores. */
  sharedRuntimeArtifacts?: SharedRuntimeArtifacts
  podmanImage: string
  podmanNetwork: string
  /** Package registry hosts reachable through `exec` with network: 'dependencies'. Empty disables it. */
  dependencyAllowHosts: string[]
  /** Pluggable tool runtime provider (default 'native'). Kept separate from execBackend. */
  runtimeProvider: RuntimeProviderId
  /** MCP tool contract mode ('compatible' or 'native'). */
  runtimeToolMode: RuntimeToolMode
  /** Administrator-selected absolute path to an external harness SDK or binary. */
  runtimeInstallPath: string
  /** Optional harness preset name (e.g., 'pareto'). */
  runtimePreset: string
  /** Trusted inputs to the DSH coding bridge launcher, not MCP tool arguments. */
  dshBridgeEnv: { DSH_CLI_PATH?: string; DSH_PARETO_PATH?: string; DSH_NODE_PATH?: string }
  /** Administrator-enabled runtime providers selectable at workspace creation time. */
  enabledRuntimeProviders: RuntimeProviderId[]
  /** Per-provider administrator-selected absolute install paths. */
  runtimeInstallPaths: Partial<Record<RuntimeProviderId, string>>
  /** Opt-in flag to allow MCP ImageContent blocks from read(encoding="image"). Default false (TextContent + base64 only). */
  allowImageContent: boolean
  /** Separate opt-in for the complete DSH agent, not the DSH tool bridge. */
  agentDsh?: AgentDshConfig
  /** Full Access handoff to the already-running dev DSH Web harness. */
  agentDevBridge?: AgentDevBridgeConfig
  /** Optional owner-authorized Antigravity Remote origin. */
  agentAgyRemote?: AgentAgyRemoteConfig
  /** OAuth client IDs allowed the read-only dev DSH session listing. */
  devSessionClientIds?: string[]
  /** Administrator-provisioned Linux subprocess service for ordinary full-access runtimes. */
  workerIdentity?: WorkerIdentity
  /**
   * Cross-client workspace access: `all` shares every workspace with every registered
   * client by default, `explicit` requires an administrator grant per workspace.
   */
  workspaceSharing: WorkspaceSharingMode
}

export type WorkspaceSharingMode = 'all' | 'explicit'

/** One explicit allowlist controls both dev-session listing and native-session binding. */
export function isDevSessionClient(config: Pick<ServerConfig, 'agentDevBridge' | 'devSessionClientIds'>, principal: string): boolean {
  return Boolean(config.agentDevBridge && config.devSessionClientIds?.includes(principal))
}

export function isAgySessionClient(config: Pick<ServerConfig, 'agentAgyRemote'>, principal: string): boolean {
  return Boolean(config.agentAgyRemote?.clientIds.includes(principal))
}

function parseIntEnv(name: string, fallback: number, min = 1): number {
  const raw = process.env[name]
  if (!raw) return fallback
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) && n >= min ? n : fallback
}

function parseBoolEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name]?.trim().toLowerCase()
  if (!raw) return fallback
  return raw === '1' || raw === 'true' || raw === 'yes'
}

const REPOSITORY_NAME = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/

function isExactRepo(name: string): boolean {
  return REPOSITORY_NAME.test(name) && !name.endsWith('/.') && !name.endsWith('/..')
}

export function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
}

export function assertSafeStartup(config: ServerConfig, platform: NodeJS.Platform = process.platform): void {
  if (platform === 'android' && (config.execBackend !== 'local' || !config.allowUnsandboxedExec)) {
    throw new Error('Native Termux requires EXEC_BACKEND=local and explicit ALLOW_UNSANDBOXED_EXEC=1; no supported kernel sandbox is available.')
  }
  if (platform === 'win32' && (config.deploymentProfile !== 'development' || config.authMode === 'oauth21')) {
    if (!config.allowWindowsOAuth || config.deploymentProfile !== 'isolated' || config.authMode !== 'oauth21' ||
        config.execBackend !== 'local' || !config.allowUnsandboxedExec || !config.oauthClientRegistry ||
        config.runtimeProvider !== 'native' || config.enabledRuntimeProviders.some(id => id !== 'native')) {
      throw new Error('Native Windows is an experimental development target unless opting in to the single-user native OAuth profile (ALLOW_WINDOWS_OAUTH=1); use WSL2 for sandbox isolation.')
    }
    const dirs = [config.dataDir, config.workspaceDir, config.oauthClientRegistry]
    const normalized = dirs.map(dir => path.win32.normalize(dir).toLowerCase())
    if (dirs.some(dir => !/^[A-Za-z]:\\/.test(dir) || path.win32.normalize(dir) !== dir || dir === path.win32.parse(dir).root) ||
        normalized.some((dir, i) => normalized.some((other, j) => i !== j && (dir === other || other.startsWith(dir + '\\'))))) {
      throw new Error('Windows OAuth requires separate canonical local-drive directories.')
    }
  }
  if (config.agentDsh && config.agentDevBridge) throw new Error('Configure either the managed DSH agent or the dev DSH bridge, not both.')
  if (config.agentDevBridge && (platform !== 'linux' || !process.getuid?.() || config.deploymentProfile !== 'isolated' ||
      config.execBackend !== 'local' || config.allowUnsandboxedExec !== true || config.authMode !== 'oauth21' ||
      !config.oauthClientRegistry || !config.workerIdentity || !path.isAbsolute(config.agentDevBridge.socketPath) ||
      path.normalize(config.agentDevBridge.socketPath) !== config.agentDevBridge.socketPath ||
      config.agentDevBridge.models.length < 1 || config.agentDevBridge.models.length > 8 ||
      !config.agentDevBridge.models.every(model => /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,95}$/.test(model)) ||
      !config.agentDevBridge.models.includes(config.agentDevBridge.defaultModel))) {
    throw new Error('The dev DSH bridge requires non-root isolated Linux Full Access, manual OAuth, a separate ordinary worker, and a canonical socket path.')
  }
  if (config.agentAgyRemote) {
    const a = config.agentAgyRemote
    const url = new URL(a.url)
    if (config.deploymentProfile !== 'isolated' || config.authMode !== 'oauth21' || !config.oauthClientRegistry ||
        url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
        !path.isAbsolute(a.tokenFile) || (a.caFile && !path.isAbsolute(a.caFile)) ||
        !path.isAbsolute(a.workspaceRoot) || path.normalize(a.workspaceRoot) !== a.workspaceRoot ||
        !a.clientIds.length || !a.models.length || !a.models.includes(a.defaultModel)) {
      throw new Error('AGY Remote requires isolated manual OAuth, an explicit client allowlist, HTTPS, credential files and a canonical owner-visible workspace root.')
    }
  }
  if (config.workerIdentity && (platform !== 'linux' || config.deploymentProfile !== 'isolated' ||
      !process.getuid?.() || config.execBackend !== 'local' || config.allowUnsandboxedExec !== true || config.authMode !== 'oauth21' ||
      !config.oauthClientRegistry || !Number.isSafeInteger(config.workerIdentity.uid) || config.workerIdentity.uid < 1 ||
      config.workerIdentity.uid === process.getuid?.() ||
      ![config.workerIdentity.socketPath, config.workerIdentity.scratchDir].every(value => path.isAbsolute(value) && path.normalize(value) === value && value !== '/'))) {
    throw new Error('Independent full-access workers require non-root Linux, distinct identities, canonical paths, and isolated manual OAuth mode.')
  }
  const containerBindAllowed = platform === 'linux' && parseBoolEnv('ALLOW_CONTAINER_BIND', false) &&
    (config.host === '0.0.0.0' || config.host === '::')
  if (!isLoopbackHost(config.host) && !containerBindAllowed) throw new Error('The service must listen on loopback.')
  if (containerBindAllowed && (config.deploymentProfile !== 'development' || config.authMode !== 'bearer' ||
      !/^[\x21-\x7e]{32,256}$/.test(config.bearerToken))) {
    throw new Error('Non-loopback container binding requires development mode and bearer auth with a 32–256 character MCP_BEARER_TOKEN.')
  }
  const publicUrl = new URL(config.publicBaseUrl)
  if (publicUrl.origin !== config.publicBaseUrl ||
      !(publicUrl.protocol === 'https:' || (publicUrl.protocol === 'http:' && isLoopbackHost(publicUrl.hostname)))) {
    throw new Error('PUBLIC_BASE_URL must be a canonical HTTPS origin (or HTTP loopback for local use).')
  }
  if (platform === 'darwin' && !isLoopbackHost(publicUrl.hostname)) {
    if (!config.allowPublicMacos || config.deploymentProfile !== 'isolated' || config.authMode !== 'oauth21' ||
        config.execBackend !== 'local' || !config.allowUnsandboxedExec || !config.oauthClientRegistry) {
      throw new Error('Native macOS is local only unless explicitly opting in to public HTTPS with a manual OAuth registry and full access (ALLOW_PUBLIC_MACOS=1).')
    }
  }
  if (config.deploymentProfile === 'development') {
    if (!isLoopbackHost(publicUrl.hostname)) throw new Error('Development mode is local only.')
    return
  }
  if (config.authMode !== 'oauth21' || (!config.oauthClientRegistry && config.oauthAdminPassword.length < 32) ||
      config.allowProtectedBranchPush || !config.allowedRepos.every(repo => isExactRepo(repo) ||
        (config.deploymentProfile === 'isolated' && repo === '*' && config.allowedRepos.length === 1))) {
    throw new Error('Service profiles require OAuth with a strong owner password, valid repository policy and no protected pushes.')
  }
  if (config.deploymentProfile === 'preview' && config.githubToken) {
    throw new Error('Preview requires no GitHub token.')
  }
  // Full-access mode keeps the isolated control plane (OAuth, ownership, trusted Git broker) but
  // runs commands and file tools directly as the service user. It must be requested explicitly.
  const sandboxed = config.execBackend === 'sandbox'
  const fullAccess = config.execBackend === 'local' && config.allowUnsandboxedExec
  if (config.deploymentProfile === 'isolated' && ((!sandboxed && !fullAccess) ||
      config.githubApiBaseUrl !== 'https://api.github.com' || config.allowedRepos.length === 0 ||
      !config.githubToken || (!config.oauthClientRegistry && !config.oauthRedirectUri) || config.workspaceDir === config.dataDir || config.workspaceDir === '/')) {
    throw new Error('Isolated mode requires the sandbox (or ALLOW_UNSANDBOXED_EXEC=1 for full access), separate workspace storage, a repository policy and a GitHub credential.')
  }
  const matrix = evaluateRuntimeMatrix({
    runtimeProvider: config.runtimeProvider,
    runtimeToolMode: config.runtimeToolMode,
    runtimeInstallPath: config.runtimeInstallPath,
    deploymentProfile: config.deploymentProfile,
    execBackend: config.execBackend,
    allowUnsandboxedExec: config.allowUnsandboxedExec,
  })
  if (!matrix.allowed) {
    throw new Error(matrix.reason ?? 'Unsupported runtime provider configuration.')
  }
}

export function loadConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  const host = process.env.HOST ?? '127.0.0.1'
  const port = parseIntEnv('PORT', 3100, 1)
  const authority = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
  const publicBaseUrl = (process.env.PUBLIC_BASE_URL ?? `http://${authority}:${port}`).replace(/\/+$/, '')
  const defaultDataDir = process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'remote-coding-mcp', 'var', 'control')
    : process.platform === 'darwin'
      ? path.join(os.homedir(), 'Library', 'Application Support', 'remote-coding-mcp', 'var', 'control')
      : process.platform === 'android'
        ? path.join(os.homedir(), '.local', 'share', 'remote-coding-mcp', 'var', 'control')
        : '/var/lib/remote-coding-mcp'
  const dataDir = path.resolve(process.env.DATA_DIR ?? defaultDataDir)
  const allowedRepos = (process.env.ALLOWED_REPOS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)

  const authModeRaw = (process.env.AUTH_MODE ?? 'oauth21').trim().toLowerCase()
  const authMode: AuthMode =
    authModeRaw === 'none' || authModeRaw === 'bearer' || authModeRaw === 'oauth21'
      ? authModeRaw
      : 'oauth21'

  const execBackendRaw = (process.env.EXEC_BACKEND ?? 'local').trim().toLowerCase()
  const execBackend: ExecBackend = execBackendRaw === 'podman' || execBackendRaw === 'sandbox' ? execBackendRaw : 'local'
  const runtimeProviderRaw = (process.env.RUNTIME_PROVIDER ?? 'native').trim().toLowerCase()
  if (runtimeProviderRaw !== 'native' && runtimeProviderRaw !== 'pi' && runtimeProviderRaw !== 'dsh' && runtimeProviderRaw !== 'codex') {
    throw new Error(`Invalid RUNTIME_PROVIDER "${runtimeProviderRaw}".`)
  }
  const runtimeProvider: RuntimeProviderId = runtimeProviderRaw
  const runtimeToolModeRaw = (process.env.RUNTIME_TOOL_MODE ?? (runtimeProvider === 'native' ? 'compatible' : 'native')).trim().toLowerCase()
  if (runtimeToolModeRaw !== 'compatible' && runtimeToolModeRaw !== 'native') {
    throw new Error(`Invalid RUNTIME_TOOL_MODE "${runtimeToolModeRaw}".`)
  }
  const runtimeToolMode: RuntimeToolMode = runtimeToolModeRaw
  const runtimeInstallPath = process.env.RUNTIME_INSTALL_PATH?.trim() ?? ''
  const runtimePreset = process.env.RUNTIME_PRESET?.trim() ?? ''
  const runtimeInstallPaths: Partial<Record<RuntimeProviderId, string>> = {}
  if (process.env.PI_INSTALL_PATH?.trim()) runtimeInstallPaths.pi = process.env.PI_INSTALL_PATH.trim()
  if (process.env.CODEX_INSTALL_PATH?.trim()) runtimeInstallPaths.codex = process.env.CODEX_INSTALL_PATH.trim()
  if (process.env.DSH_INSTALL_PATH?.trim()) runtimeInstallPaths.dsh = process.env.DSH_INSTALL_PATH.trim()
  if (runtimeInstallPath && runtimeProvider !== 'native' && !runtimeInstallPaths[runtimeProvider]) {
    runtimeInstallPaths[runtimeProvider] = runtimeInstallPath
  }
  const enabledSet = new Set<RuntimeProviderId>(['native', runtimeProvider])
  for (const key of ['pi', 'codex', 'dsh'] as const) {
    if (runtimeInstallPaths[key]) enabledSet.add(key)
  }
  if (process.env.ENABLED_RUNTIME_PROVIDERS?.trim()) {
    for (const raw of process.env.ENABLED_RUNTIME_PROVIDERS.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean)) {
      if (raw === 'native' || raw === 'pi' || raw === 'dsh' || raw === 'codex') enabledSet.add(raw)
      else throw new Error(`Invalid entry "${raw}" in ENABLED_RUNTIME_PROVIDERS.`)
    }
  }
  const enabledRuntimeProviders = [...enabledSet]
  const allowImageContent = parseBoolEnv('ALLOW_IMAGE_CONTENT', false)
  const profile = process.env.DEPLOYMENT_PROFILE ?? 'development'
  if (profile !== 'development' && profile !== 'preview' && profile !== 'isolated') throw new Error('Invalid DEPLOYMENT_PROFILE.')
  const workspaceDir = path.resolve(process.env.WORKSPACE_DIR ?? path.join(overrides.dataDir ?? dataDir, 'workspaces'))
  const credentials = process.env.CREDENTIALS_DIRECTORY
  function credential(name: string, fallback: string): string {
    if (!credentials) return fallback
    try {
      return readFileSync(path.join(credentials, name), 'utf8').trimEnd()
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      return ''
    }
  }

  return {
    host,
    port,
    publicBaseUrl,
    dataDir,
    allowedRepos,
    githubToken: credential('github-token', process.env.GITHUB_TOKEN ?? ''),
    githubApiBaseUrl: (process.env.GITHUB_API_BASE_URL ?? 'https://api.github.com').replace(/\/+$/, ''),
    authMode,
    bearerToken: process.env.MCP_BEARER_TOKEN ?? '',
    oauthAdminPassword: credential('oauth-owner-password', process.env.OAUTH_ADMIN_PASSWORD ?? ''),
    oauthRedirectUri: process.env.OAUTH_REDIRECT_URI ?? '',
    oauthClientRegistry: process.env.OAUTH_CLIENT_REGISTRY ? path.resolve(process.env.OAUTH_CLIENT_REGISTRY) : '',
    oauthAccessTtlSec: parseIntEnv('OAUTH_ACCESS_TTL_SEC', 3600, 60),
    oauthRefreshTtlSec: parseIntEnv('OAUTH_REFRESH_TTL_SEC', 30 * 24 * 3600, 300),
    syncWaitMs: parseIntEnv('SYNC_WAIT_MS', 3000, 50),
    maxOutputBytes: parseIntEnv('MAX_OUTPUT_BYTES', 32 * 1024, 512),
    defaultReadLines: parseIntEnv('DEFAULT_READ_LINES', 500, 10),
    maxJobTimeoutMs: parseIntEnv('MAX_JOB_TIMEOUT_MS', 30 * 60 * 1000, 1000),
    maxConcurrentJobs: parseIntEnv('MAX_CONCURRENT_JOBS', 2, 1),
    allowProtectedBranchPush: parseBoolEnv('ALLOW_PROTECTED_BRANCH_PUSH', false),
    execBackend,
    allowUnsandboxedExec: parseBoolEnv('ALLOW_UNSANDBOXED_EXEC', false),
    allowPublicMacos: parseBoolEnv('ALLOW_PUBLIC_MACOS', false),
    allowWindowsOAuth: parseBoolEnv('ALLOW_WINDOWS_OAUTH', false),
    deploymentProfile: profile,
    workspaceDir,
    diskFloorBytes: parseIntEnv('RCM_DISK_FLOOR_BYTES', 64 * 1024 * 1024, 0),
    installEstimateBytes: parseIntEnv('RCM_INSTALL_ESTIMATE_BYTES', 128 * 1024 * 1024, 0),
    sharedRuntimeArtifacts: sharedArtifactsFromEnv(),
    podmanImage: process.env.PODMAN_IMAGE ?? 'docker.io/library/node:22-bookworm',
    podmanNetwork: process.env.PODMAN_NETWORK ?? 'slirp4netns',
    dependencyAllowHosts: parseDependencyAllowHosts(process.env.DEPENDENCY_ALLOW_HOSTS),
    runtimeProvider,
    runtimeToolMode,
    runtimeInstallPath,
    runtimePreset,
    dshBridgeEnv: {
      DSH_CLI_PATH: process.env.DSH_CLI_PATH?.trim() || undefined,
      DSH_PARETO_PATH: process.env.DSH_PARETO_PATH?.trim() || undefined,
      DSH_NODE_PATH: process.env.DSH_NODE_PATH?.trim() || undefined,
    },
    allowImageContent,
    workerIdentity: process.env.RCM_WORKER_SOCKET ? {
      socketPath: process.env.RCM_WORKER_SOCKET,
      scratchDir: process.env.RCM_WORKER_SCRATCH ?? '',
      uid: Number(process.env.RCM_WORKER_UID),
      workspaceDir: overrides.workspaceDir ?? workspaceDir,
    } : undefined,
    devSessionClientIds: (process.env.AGENT_DSH_SESSION_CLIENT_IDS ?? '').split(',').map(value => value.trim()).filter(Boolean),
    agentAgyRemote: process.env.AGENT_AGY_REMOTE_URL ? {
      url: process.env.AGENT_AGY_REMOTE_URL,
      tokenFile: process.env.AGENT_AGY_REMOTE_TOKEN_FILE ?? (credentials ? path.join(credentials, 'agy-remote-token') : ''),
      caFile: process.env.AGENT_AGY_REMOTE_CA_FILE,
      workspaceRoot: process.env.AGENT_AGY_REMOTE_WORKSPACE_ROOT ?? workspaceDir,
      models: (process.env.AGENT_AGY_REMOTE_MODELS ?? 'native-default').split(',').map(x => x.trim()).filter(Boolean),
      defaultModel: (process.env.AGENT_AGY_REMOTE_DEFAULT_MODEL ?? 'native-default').trim(),
      clientIds: (process.env.AGENT_AGY_REMOTE_CLIENT_IDS ?? '').split(',').map(x => x.trim()).filter(Boolean),
    } : undefined,
    agentDevBridge: process.env.AGENT_DSH_BRIDGE_SOCKET ? {
      socketPath: path.resolve(process.env.AGENT_DSH_BRIDGE_SOCKET),
      models: (process.env.AGENT_DSH_BRIDGE_MODELS ?? 'gpt-6.2-sol').split(',').map(model => model.trim()).filter(Boolean),
      defaultModel: (process.env.AGENT_DSH_BRIDGE_DEFAULT_MODEL ?? 'gpt-6.2-sol').trim(),
    } : undefined,
    agentDsh: process.env.AGENT_DSH_RUNTIME_DIR ? {
      runtimeDir: process.env.AGENT_DSH_RUNTIME_DIR,
      nodePath: process.env.AGENT_DSH_NODE_PATH ?? '',
      messagesUrl: process.env.AGENT_DSH_MESSAGES_URL ?? 'https://api.deepseek.com/anthropic/v1/messages',
      modelKeyFile: process.env.AGENT_DSH_MODEL_KEY_FILE ?? (credentials ? path.join(credentials, 'agent-model-key') : ''),
      models: (process.env.AGENT_DSH_MODELS ?? 'deepseek-flash').split(',').map(model => model.trim()).filter(Boolean),
    } : undefined,
    workspaceSharing: (process.env.WORKSPACE_SHARING ?? '').trim().toLowerCase() === 'explicit' ? 'explicit' : 'all',
    ...overrides,
    runtimeInstallPaths: {
      ...runtimeInstallPaths,
      ...(overrides.runtimeInstallPath && (overrides.runtimeProvider ?? runtimeProvider) !== 'native'
        ? { [(overrides.runtimeProvider ?? runtimeProvider) as RuntimeProviderId]: overrides.runtimeInstallPath }
        : {}),
      ...(overrides.runtimeInstallPaths ?? {}),
    },
    enabledRuntimeProviders: overrides.enabledRuntimeProviders ?? [
      ...new Set<RuntimeProviderId>([
        ...enabledRuntimeProviders,
        ...(overrides.runtimeProvider ? [overrides.runtimeProvider] : []),
        ...((overrides.runtimeInstallPaths ? Object.keys(overrides.runtimeInstallPaths) : []) as RuntimeProviderId[]),
      ]),
    ],
  }
}

export function isRepoAllowed(repo: string, allowedRepos: string[]): boolean {
  if (!isExactRepo(repo)) return false
  const normalized = repo.toLowerCase()
  if (allowedRepos.length === 0) return false
  for (const pattern of allowedRepos) {
    const p = pattern.trim().toLowerCase()
    if (!p) continue
    if (p === '*' || p === normalized) return true
    if (p.endsWith('/*')) {
      const prefix = p.slice(0, -1)
      if (normalized.startsWith(prefix)) return true
    }
  }
  return false
}
