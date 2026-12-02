import { CLIENT_ID, validManualRedirect } from '../auth/client-registry.js'
import {
  isHandshakeComplete,
  readConnectionTelemetryFile,
  type ClientConnectionTelemetry,
  type ConnectionTelemetrySnapshot,
} from '../auth/connection-telemetry.js'
import { evaluateRuntimeMatrix, type RuntimeProviderId, type RuntimeToolMode } from '../runtime/provider.js'
import {
  CLIENT_PRESETS,
  findClientSecret,
  listRegisteredClients,
  readClientSecretValue,
  resolveClientPreset,
  type RegisteredClientInfo,
} from '../cli/client.js'
import { detectDistro, detectPackageManager, formatInstallHint } from '../cli/deps.js'
import { runDoctor, type DoctorReport } from '../cli/doctor.js'
import { getLaunchdStatus, LAUNCHD_LABEL, readLaunchdLogs } from '../cli/launchd.js'
import { installedVersion, type Layout } from '../cli/layout.js'
import { detectToolchain, nodeVersionOk, REQUIRED_BWRAP, REQUIRED_GIT, type Toolchain } from '../cli/probe.js'
import {
  QuickSessionController,
  quickBaseDirectory,
  quickPlatformPolicy,
  validateQuickSessionConfig,
  type QuickSessionConfig,
  type QuickSessionEvent,
  type QuickSessionHandle,
  type QuickSessionHooks,
  type QuickSessionStateSnapshot,
  type QuickSessionTelemetryState,
} from '../cli/quick-controller.js'
import { resolveEnabledRuntimeProviders, resolveProviderInstallPath } from '../cli/runtime.js'
import {
  fetchHealth,
  isFullAccess,
  isLoopbackHostname,
  isServiceRunning,
  journalTail,
  loadServerEnv,
  repoList,
  resolveGithubToken,
  systemctlShow,
  validateAllowedRepos,
  validatePublicUrl,
  type HealthProbe,
} from '../cli/serverenv.js'
import { inspectRuntimeInstallPath } from '../cli/setup-steps.js'
import { availableTunnelProviders, tunnelProviderAvailability, type TunnelProviderId } from '../cli/tunnel-provider.js'
import { isRoot, statOrNull, versionAtLeast } from '../cli/util.js'
import { listWorkspaceSummaries } from '../cli/workspace.js'
import type { OperationTracker } from './operations.js'
import { redactSensitiveText } from './security.js'
import type {
  CapabilitiesDto,
  ClientItemDto,
  ClientsDto,
  ConnectionPlanRequest,
  ConnectionPlanResponse,
  ConnectionPlanWarning,
  ConnectionStartRequest,
  DependencyStatusDto,
  DiagnosticsDto,
  HandshakeState,
  LocalServiceState,
  LogEntryDto,
  LogsDto,
  OperationState,
  ProviderAvailability,
  ProviderCatalogEntry,
  ProviderId,
  RevealSecretResponse,
  RuntimeItemDto,
  RuntimesDto,
  StatusDto,
  SupportedPlatform,
  TunnelState,
  UiMode,
  WorkspacesDto,
} from './types.js'

const LIVE_HANDSHAKE_WINDOW_MS = 30 * 60 * 1000
const RUNTIME_LABELS: Record<RuntimeProviderId, string> = {
  native: 'Native (built-in)',
  pi: 'Pi coding agent',
  codex: 'Codex CLI',
  dsh: 'DeepSeek Harness (dsh)',
}
const ALL_RUNTIMES: readonly RuntimeProviderId[] = ['native', 'pi', 'codex', 'dsh']

export interface AdapterActionResult<T = unknown> {
  status: number
  body: T
}

export type UiEventListener = (eventName: string, data: unknown) => void

export interface UiBackendAdapter {
  readonly mode: UiMode
  getCapabilities(): Promise<CapabilitiesDto>
  getStatus(currentOperationId: string | null): Promise<StatusDto>
  getWorkspaces(): Promise<WorkspacesDto>
  getRuntimes(): Promise<RuntimesDto>
  getClients(): Promise<ClientsDto>
  getDiagnostics(options?: { refresh?: boolean }): Promise<DiagnosticsDto>
  getLogs(lines?: number): Promise<LogsDto>
  planConnection(req: ConnectionPlanRequest): Promise<ConnectionPlanResponse>
  startConnection(req: ConnectionStartRequest, tracker: OperationTracker): Promise<AdapterActionResult>
  stopConnection(confirm: boolean, tracker: OperationTracker): Promise<AdapterActionResult>
  cancelOperation?(operationId: string, tracker: OperationTracker): Promise<OperationState | null>
  subscribeEvents?(listener: UiEventListener): () => void
  close?(): Promise<void>
  revealClientSecret(clientId: string): Promise<AdapterActionResult<RevealSecretResponse | { error: string }>>
}

const ALL_SUPPORTED_PLATFORMS: readonly SupportedPlatform[] = ['linux', 'darwin', 'win32', 'android']

const PROVIDER_METADATA: Record<
  TunnelProviderId,
  {
    name: string
    recommended?: boolean
    summary: string
    prerequisites: string[]
    tradeoffs: string[]
    cliFallback: string
  }
