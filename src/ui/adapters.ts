import { validManualRedirect } from '../auth/client-registry.js'
import {
  isHandshakeComplete,
  readConnectionTelemetryFile,
  type ClientConnectionTelemetry,
  type ConnectionTelemetrySnapshot,
} from '../auth/connection-telemetry.js'
import { evaluateRuntimeMatrix, type RuntimeProviderId, type RuntimeToolMode } from '../runtime/provider.js'
import { CLIENT_PRESETS, listRegisteredClients, type RegisteredClientInfo } from '../cli/client.js'
import { detectDistro, detectPackageManager, formatInstallHint } from '../cli/deps.js'
import { installedVersion, type Layout } from '../cli/layout.js'
import { nodeVersionOk } from '../cli/probe.js'
import { resolveEnabledRuntimeProviders, resolveProviderInstallPath } from '../cli/runtime.js'
import { fetchHealth, isFullAccess, isLoopbackHostname, loadServerEnv, validateAllowedRepos, validatePublicUrl, type HealthProbe } from '../cli/serverenv.js'
import { inspectRuntimeInstallPath } from '../cli/setup-steps.js'
import { isRoot, statOrNull, which } from '../cli/util.js'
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
  LogsDto,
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
  revealClientSecret(clientId: string): Promise<AdapterActionResult<RevealSecretResponse | { error: string }>>
}

const LIVE_MANAGEMENT_PENDING =
  'The WebUI does not manage live tunnels. See rcm quick --help, or use rcm ui --fixture to preview the flow.'

function providerAvailabilityFor(
  _id: ProviderId,
  mode: UiMode,
  platform: NodeJS.Platform,
): { availability: ProviderAvailability; unavailableReason?: string } {
  if (mode === 'real' && platform === 'win32') {
    return {
      availability: 'unavailable',
      unavailableReason: 'Live Windows management is not available in this WebUI. Use the experimental native CLI or WSL2.',
    }
  }
  if (mode === 'fixture') {
    return { availability: 'demo_only' }
  }
  return {
    availability: 'unavailable',
    unavailableReason: LIVE_MANAGEMENT_PENDING,
  }
}