> = {
  auto: {
    name: 'Automatic',
    recommended: true,
    summary: 'Tries Cloudflare Quick, then Tunnl.gg, then localhost.run during initial allocation with no account required.',
    prerequisites: ['Outbound HTTPS or SSH access from this machine'],
    tradeoffs: [
      'Temporary HTTPS URL changes on restart and requires rebinding your AI client.',
      'Best for a quick first trial; choose a stable provider for recurring daily tasks.',
    ],
    cliFallback: 'rcm quick --provider auto',
  },
  'cloudflare-quick': {
    name: 'Cloudflare Quick',
    summary: 'Creates a temporary *.trycloudflare.com HTTPS tunnel without a Cloudflare account.',
    prerequisites: ['cloudflared binary installed'],
    tradeoffs: ['URL rotates on every tunnel restart; requires explicit rebind in your AI client.'],
    cliFallback: 'rcm quick --provider cloudflare-quick',
  },
  tunnl: {
    name: 'Tunnl.gg temporary',
    summary: 'Reverse-SSH temporary HTTPS endpoint via tunnl.gg without account setup.',
    prerequisites: ['OpenSSH client (ssh) installed'],
    tradeoffs: ['Ephemeral hostname changes when reconnected; requires explicit rebind.'],
    cliFallback: 'rcm quick --provider tunnl',
  },
  'localhost-run': {
    name: 'localhost.run temporary',
    summary: 'Reverse-SSH temporary HTTPS tunnel via localhost.run without creating an account.',
    prerequisites: ['OpenSSH client (ssh) installed'],
    tradeoffs: ['Ephemeral hostname rotates across restarts; requires explicit rebind.'],
    cliFallback: 'rcm quick --provider localhost-run',
  },
  'tunnl-stable': {
    name: 'Tunnl.gg Stable',
    summary: 'Fixed HTTPS address over SSH with strict host-key verification and linked dedicated key.',
    prerequisites: ['Tunnl.gg account', 'Dedicated SSH key linked to your Tunnl.gg account', 'OpenSSH client'],
    tradeoffs: ['Preserves OAuth client credentials and tokens across restarts when origin stays unchanged.'],
    cliFallback: 'rcm quick --provider tunnl-stable --ssh-key /path/to/key',
  },
  ngrok: {
    name: 'ngrok',
    summary: 'Account-provided static dev hostname via ngrok agent (traffic inspection disabled).',
    prerequisites: ['ngrok account with static dev domain', 'ngrok agent auth token', 'ngrok CLI installed'],
    tradeoffs: ['Stable URL avoids repeat client rebinding; subject to ngrok plan bandwidth/connection limits.'],
    cliFallback: 'rcm quick --provider ngrok',
  },
  tailscale: {
    name: 'Tailscale Funnel',
    summary: 'Publishes your tailnet *.ts.net HTTPS hostname using Tailscale Funnel without overwriting existing Serve rules.',
    prerequisites: ['Tailscale installed and signed in', 'Tailscale Funnel enabled on your tailnet'],
    tradeoffs: ['Stable ts.net origin; refuses to overwrite an existing Tailscale Serve configuration.'],
    cliFallback: 'rcm quick --provider tailscale',
  },
  'cloudflare-named': {
    name: 'Cloudflare Named',
    summary: 'Uses an existing Cloudflare Named Tunnel credential and custom HTTPS domain.',
    prerequisites: ['Owned domain on Cloudflare DNS', 'Existing Cloudflare Tunnel credential', 'cloudflared installed'],
    tradeoffs: ['Full domain ownership and stable OAuth origin; automatic tunnel provisioning is a separate future feature.'],
    cliFallback: 'rcm quick --provider cloudflare-named --origin https://rcm.example.com --credentials-file /path/to/creds.json',
  },
  custom: {
    name: 'Custom endpoint',
    summary: 'Bring your own TLS reverse proxy (Caddy, Nginx, Traefik) forwarding to the local RCM port.',
    prerequisites: ['Existing HTTPS reverse proxy with valid TLS certificate', 'Configured local RCM port'],
    tradeoffs: ['Complete control over TLS and DNS; operator manages proxy configuration and renewals.'],
    cliFallback: 'rcm proxy init caddy',
  },
}

function supportedPlatformsFor(id: TunnelProviderId): SupportedPlatform[] {
  return ALL_SUPPORTED_PLATFORMS.filter((plat) => availableTunnelProviders(plat).some((item) => item.id === id))
}

export function normalizeProviderId(raw: string | undefined): ProviderId | null {
  if (!raw) return null
  const normalized = raw.trim().toLowerCase()
  if (normalized === 'tunnl-temp') return 'tunnl'
  if (normalized === 'tailscale-funnel') return 'tailscale'
  if (Object.hasOwn(PROVIDER_METADATA, normalized)) return normalized as ProviderId
  return null
}

export function buildProviderCatalog(
  mode: UiMode,
  platform: NodeJS.Platform = process.platform,
  availabilityList?: ReturnType<typeof tunnelProviderAvailability>,
): ProviderCatalogEntry[] {
  const entries = availabilityList ?? tunnelProviderAvailability(platform)
  return entries.map((entry) => {
    const meta = PROVIDER_METADATA[entry.id]
    const group = entry.id === 'custom' ? 'advanced' : entry.stable ? 'stable' : 'temporary'
    const groupLabel: ProviderCatalogEntry['groupLabel'] =
      group === 'advanced' ? 'Advanced' : group === 'stable' ? 'Keep the same address' : 'Try without an account'

    let availability: ProviderAvailability
    let unavailableReason: string | undefined

    if (!entry.supported) {
      availability = 'unavailable'
      unavailableReason = `${meta.name} is not supported on ${platform}. Choose a supported provider or a custom endpoint.`
    } else if (mode === 'fixture') {
      availability = 'demo_only'
    } else if (entry.installed === false) {
      availability = 'unavailable'
      unavailableReason = entry.dependency
        ? `Required executable "${entry.dependency}" was not found on PATH. ${entry.installHint}`
        : `No supported temporary tunnel binary (${entry.alternatives.join(' or ')}) was found on PATH. ${entry.installHint}`
    } else {
      availability = 'available'
    }

    return {
      id: entry.id,
      name: meta.name,
      group,
      groupLabel,
      temporary: !entry.stable,
      ...(meta.recommended ? { recommended: true } : {}),
      summary: meta.summary,
      availability,
      ...(unavailableReason ? { unavailableReason } : {}),
      prerequisites: [...meta.prerequisites],
      tradeoffs: [...meta.tradeoffs],
      supportedPlatforms: supportedPlatformsFor(entry.id),
      cliFallback: meta.cliFallback,
    }
  })
}

export function classifyHandshakeState(
  record: Pick<ClientConnectionTelemetry, 'oauth_authorized_at' | 'mcp_initialized_at' | 'tools_listed_at' | 'last_seen_at'> | null | undefined,
  localService: LocalServiceState,
  nowMs: number = Date.now(),
): { state: HandshakeState; isHistorical: boolean } {
  if (!record) return { state: 'not-started', isHistorical: false }
  const hasAny = Boolean(record.oauth_authorized_at || record.mcp_initialized_at || record.tools_listed_at)
  if (!hasAny) return { state: 'not-started', isHistorical: false }

  const lastSeenMs = record.last_seen_at ? Date.parse(record.last_seen_at) : NaN
  const staleByAge = !Number.isFinite(lastSeenMs) || nowMs - lastSeenMs > LIVE_HANDSHAKE_WINDOW_MS
  const serviceNotLive = localService !== 'running'
  if (serviceNotLive || staleByAge) {
    return { state: 'historical', isHistorical: true }
  }
  if (isHandshakeComplete(record) || record.tools_listed_at) {
    return { state: 'tools-listed', isHistorical: false }
  }
  if (record.mcp_initialized_at) {
    return { state: 'mcp-initialized', isHistorical: false }
  }
  return { state: 'oauth-authorized', isHistorical: false }
}

export function normalizeOriginOrNull(raw: string | null | undefined): string | null {
  if (!raw || !raw.trim()) return null
  try {
    return new URL(raw.trim()).origin
  } catch {
    return null
  }
}

export function evaluateConnectionPlan(
  req: ConnectionPlanRequest,
  context: {
    mode: UiMode
    platform: NodeJS.Platform
    existingOrigin: string | null
    defaultPort: number
    providerAvailabilityList?: ReturnType<typeof tunnelProviderAvailability>
  },
): ConnectionPlanResponse {
  const catalog = buildProviderCatalog(context.mode, context.platform, context.providerAvailabilityList)
  const normalizedProvider = normalizeProviderId(req.provider)
  const provider = (normalizedProvider ? catalog.find((p) => p.id === normalizedProvider) : undefined) ?? catalog[0]!
  const errors: string[] = []
  const warnings: ConnectionPlanWarning[] = []
  const consentReasons: string[] = []

  if (!normalizedProvider || !catalog.some((p) => p.id === normalizedProvider)) {
    errors.push(`Unknown connection provider "${String(req.provider)}".`)
  }

  // Security mode & platform policy via shared quickPlatformPolicy
  const platformSupportsSandbox = context.platform === 'linux'
  const securityMode: 'sandboxed' | 'full-access' =
    req.securityMode === 'full-access' || !platformSupportsSandbox ? 'full-access' : 'sandboxed'
  const requiresExperimentalWindows = context.platform === 'win32'

  try {
    quickPlatformPolicy(context.platform, securityMode === 'full-access', requiresExperimentalWindows)
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    warnings.push({
      code: 'platform-policy-blocked',
      severity: 'block',
      title: `Quick Connect is not supported on ${context.platform}`,
      detail,
    })
    errors.push(detail)
  }

  if (!provider.supportedPlatforms.includes(context.platform as SupportedPlatform)) {
    warnings.push({
      code: 'provider-unsupported-platform',
      severity: 'block',
      title: `${provider.name} is not supported on ${context.platform}`,
      detail: `Supported platforms for ${provider.name}: ${provider.supportedPlatforms.join(', ')}.`,
    })
    errors.push(`Provider "${provider.name}" is not supported on ${context.platform}.`)
  }

  // Repo policy validation
  let normalizedRepos: string[] = []
  let wildcardRepos = false
  try {
    normalizedRepos = validateAllowedRepos(req.repos ?? '')
    wildcardRepos = normalizedRepos.length === 1 && normalizedRepos[0] === '*'
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err))
  }
  if (wildcardRepos) {
    warnings.push({
      code: 'wildcard-repo-policy',
      severity: 'warn',
      title: 'Wildcard repository policy ("*") selected',
      detail: 'All repositories accessible to the configured GitHub token will be permitted. Prefer exact owner/repo names when possible.',
    })
  }

  // Consent requirements
  consentReasons.push('public-endpoint-exposure')
  if (securityMode === 'full-access') {
    consentReasons.push('unsandboxed-full-access')
    warnings.push({
      code: 'unsandboxed-full-access',
      severity: 'warn',
      title: 'Unsandboxed full-access execution',
      detail:
        'Full access runs commands under the same OS account, files, credentials, and network without kernel isolation. Explicit operator consent is required.',
    })
  }
  if (requiresExperimentalWindows) {
    consentReasons.push('experimental-windows')
    warnings.push({
      code: 'experimental-windows-opt-in',
      severity: 'warn',
      title: 'Experimental native Windows Quick Connect',
      detail:
        'Native Windows Quick Connect requires explicit experimental opt-in and runs in Full Access mode with Windows ACL verification. Use WSL2 for sandboxed mode.',
    })
  }

  // Client preset & redirect URI via shared resolveClientPreset
  let preset = CLIENT_PRESETS.gemini
  try {
    preset = resolveClientPreset(req.clientPreset ?? 'gemini')
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err))
  }
  const effectiveRedirectUri = (req.redirectUri?.trim() || preset.redirectUri)
  if (!validManualRedirect(effectiveRedirectUri)) {
    errors.push('Redirect URI must be an exact HTTPS callback or an explicit-port HTTP loopback callback.')
  }

  // Custom URL validation
  let targetOrigin: string | null = null
  if (provider.id === 'custom') {
    try {
      targetOrigin = validatePublicUrl(req.customUrl ?? '')
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err))
    }
  } else if (req.proposedOrigin) {
    try {
      targetOrigin = validatePublicUrl(req.proposedOrigin)
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err))
    }
  }

  // Temporary URL repeat-binding warning
  if (provider.temporary) {
    warnings.push({
      code: 'temporary-url-repeat-binding',
      severity: 'warn',
      title: 'Temporary URL requires rebinding after restarts',
      detail:
        'Temporary tunnel hostnames change whenever the tunnel restarts, requiring you to update the MCP URL and re-authorize your AI client. Use a stable provider for recurring Gemini Tasks.',
    })
  }

  // Same-origin vs changed host rebind rule
  const existingOrigin = normalizeOriginOrNull(context.existingOrigin)
  let sameOrigin = false
  let requiresExplicitRebind = false
  let rebindReason = 'No previous public endpoint configured.'

  if (existingOrigin) {
    if (targetOrigin) {
      if (existingOrigin === targetOrigin) {
        sameOrigin = true
        requiresExplicitRebind = false
        rebindReason = 'Origin unchanged; existing OAuth client credentials and tokens can be reused without rebinding.'
      } else {
        sameOrigin = false
        requiresExplicitRebind = true
        rebindReason = `Endpoint origin changed from ${existingOrigin} to ${targetOrigin}. Forwarding must stop and you must explicitly rebind your AI client (no silent rebind).`
        warnings.push({
          code: 'origin-changed-rebind-required',
          severity: 'warn',
          title: 'Origin changed — explicit client rebind required',
          detail: rebindReason,
        })
      }
    } else if (provider.temporary) {
      sameOrigin = false
      requiresExplicitRebind = true
      rebindReason = `Previous endpoint was ${existingOrigin}; allocating a new temporary tunnel hostname requires explicit client rebinding (no silent rebind).`
      warnings.push({
        code: 'temporary-origin-rebind-required',
        severity: 'warn',
        title: 'New temporary host requires explicit rebind',
        detail: rebindReason,
      })
    } else {
      rebindReason = `Previous endpoint was ${existingOrigin}; keep the same origin to reuse existing OAuth credentials.`
    }
  }

  if (provider.availability === 'unavailable' && provider.supportedPlatforms.includes(context.platform as SupportedPlatform)) {
    warnings.push({
      code: 'provider-binary-missing',
      severity: 'warn',
      title: `${provider.name} dependency not detected on PATH`,
      detail: provider.unavailableReason ?? 'Install the required tunnel binary before starting.',
    })
  }

  // Copyable CLI equivalent commands
  const reposArg = normalizedRepos.length > 0 ? normalizedRepos.join(',') : 'owner/repo'
  const port = req.localPort ?? context.defaultPort
  const cliCommands: string[] = []
  const extraFlags = [
    securityMode === 'full-access' ? '--full-access' : '',
    requiresExperimentalWindows ? '--experimental-windows' : '',
    preset.id !== 'gemini' ? `--client ${preset.id}` : '',
  ]
    .filter(Boolean)
    .join(' ')
  if (provider.id === 'custom' && targetOrigin) {
    cliCommands.push(
      `rcm quick --provider custom --origin ${targetOrigin} --port ${port} --repos ${reposArg}${extraFlags ? ` ${extraFlags}` : ''}`,
    )
  } else {
    cliCommands.push(
      `rcm quick --provider ${provider.id} --repos ${reposArg}${extraFlags ? ` ${extraFlags}` : ''}`,
    )
  }
  cliCommands.push('rcm doctor')

  return {
    valid: errors.length === 0,
    mode: context.mode,
    provider,
    normalizedRepos,
    wildcardRepos,
    securityMode,
    requiresConsent: consentReasons.length > 0,
    consentReasons,
    requiredConsents: {
      consentPublicAccess: true,
      consentUnsandboxed: securityMode === 'full-access',
      consentExperimentalWindows: requiresExperimentalWindows,
    },
    clientPreset: {
      id: preset.id,
      label: preset.label,
      redirectUri: effectiveRedirectUri,
    },
    rebind: {
      existingOrigin,
      targetOrigin,
      sameOrigin,
      requiresExplicitRebind,
      reason: rebindReason,
    },
    warnings,
    errors,
    cliCommands,
  }
}