export function buildProviderCatalog(mode: UiMode, platform: NodeJS.Platform = process.platform): ProviderCatalogEntry[] {
  const entries: Array<Omit<ProviderCatalogEntry, 'availability' | 'unavailableReason'>> = [
    {
      id: 'auto',
      name: 'Automatic',
      group: 'temporary',
      groupLabel: 'Try without an account',
      temporary: true,
      recommended: true,
      summary: 'Tries Cloudflare Quick, then Tunnl.gg, then localhost.run during initial allocation with no account required.',
      prerequisites: ['Outbound HTTPS or SSH access from this machine'],
      tradeoffs: [
        'Temporary HTTPS URL changes on restart and requires rebinding your AI client.',
        'Best for a quick first trial; choose a stable provider for recurring daily tasks.',
      ],
      supportedPlatforms: ['linux', 'darwin', 'android'],
      cliFallback: 'rcm quick --help',
    },
    {
      id: 'cloudflare-quick',
      name: 'Cloudflare Quick',
      group: 'temporary',
      groupLabel: 'Try without an account',
      temporary: true,
      summary: 'Creates a temporary *.trycloudflare.com HTTPS tunnel without a Cloudflare account.',
      prerequisites: ['cloudflared binary installed'],
      tradeoffs: ['URL rotates on every tunnel restart; requires explicit rebind in Gemini.'],
      supportedPlatforms: ['linux', 'darwin', 'android'],
      cliFallback: 'rcm quick --help',
    },
    {
      id: 'tunnl-temp',
      name: 'Tunnl.gg temporary',
      group: 'temporary',
      groupLabel: 'Try without an account',
      temporary: true,
      summary: 'Reverse-SSH temporary HTTPS endpoint via tunnl.gg without account setup.',
      prerequisites: ['OpenSSH client (ssh) installed'],
      tradeoffs: ['Ephemeral hostname changes when reconnected; requires explicit rebind.'],
      supportedPlatforms: ['linux', 'darwin', 'android'],
      cliFallback: 'rcm quick --help',
    },
    {
      id: 'localhost-run',
      name: 'localhost.run temporary',
      group: 'temporary',
      groupLabel: 'Try without an account',
      temporary: true,
      summary: 'Reverse-SSH temporary HTTPS tunnel via localhost.run without creating an account.',
      prerequisites: ['OpenSSH client (ssh) installed'],
      tradeoffs: ['Ephemeral hostname rotates across restarts; requires explicit rebind.'],
      supportedPlatforms: ['linux', 'darwin', 'android'],
      cliFallback: 'rcm quick --help',
    },
    {
      id: 'tunnl-stable',
      name: 'Tunnl.gg Stable',
      group: 'stable',
      groupLabel: 'Keep the same address',
      temporary: false,
      summary: 'Fixed HTTPS address over SSH with strict host-key verification and linked dedicated key.',
      prerequisites: ['Tunnl.gg account', 'Dedicated SSH key linked to your Tunnl.gg account', 'OpenSSH client'],
      tradeoffs: ['Preserves OAuth client credentials and tokens across restarts when origin stays unchanged.'],
      supportedPlatforms: ['linux', 'darwin', 'android'],
      cliFallback: 'rcm quick --help',
    },
    {
      id: 'ngrok',
      name: 'ngrok',
      group: 'stable',
      groupLabel: 'Keep the same address',
      temporary: false,
      summary: 'Account-provided static dev hostname via ngrok agent (traffic inspection disabled).',
      prerequisites: ['ngrok account with static dev domain', 'ngrok agent auth token', 'ngrok CLI installed'],
      tradeoffs: ['Stable URL avoids repeat Gemini rebinding; subject to ngrok plan bandwidth/connection limits.'],
      supportedPlatforms: ['linux', 'darwin'],
      cliFallback: 'rcm quick --help',
    },
    {
      id: 'tailscale-funnel',
      name: 'Tailscale Funnel',
      group: 'stable',
      groupLabel: 'Keep the same address',
      temporary: false,
      summary: 'Publishes your tailnet *.ts.net HTTPS hostname using Tailscale Funnel without overwriting existing Serve rules.',
      prerequisites: ['Tailscale installed and signed in', 'Tailscale Funnel enabled on your tailnet'],
      tradeoffs: ['Stable ts.net origin; refuses to overwrite an existing Tailscale Serve configuration.'],
      supportedPlatforms: ['linux', 'darwin'],
      cliFallback: 'rcm quick --help',
    },
    {
      id: 'cloudflare-named',
      name: 'Cloudflare Named',
      group: 'stable',
      groupLabel: 'Keep the same address',
      temporary: false,
      summary: 'Uses an existing Cloudflare Named Tunnel credential and custom HTTPS domain.',
      prerequisites: ['Owned domain on Cloudflare DNS', 'Existing Cloudflare Tunnel credential', 'cloudflared installed'],
      tradeoffs: ['Full domain ownership and stable OAuth origin; automatic tunnel provisioning is a separate future feature.'],
      supportedPlatforms: ['linux', 'darwin', 'android'],
      cliFallback: 'rcm quick --help',
    },
    {
      id: 'custom',
      name: 'Custom endpoint',
      group: 'advanced',
      groupLabel: 'Advanced',
      temporary: false,
      summary: 'Bring your own TLS reverse proxy (Caddy, Nginx, Traefik) forwarding to the local RCM port.',
      prerequisites: ['Existing HTTPS reverse proxy with valid TLS certificate', 'Configured local RCM port'],
      tradeoffs: ['Complete control over TLS and DNS; operator manages proxy configuration and renewals.'],
      supportedPlatforms: ['linux', 'darwin', 'android'],
      cliFallback: 'rcm quick --help',
    },
  ]

  return entries.map((entry) => {
    const avail = providerAvailabilityFor(entry.id, mode, platform)
    return {
      ...entry,
      availability: avail.availability,
      ...(avail.unavailableReason ? { unavailableReason: avail.unavailableReason } : {}),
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
  },
): ConnectionPlanResponse {
  const catalog = buildProviderCatalog(context.mode, context.platform)
  const provider = catalog.find((p) => p.id === req.provider) ?? catalog[0]!
  const errors: string[] = []
  const warnings: ConnectionPlanWarning[] = []
  const consentReasons: string[] = []

  if (!catalog.some((p) => p.id === req.provider)) {
    errors.push(`Unknown connection provider "${String(req.provider)}".`)
  }

  // Platform gating
  if (context.mode === 'real' && context.platform === 'win32') {
    warnings.push({
      code: 'windows-native-oauth-blocked',
      severity: 'block',
      title: 'Windows live management is not available',
      detail: 'Use the experimental native CLI or WSL2 for actual Windows connections.',
    })
    errors.push('Live Windows management is not available in the WebUI.')
  } else if (context.mode === 'real' && !provider.supportedPlatforms.includes(context.platform as SupportedPlatform)) {
    warnings.push({
      code: 'provider-unsupported-platform',
      severity: 'block',
      title: `${provider.name} is not verified on ${context.platform}`,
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
    errors.push('Enter a comma-separated list of owner/repo names, or a single wildcard.')
  }
  if (wildcardRepos) {
    warnings.push({
      code: 'wildcard-repo-policy',
      severity: 'warn',
      title: 'Wildcard repository policy ("*") selected',
      detail: 'All repositories accessible to the configured GitHub token will be permitted. Prefer exact owner/repo names when possible.',
    })
  }

  // Security mode & consent
  const platformSupportsSandbox = context.mode === 'fixture' || context.platform === 'linux'
  if (req.securityMode === 'sandboxed' && !platformSupportsSandbox) errors.push('Sandboxed execution is not supported on this platform.')
  const securityMode: 'sandboxed' | 'full-access' =
    req.securityMode === 'full-access' || !platformSupportsSandbox ? 'full-access' : 'sandboxed'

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
  consentReasons.push('public-endpoint-exposure')

  // Client preset & redirect URI
  const presetKey = (req.clientPreset ?? 'gemini').trim().toLowerCase()
  const preset = CLIENT_PRESETS[presetKey as keyof typeof CLIENT_PRESETS] ?? CLIENT_PRESETS.gemini
  if (req.clientPreset && !Object.hasOwn(CLIENT_PRESETS, presetKey)) {
    errors.push(`Unknown client preset "${req.clientPreset}". Supported: ${Object.keys(CLIENT_PRESETS).join(', ')}.`)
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
      errors.push('Enter a canonical HTTPS origin (HTTP is allowed for loopback only).')
    }
  } else if (req.proposedOrigin) {
    try {
      targetOrigin = validatePublicUrl(req.proposedOrigin)
    } catch (err) {
      errors.push('Enter a canonical HTTPS origin (HTTP is allowed for loopback only).')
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

  if (provider.availability === 'unavailable') {
    warnings.push({
      code: 'provider-unavailable-in-build',
      severity: 'info',
      title: `${provider.name} is not active in this build`,
      detail: provider.unavailableReason ?? LIVE_MANAGEMENT_PENDING,
    })
  }

  // Browser plans do not generate write-ready shell commands or imply that
  // an arbitrary layout / provider / OAuth binding can be recreated verbatim.
  const cliCommands = ['rcm quick --help', 'rcm setup --help', 'rcm connect --help', 'rcm doctor']

  return {
    valid: errors.length === 0,
    mode: context.mode,
    provider,
    normalizedRepos,
    wildcardRepos,
    securityMode,
    requiresConsent: consentReasons.length > 0,
    consentReasons,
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
  fetchHealthFn?: (port: number, timeoutMs?: number) => Promise<HealthProbe>
  listClientsFn?: (layout: Layout) => Promise<RegisteredClientInfo[]>
  readTelemetryFn?: (dataDir: string) => Promise<ConnectionTelemetrySnapshot>
  nowFn?: () => number
}

export function createRealUiAdapter(layout: Layout, options: RealAdapterOptions = {}): UiBackendAdapter {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const isRootFn = options.isRootFn ?? isRoot
  const fetchHealthFn = options.fetchHealthFn ?? fetchHealth
  const listClientsFn = options.listClientsFn ?? listRegisteredClients
  const readTelemetryFn = options.readTelemetryFn ?? readConnectionTelemetryFile
  const nowFn = options.nowFn ?? (() => Date.now())

  return {
    mode: 'real',

    async getCapabilities(): Promise<CapabilitiesDto> {
      const distro = detectDistro({ platform })
      const packageManager = detectPackageManager({ platform })
      const nodeVersion = process.versions.node.split('.').map(Number)
      const supportsSandbox = platform === 'linux' && Boolean(which('bwrap'))
      const supportsNativeOAuth = platform !== 'win32'
      const platformNotices = [LIVE_MANAGEMENT_PENDING]
      if (platform === 'darwin' || platform === 'android') {
        platformNotices.push('No kernel sandbox on this platform; jobs share the current OS account and network.')
      }
      const dependencies: DependencyStatusDto[] = [
        { id: 'node', label: 'Node.js', installed: nodeVersionOk(nodeVersion), version: process.versions.node, required: '>= 20.19.0' },
        ...(['git', 'rg', 'gh', ...(platform === 'linux' ? ['bwrap'] as const : [])] as const).map(id => {
          const installed = Boolean(which(id))
          return { id, label: id, installed, version: null, ...(!installed ? { installHint: formatInstallHint(id, { platform }) } : {}) }
        }),
      ]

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
        providers: buildProviderCatalog('real', platform),
        clientPresets: Object.values(CLIENT_PRESETS).map((preset) => ({
          id: preset.id,
          label: preset.label,
          redirectUri: preset.redirectUri,
          note: preset.note,
        })),
        operations: {
          plan: true,
          start: false,
          stop: false,
          cancel: false,
          revealSecret: false,
          diagnosticsRefresh: false,
        },
      }
    },

    async getStatus(currentOperationId: string | null): Promise<StatusDto> {
      const env = loadServerEnv(layout)
      const health = await fetchHealthFn(env.port, 1_500)
      const localService: LocalServiceState = health.status === 200 && health.health?.service === 'remote-coding-mcp' ? 'running' : 'unknown'
      const securityMode: StatusDto['securityMode'] = localService === 'running'
        ? health.health?.execBackend === 'local' ? 'full-access' : health.health?.raw.isolation === 'sandbox' ? 'sandboxed' : 'unknown'
        : isFullAccess(env) ? 'full-access' : env.execBackend === 'sandbox' ? 'sandboxed' : 'unknown'
      const publicUrl = normalizeOriginOrNull(env.publicBaseUrl)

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
            endpointProvider = 'tailscale-funnel'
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

      let repos: string[] = []
      try { repos = validateAllowedRepos(env.allowedRepos) } catch { /* unconfigured or invalid */ }
      const githubStored = statOrNull(layout.githubTokenFile) !== null
      const githubEnv = Boolean(process.env.GITHUB_TOKEN?.trim())
      const githubAuth: StatusDto['githubAuth'] = githubStored
        ? { configured: true, source: 'stored' }
        : githubEnv
          ? { configured: true, source: 'environment' }
          : { configured: false, source: 'none' }

      const telemetry = await readTelemetryFn(env.dataDir)
      const g = telemetry.global
      const classified = classifyHandshakeState(g, localService, nowFn())

      return {
        mode: 'real',
        version: layout.version,
        profile: ['development', 'isolated', 'preview'].includes(env.profile) ? env.profile : 'unconfigured',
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
      for (const client of registered) {
        const rec = telemetry.clients[client.clientId]
        const classified = classifyHandshakeState(rec, localService, nowFn())
        clients.push({
          clientId: client.clientId,
          clientName: client.clientName,
          redirectUri: client.redirectUri,
          createdAt: new Date(client.createdAt).toISOString(),
          hasRevealableSecret: false,
          handshake: classified.state,
          lastSeenAt: rec?.last_seen_at ?? null,
        })
      }

      return {
        mode: 'real',
        clients,
        ...(notice ? { notice } : {}),
      }
    },

    async getDiagnostics(): Promise<DiagnosticsDto> {
      return { mode: 'real', ok: false, checkedAt: new Date(nowFn()).toISOString(), checks: [], notice: 'Active diagnostics are not run by the WebUI. Run rcm doctor in a terminal.' }
    },

    async getLogs(): Promise<LogsDto> {
      return { mode: 'real', source: 'unavailable', entries: [], truncated: false, notice: 'Host logs are not sent to the browser. Inspect logs in your terminal.' }
    },

    async planConnection(req: ConnectionPlanRequest): Promise<ConnectionPlanResponse> {
      const env = loadServerEnv(layout)
      return evaluateConnectionPlan(req, {
        mode: 'real',
        platform,
        existingOrigin: env.publicBaseUrl || null,
        defaultPort: env.port,
      })
    },

    async startConnection(req: ConnectionStartRequest): Promise<AdapterActionResult> {
      const env = loadServerEnv(layout)
      const plan = evaluateConnectionPlan(req, {
        mode: 'real',
        platform,
        existingOrigin: env.publicBaseUrl || null,
        defaultPort: env.port,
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
      if (plan.securityMode === 'full-access' && !req.consentUnsandboxed) {
        return {
          status: 400,
          body: { error: 'Explicit consent for unsandboxed full-access execution is required (consentUnsandboxed: true).', code: 'consent_required' },
        }
      }
      if (plan.rebind.requiresExplicitRebind && !req.confirmRebind) {
        return {
          status: 400,
          body: { error: 'Origin changed; explicit rebind confirmation is required (confirmRebind: true).', code: 'rebind_confirmation_required' },
        }
      }

      // Honest 501 in real mode — do not duplicate PR #23 or fake a green connection.
      return {
        status: 501,
        body: {
          error:
            plan.provider.availability === 'unavailable'
              ? (plan.provider.unavailableReason ?? LIVE_MANAGEMENT_PENDING)
              : 'Managed live connection start is not yet wired in this build. Use the CLI commands from the plan.',
          code: 'provider_unavailable',
          availability: plan.provider.availability,
          cliCommands: plan.cliCommands,
        },
      }
    },

    async stopConnection(confirm: boolean): Promise<AdapterActionResult> {
      if (!confirm) {
        return { status: 400, body: { error: 'Explicit confirmation is required to stop the connection (confirm: true).', code: 'confirmation_required' } }
      }
      return {
        status: 501,
        body: {
          error: 'Managed stop is not available in this build. Use "sudo rcm stop" (Linux) or "rcm stop" (macOS) in the CLI.',
          code: 'operation_unavailable',
        },
      }
    },

    async revealClientSecret(): Promise<AdapterActionResult<RevealSecretResponse | { error: string }>> {
      return { status: 501, body: { error: 'The WebUI does not reveal real OAuth client secrets. Use rcm connect in a private terminal.' } }
    },
  }
}