export interface RealAdapterOptions {
  platform?: NodeJS.Platform
  arch?: string
  isRootFn?: () => boolean
  detectToolchainFn?: () => Promise<Toolchain>
  fetchHealthFn?: (port: number, timeoutMs?: number) => Promise<HealthProbe>
  runDoctorFn?: (layout: Layout) => Promise<DoctorReport>
  listClientsFn?: (layout: Layout) => Promise<RegisteredClientInfo[]>
  findClientSecretFn?: typeof findClientSecret
  readClientSecretFn?: typeof readClientSecretValue
  readTelemetryFn?: (dataDir: string) => Promise<ConnectionTelemetrySnapshot>
  journalTailFn?: typeof journalTail
  nowFn?: () => number
  providerAvailabilityFn?: (platform: NodeJS.Platform) => ReturnType<typeof tunnelProviderAvailability>
  resolveGithubTokenFn?: (layout: Layout) => Promise<{ token: string | null; source: 'stored' | 'environment' | 'gh' | 'none' }>
  sessionHooks?: QuickSessionHooks
  quickBaseDir?: string
}

function mapQuickTelemetryToHandshake(telemetry: QuickSessionTelemetryState): {
  state: HandshakeState
  isHistorical: boolean
} {
  if (telemetry.toolsListed.fresh) return { state: 'tools-listed', isHistorical: false }
  if (telemetry.mcpInitialized.fresh) return { state: 'mcp-initialized', isHistorical: false }
  if (telemetry.oauthAuthorized.fresh) return { state: 'oauth-authorized', isHistorical: false }
  if (telemetry.hasHistoricActivity) return { state: 'historical', isHistorical: true }
  return { state: 'not-started', isHistorical: false }
}

function mapQuickStageToStatus(stage: QuickSessionStateSnapshot['stage']): {
  localService: LocalServiceState
  tunnel: TunnelState
} {
  switch (stage) {
    case 'starting-gate':
    case 'starting-tunnel':
      return { localService: 'starting', tunnel: 'allocating' }
    case 'preflight':
      return { localService: 'running', tunnel: 'verifying' }
    case 'ready':
    case 'telemetry':
      return { localService: 'running', tunnel: 'ready' }
    case 'reconnecting':
      return { localService: 'running', tunnel: 'reconnecting' }
    case 'stopping':
      return { localService: 'stopping', tunnel: 'stopped' }
    case 'stopped':
      return { localService: 'stopped', tunnel: 'stopped' }
    case 'error':
      return { localService: 'error', tunnel: 'error' }
    default:
      return { localService: 'stopped', tunnel: 'not-configured' }
  }
}

export function createRealUiAdapter(layout: Layout, options: RealAdapterOptions = {}): UiBackendAdapter {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const isRootFn = options.isRootFn ?? options.sessionHooks?.isRoot ?? isRoot
  const detectToolchainFn = options.detectToolchainFn ?? detectToolchain
  const fetchHealthFn = options.fetchHealthFn ?? fetchHealth
  const runDoctorFn = options.runDoctorFn ?? runDoctor
  const listClientsFn = options.listClientsFn ?? listRegisteredClients
  const findClientSecretFn = options.findClientSecretFn ?? findClientSecret
  const readClientSecretFn = options.readClientSecretFn ?? readClientSecretValue
  const readTelemetryFn = options.readTelemetryFn ?? readConnectionTelemetryFile
  const journalTailFn = options.journalTailFn ?? journalTail
  const nowFn = options.nowFn ?? options.sessionHooks?.now ?? (() => Date.now())
  const providerAvailabilityFn = options.providerAvailabilityFn ?? tunnelProviderAvailability
  const resolveGithubTokenFn =
    options.resolveGithubTokenFn ??
    (async (l: Layout) => {
      const resolved = await resolveGithubToken(l)
      const source: 'stored' | 'environment' | 'gh' | 'none' =
        resolved.source === 'env-file' || resolved.source === 'github-token-file-flag'
          ? 'stored'
          : resolved.source === 'environment'
            ? 'environment'
            : resolved.source === 'gh'
              ? 'gh'
              : 'none'
      return { token: resolved.token, source }
    })

  const controller = new QuickSessionController()
  const eventListeners = new Set<UiEventListener>()
  let activeHandle: QuickSessionHandle | null = null
  let activeStartOperationId: string | null = null
  let latestSessionSnapshot: QuickSessionStateSnapshot | null = null
  let cachedDiagnostics: DiagnosticsDto | null = null

  const emitUiEvent = (eventName: string, data: unknown) => {
    for (const listener of eventListeners) {
      try {
        listener(eventName, data)
      } catch {
        // Ignore subscriber errors
      }
    }
  }

  return {
    mode: 'real',

    subscribeEvents(listener: UiEventListener): () => void {
      eventListeners.add(listener)
      return () => {
        eventListeners.delete(listener)
      }
    },

    async close(): Promise<void> {
      if (activeHandle) {
        await activeHandle.stop()
        activeHandle = null
      } else if (controller.running) {
        await controller.stop()
      }
      latestSessionSnapshot = controller.getState()
      eventListeners.clear()
    },

    async getCapabilities(): Promise<CapabilitiesDto> {
      const distro = detectDistro({ platform })
      const packageManager = detectPackageManager({ platform })
      const tools = await detectToolchainFn()
      const supportsSandbox = platform === 'linux' && Boolean(tools.bwrap.path)
      const supportsNativeOAuth = ['linux', 'darwin', 'android', 'win32'].includes(platform)
      const platformNotices: string[] = []
      if (platform === 'win32') {
        platformNotices.push(
          'Native Windows Quick Connect is experimental, runs without a kernel sandbox (Full Access), and requires explicit Windows experimental opt-in. Use WSL2 for sandboxed mode.',
        )
      }
      if (platform === 'darwin' || platform === 'android') {
        platformNotices.push('No kernel sandbox on this platform; jobs share the current OS account and network.')
      }

      const dependencies: DependencyStatusDto[] = [
        {
          id: 'node',
          label: 'Node.js',
          installed: Boolean(tools.node.path) && nodeVersionOk(tools.node.versionNumbers),
          version: tools.node.version,
          required: '>= 20.19.0',
          installHint: !nodeVersionOk(tools.node.versionNumbers) ? formatInstallHint('node', { platform }) : undefined,
        },
        {
          id: 'git',
          label: 'Git',
          installed: Boolean(tools.git.path) && Boolean(tools.git.versionNumbers && versionAtLeast(tools.git.versionNumbers, REQUIRED_GIT)),
          version: tools.git.version,
          required: `>= ${REQUIRED_GIT.slice(0, 2).join('.')}`,
          installHint: !tools.git.path ? formatInstallHint('git', { platform }) : undefined,
        },
        {
          id: 'rg',
          label: 'ripgrep (rg)',
          installed: Boolean(tools.rg.path),
          version: tools.rg.version,
          installHint: !tools.rg.path ? formatInstallHint('rg', { platform }) : undefined,
        },
      ]

      if (platform === 'linux') {
        dependencies.push({
          id: 'bwrap',
          label: 'bubblewrap (bwrap)',
          installed:
            Boolean(tools.bwrap.path) &&
            Boolean(tools.bwrap.versionNumbers && versionAtLeast(tools.bwrap.versionNumbers, REQUIRED_BWRAP)),
          version: tools.bwrap.version,
          required: `>= ${REQUIRED_BWRAP.slice(0, 2).join('.')}`,
          installHint: !tools.bwrap.path ? formatInstallHint('bwrap', { platform }) : undefined,
        })
      }

      dependencies.push({
        id: 'gh',
        label: 'GitHub CLI (gh)',
        installed: Boolean(tools.gh),
        version: null,
        installHint: !tools.gh ? formatInstallHint('gh', { platform }) : undefined,
      })

      return {
        mode: 'real',
        version: installedVersion(layout) ?? layout.version,
        platform,
        arch,
        distroLabel: distro.label,
        packageManager,
        isRoot: isRootFn(),
        supportsSandbox,
        supportsNativeOAuth,
        platformNotices,
        dependencies,
        providers: buildProviderCatalog('real', platform, providerAvailabilityFn(platform)),
        clientPresets: Object.values(CLIENT_PRESETS).map((preset) => ({
          id: preset.id,
          label: preset.label,
          redirectUri: preset.redirectUri,
          note: preset.note,
        })),
        operations: {
          plan: true,
          start: supportsNativeOAuth,
          stop: true,
          cancel: true,
          revealSecret: true,
          diagnosticsRefresh: true,
        },
      }
    },

    async getStatus(currentOperationId: string | null): Promise<StatusDto> {
      const snap = controller.getState()
      const hasLiveSession = controller.running || snap.active || (latestSessionSnapshot !== null && latestSessionSnapshot.active)

      const githubStored = statOrNull(layout.githubTokenFile) !== null
      const githubEnv = Boolean(process.env.GITHUB_TOKEN?.trim())
      const githubAuth: StatusDto['githubAuth'] = githubStored
        ? { configured: true, source: 'stored' }
        : githubEnv
          ? { configured: true, source: 'environment' }
          : { configured: false, source: 'none' }

      if (hasLiveSession && snap.operationId > 0) {
        const { localService, tunnel } = mapQuickStageToStatus(snap.stage)
        const handshake = mapQuickTelemetryToHandshake(snap.telemetry)
        return {
          mode: 'real',
          version: installedVersion(layout) ?? layout.version,
          profile: 'quick-connect',
          securityMode: snap.fullAccess ? 'full-access' : 'sandboxed',
          localService,
          tunnel,
          handshake: handshake.state,
          endpoint: {
            url: snap.origin,
            provider: snap.provider ?? snap.requestedProvider,
            temporary: !snap.stable,
            reachable: snap.preflight ? snap.preflight.ok : null,
          },
          repoPolicy: {
            configured: snap.repos.length > 0,
            wildcard: snap.repos.length === 1 && snap.repos[0] === '*',
            repos: [...snap.repos],
          },
          githubAuth,
          milestones: {
            oauthAuthorizedAt: snap.telemetry.oauthAuthorized.timestamp,
            mcpInitializedAt: snap.telemetry.mcpInitialized.timestamp,
            toolsListedAt: snap.telemetry.toolsListed.timestamp,
            lastSeenAt: snap.telemetry.lastSeenAt,
            isHistorical: handshake.isHistorical,
            sessionStartedAt: snap.telemetry.sessionStartedAt,
            oauthAuthorizedFresh: snap.telemetry.oauthAuthorized.fresh,
            mcpInitializedFresh: snap.telemetry.mcpInitialized.fresh,
            toolsListedFresh: snap.telemetry.toolsListed.fresh,
          },
          currentOperationId,
          error: snap.error ? redactSensitiveText(snap.error.message) : null,
          checkedAt: new Date(nowFn()).toISOString(),
        }
      }

      const env = loadServerEnv(layout)
      const health = await fetchHealthFn(env.port, 1_500)
      const isDarwin = platform === 'darwin'
      const isLinux = platform === 'linux'

      let localService: LocalServiceState = 'unknown'
      if (health.status === 200 && health.health?.service === 'remote-coding-mcp') {
        localService = 'running'
      } else if (isDarwin) {
        const ld = await getLaunchdStatus(LAUNCHD_LABEL)
        localService = ld.running ? 'running' : ld.installed ? 'stopped' : 'stopped'
      } else if (isLinux) {
        const show = await systemctlShow(layout.unitName)
        if (show.ok) {
          if (isServiceRunning(show.fields)) localService = 'running'
          else if (show.fields.ActiveState === 'activating') localService = 'starting'
          else if (show.fields.ActiveState === 'deactivating') localService = 'stopping'
          else if (show.fields.ActiveState === 'failed') localService = 'error'
          else localService = 'stopped'
        } else {
          localService = 'stopped'
        }
      } else {
        localService = 'stopped'
      }

      const fullAccess =
        health.status === 200 && health.health
          ? health.health.execBackend === 'local'
          : env.envFileExists
            ? isFullAccess(env)
            : false
      const securityMode: StatusDto['securityMode'] = !env.envFileExists && health.status !== 200
        ? 'unknown'
        : fullAccess
          ? 'full-access'
          : 'sandboxed'

      const publicUrl = env.publicBaseUrl || null
      let tunnel: TunnelState = 'not-configured'
      let endpointProvider: ProviderId | 'unknown' | null = null
      let temporary: boolean | null = null
      if (publicUrl) {
        try {
          const host = new URL(publicUrl).hostname.toLowerCase()
          if (isLoopbackHostname(host)) {
            tunnel = 'not-configured'
            endpointProvider = 'custom'
            temporary = false
          } else if (host.endsWith('.trycloudflare.com')) {
            tunnel = localService === 'running' ? 'unknown' : 'stopped'
            endpointProvider = 'cloudflare-quick'
            temporary = true
          } else if (host.endsWith('.ts.net')) {
            tunnel = localService === 'running' ? 'unknown' : 'stopped'
            endpointProvider = 'tailscale'
            temporary = false
          } else {
            tunnel = localService === 'running' ? 'unknown' : 'stopped'
            endpointProvider = 'custom'
            temporary = false
          }
        } catch {
          tunnel = 'error'
          endpointProvider = 'unknown'
        }
      }

      const repos = repoList(env.allowedRepos)
      const telemetry = await readTelemetryFn(env.dataDir)
      const g = telemetry.global
      const classified = classifyHandshakeState(g, localService, nowFn())

      return {
        mode: 'real',
        version: health.health?.version ?? installedVersion(layout) ?? layout.version,
        profile: health.health?.profile ?? (env.profile || 'unconfigured'),
        securityMode,
        localService,
        tunnel,
        handshake: classified.state,
        endpoint: {
          url: publicUrl,
          provider: endpointProvider,
          temporary,
          reachable: null,
        },
        repoPolicy: {
          configured: repos.length > 0,
          wildcard: repos.length === 1 && repos[0] === '*',
          repos,
        },
        githubAuth,
        milestones: {
          oauthAuthorizedAt: g.oauth_authorized_at,
          mcpInitializedAt: g.mcp_initialized_at,
          toolsListedAt: g.tools_listed_at,
          lastSeenAt: g.last_seen_at,
          isHistorical: classified.isHistorical,
        },
        currentOperationId,
        error: null,
        checkedAt: new Date(nowFn()).toISOString(),
      }
    },

    async getWorkspaces(): Promise<WorkspacesDto> {
      const workspaces = await listWorkspaceSummaries(layout)
      return {
        mode: 'real',
        workspaces,
      }
    },

    async getRuntimes(): Promise<RuntimesDto> {
      const env = loadServerEnv(layout)
      const defaultRuntime = ((env.values.RUNTIME_PROVIDER || 'native').trim().toLowerCase() || 'native') as RuntimeProviderId
      const enabledRuntimes = resolveEnabledRuntimeProviders(env.values)
      const fullAccess = isFullAccess(env)
      const execBackend = (env.execBackend || 'sandbox') as 'local' | 'podman' | 'sandbox'
      const deploymentProfile = (env.profile || 'isolated') as 'development' | 'preview' | 'isolated'

      const runtimes: RuntimeItemDto[] = ALL_RUNTIMES.map((id) => {
        const mode: RuntimeToolMode = id === 'native' ? 'compatible' : 'native'
        const installPath = resolveProviderInstallPath(id, env.values)
        const matrix = evaluateRuntimeMatrix({
          runtimeProvider: id,
          runtimeToolMode: mode,
          runtimeInstallPath: installPath,
          deploymentProfile,
          execBackend,
          allowUnsandboxedExec: fullAccess,
        })
        const installed = id === 'native' ? true : Boolean(installPath && inspectRuntimeInstallPath(id, installPath))
        return {
          id,
          label: RUNTIME_LABELS[id],
          isDefault: id === defaultRuntime,
          enabled: enabledRuntimes.includes(id),
          installed,
          version: null,
          effectiveIsolation: matrix.effectiveIsolation,
          allowed: matrix.allowed,
          ...(matrix.reason ? { reason: redactSensitiveText(matrix.reason) } : {}),
        }
      })

      return {
        mode: 'real',
        defaultRuntime,
        enabledRuntimes,
        runtimes,
      }
    },

    async getClients(): Promise<ClientsDto> {
      const env = loadServerEnv(layout)
      let registered: RegisteredClientInfo[] = []
      let notice: string | undefined
      try {
        registered = await listClientsFn(layout)
      } catch {
        notice = 'No OAuth client registry found or registry is not readable by the current user.'
      }
      const telemetry = await readTelemetryFn(env.dataDir)
      const health = await fetchHealthFn(env.port, 1_000)
      const localService: LocalServiceState =
        health.status === 200 && health.health?.service === 'remote-coding-mcp' ? 'running' : 'stopped'

      const clients: ClientItemDto[] = []
      const snap = controller.getState()
      if ((activeHandle || snap.active) && snap.clientId) {
        const hs = mapQuickTelemetryToHandshake(snap.telemetry)
        clients.push({
          clientId: snap.clientId,
          clientName: snap.clientLabel ?? 'Quick Connect',
          redirectUri: snap.redirectUri ?? '',
          createdAt: snap.sessionStartedAt ?? snap.updatedAt,
          hasRevealableSecret: Boolean(activeHandle),
          handshake: hs.state,
          lastSeenAt: snap.telemetry.lastSeenAt,
        })
      }
      for (const client of registered) {
        if (clients.some((c) => c.clientId === client.clientId)) continue
        let hasRevealableSecret = false
        try {
          const secretFile = await findClientSecretFn(layout, client.clientId)
          hasRevealableSecret = Boolean(secretFile && readClientSecretFn(secretFile, client.clientId))
        } catch {
          hasRevealableSecret = false
        }
        const rec = telemetry.clients[client.clientId]
        const classified = classifyHandshakeState(rec, localService, nowFn())
        clients.push({
          clientId: client.clientId,
          clientName: client.clientName,
          redirectUri: client.redirectUri,
          createdAt: new Date(client.createdAt).toISOString(),
          hasRevealableSecret,
          handshake: classified.state,
          lastSeenAt: rec?.last_seen_at ?? null,
        })
      }

      return {
        mode: 'real',
        clients,
        ...(notice && clients.length === 0 ? { notice } : {}),
      }
    },

    async getDiagnostics(diagOptions: { refresh?: boolean } = {}): Promise<DiagnosticsDto> {
      if (cachedDiagnostics && !diagOptions.refresh) {
        return cachedDiagnostics
      }
      const report = await runDoctorFn(layout)
      cachedDiagnostics = {
        mode: 'real',
        ok: report.ok,
        checkedAt: new Date(nowFn()).toISOString(),
        checks: report.checks.map((check) => ({
          id: check.id,
          label: check.title,
          status: check.status,
          detail: redactSensitiveText(check.detail),
          ...(check.hint ? { hint: redactSensitiveText(check.hint) } : {}),
        })),
      }
      return cachedDiagnostics
    },

    async getLogs(lines = 50): Promise<LogsDto> {
      const clamped = Math.max(1, Math.min(200, Math.floor(lines)))
      const env = loadServerEnv(layout)
      let rawText = ''
      let source = 'systemd'
      let notice: string | undefined

      if (platform === 'darwin') {
        source = 'launchd'
        rawText = readLaunchdLogs(env.dataDir, clamped) ?? ''
        if (!rawText) notice = 'No launchd logs found yet.'
      } else {
        const tail = await journalTailFn(layout.unitName, clamped)
        rawText = tail.text
        if (tail.error) notice = redactSensitiveText(tail.error)
      }

      const rawLines = rawText
        .split('\n')
        .map((line) => line.trimEnd())
        .filter(Boolean)
      const entries: LogEntryDto[] = rawLines.slice(-clamped).map((line) => ({
        message: redactSensitiveText(line),
      }))

      return {
        mode: 'real',
        source,
        entries,
        truncated: rawLines.length > clamped,
        ...(notice ? { notice } : {}),
      }
    },

    async planConnection(req: ConnectionPlanRequest): Promise<ConnectionPlanResponse> {
      const env = loadServerEnv(layout)
      const activeOrigin = controller.running ? controller.getState().origin : null
      return evaluateConnectionPlan(req, {
        mode: 'real',
        platform,
        existingOrigin: activeOrigin || env.publicBaseUrl || null,
        defaultPort: env.port,
        providerAvailabilityList: providerAvailabilityFn(platform),
      })
    },

    async startConnection(req: ConnectionStartRequest, tracker: OperationTracker): Promise<AdapterActionResult> {
      const env = loadServerEnv(layout)
      const activeOrigin = controller.running ? controller.getState().origin : null
      const plan = evaluateConnectionPlan(req, {
        mode: 'real',
        platform,
        existingOrigin: activeOrigin || env.publicBaseUrl || null,
        defaultPort: env.port,
        providerAvailabilityList: providerAvailabilityFn(platform),
      })
      if (!plan.valid) {
        return { status: 400, body: { error: plan.errors[0] ?? 'Invalid connection plan.', errors: plan.errors, plan } }
      }
      if (!req.consentPublicAccess) {
        return {
          status: 400,
          body: { error: 'Explicit consent for public endpoint access is required (consentPublicAccess: true).', code: 'consent_required' },
        }
      }
      if (plan.requiredConsents.consentUnsandboxed && !req.consentUnsandboxed) {
        return {
          status: 400,
          body: { error: 'Explicit consent for unsandboxed full-access execution is required (consentUnsandboxed: true).', code: 'consent_required' },
        }
      }
      if (plan.requiredConsents.consentExperimentalWindows && !req.consentExperimentalWindows) {
        return {
          status: 400,
          body: { error: 'Explicit consent for experimental native Windows Quick Connect is required (consentExperimentalWindows: true).', code: 'consent_required' },
        }
      }
      if (plan.rebind.requiresExplicitRebind && !req.confirmRebind) {
        return {
          status: 400,
          body: { error: 'Origin changed; explicit rebind confirmation is required (confirmRebind: true).', code: 'rebind_confirmation_required' },
        }
      }
      if (tracker.isRunning() || controller.running) {
        return {
          status: 409,
          body: { error: 'A Quick Connect session or operation is already active. Stop or cancel it first.' },
        }
      }

      const resolvedGithub = req.githubToken?.trim()
        ? { token: req.githubToken.trim(), source: 'environment' as const }
        : await resolveGithubTokenFn(layout)
      if (!resolvedGithub.token) {
        return {
          status: 400,
          body: {
            error: 'GitHub credential required. Run "gh auth login" or configure a GitHub token before starting.',
            code: 'github_token_required',
          },
        }
      }

      const quickConfig: QuickSessionConfig = {
        provider: plan.provider.id,
        clientPreset: plan.clientPreset.id,
        repos: plan.normalizedRepos,
        githubToken: resolvedGithub.token,
        redirectUri: plan.clientPreset.redirectUri,
        fullAccess: plan.securityMode === 'full-access',
        experimentalWindows: platform === 'win32' && Boolean(req.consentExperimentalWindows),
        customOrigin: plan.provider.id === 'custom' ? (plan.rebind.targetOrigin ?? req.customUrl) : undefined,
        origin: plan.rebind.targetOrigin ?? undefined,
        port: req.localPort,
        credentialsFile: req.credentialsFile,
        sshKey: req.sshKey,
        ngrokToken: req.ngrokToken,
        rebind: Boolean(req.confirmRebind) && !plan.provider.temporary,
        baseDir: options.quickBaseDir ?? quickBaseDirectory(platform),
        platform,
        sessionHooks: options.sessionHooks,
      }

      try {
        validateQuickSessionConfig(quickConfig)
      } catch (err) {
        return {
          status: 400,
          body: {
            error: redactSensitiveText(err instanceof Error ? err.message : String(err)),
            code: 'invalid_config',
          },
        }
      }

      const opHandle = tracker.start('connection.start', 'starting-gate', {
        cancellable: true,
        message: `Starting ${plan.provider.name} Quick Connect session...`,
      })
      activeStartOperationId = opHandle.operation.id

      opHandle.signal.addEventListener(
        'abort',
        () => {
          void controller.abort()
        },
        { once: true },
      )

      quickConfig.onStateChange = (snapshot) => {
        latestSessionSnapshot = snapshot
      }
      quickConfig.onEvent = (event: QuickSessionEvent) => {
        const safeMessage = redactSensitiveText(event.message)
        emitUiEvent('quick', {
          mode: 'real',
          type: event.type,
          stage: event.stage,
          timestamp: event.timestamp,
          level: event.level,
          message: safeMessage,
          provider: event.provider ?? null,
        })

        if (event.type === 'ready') {
          if (tracker.get(opHandle.operation.id)?.status === 'running') {
            tracker.complete(opHandle.operation.id, opHandle.generation, 'ready', safeMessage)
          }
          return
        }
        if (event.type === 'error') {
          if (tracker.get(opHandle.operation.id)?.status === 'running') {
            tracker.fail(opHandle.operation.id, opHandle.generation, safeMessage)
          }
          return
        }
        if (event.type === 'starting-gate' || event.type === 'starting-tunnel' || event.type === 'preflight') {
          tracker.recordEvent(opHandle.operation.id, opHandle.generation, event.type, safeMessage, event.level)
          return
        }
        if (event.type === 'telemetry' && event.telemetry) {
          emitUiEvent('telemetry', {
            mode: 'real',
            timestamp: event.timestamp,
            telemetry: event.telemetry,
          })
        }
      }

      void controller.start(quickConfig).then(
        (handle) => {
          activeHandle = handle
          latestSessionSnapshot = handle.state
          void handle.done.then(() => {
            if (activeHandle === handle) activeHandle = null
            latestSessionSnapshot = controller.getState()
          })
        },
        (err) => {
          latestSessionSnapshot = controller.getState()
          const msg = redactSensitiveText(err instanceof Error ? err.message : String(err))
          if (!opHandle.signal.aborted && tracker.get(opHandle.operation.id)?.status === 'running') {
            tracker.fail(opHandle.operation.id, opHandle.generation, msg)
          }
        },
      )

      return {
        status: 202,
        body: {
          mode: 'real',
          operation: opHandle.operation,
        },
      }
    },

    async cancelOperation(operationId: string, tracker: OperationTracker): Promise<OperationState | null> {
      const cancelled = tracker.cancel(operationId)
      if (!cancelled) return null
      if (activeStartOperationId === operationId || controller.running) {
        await controller.abort()
        activeHandle = null
        latestSessionSnapshot = controller.getState()
      }
      return cancelled
    },

    async stopConnection(confirm: boolean, tracker: OperationTracker): Promise<AdapterActionResult> {
      if (!confirm) {
        return {
          status: 400,
          body: { error: 'Explicit confirmation is required to stop the connection (confirm: true).', code: 'confirmation_required' },
        }
      }
      if (tracker.isRunning() && activeStartOperationId) {
        tracker.cancel(activeStartOperationId, 'Stopped by operator')
      }
      if (tracker.isRunning()) {
        return { status: 409, body: { error: 'Another operation is already running.' } }
      }

      const stopOp = tracker.start('connection.stop', 'stopping', {
        cancellable: false,
        message: 'Stopping Quick Connect session...',
      })

      if (activeHandle || controller.running) {
        await (activeHandle ? activeHandle.stop() : controller.stop())
        activeHandle = null
        latestSessionSnapshot = controller.getState()
        tracker.complete(stopOp.operation.id, stopOp.generation, 'stopped', 'Quick Connect session stopped.')
      } else {
        tracker.complete(stopOp.operation.id, stopOp.generation, 'stopped', 'No active Quick Connect session was running.')
      }

      return {
        status: 200,
        body: {
          mode: 'real',
          operation: tracker.get(stopOp.operation.id),
        },
      }
    },

    async revealClientSecret(clientId: string): Promise<AdapterActionResult<RevealSecretResponse | { error: string }>> {
      if (!CLIENT_ID.test(clientId)) {
        return { status: 400, body: { error: 'Invalid OAuth client ID format.' } }
      }
      if (activeHandle && activeHandle.state.clientId === clientId) {
        try {
          const clientSecret = await activeHandle.revealSecret()
          return {
            status: 200,
            body: {
              mode: 'real',
              clientId,
              clientSecret,
              demo: false,
            },
          }
        } catch {
          return {
            status: 404,
            body: { error: 'Active Quick Connect client secret file could not be read securely.' },
          }
        }
      }
      let secretFile: string | null = null
      try {
        secretFile = await findClientSecretFn(layout, clientId)
      } catch {
        secretFile = null
      }
      if (!secretFile) {
        return {
          status: 404,
          body: { error: 'Client secret is not readable on this host (only the SHA-256 hash is stored in the registry).' },
        }
      }
      const clientSecret = readClientSecretFn(secretFile, clientId)
      if (!clientSecret) {
        return {
          status: 404,
          body: { error: 'Client secret file could not be read securely (must be owned by you with mode 0600).' },
        }
      }
      return {
        status: 200,
        body: {
          mode: 'real',
          clientId,
          clientSecret,
          demo: false,
        },
      }
    },
  }
}
