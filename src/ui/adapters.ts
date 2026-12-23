import fs from 'node:fs/promises'
import path from 'node:path'
import { validManualRedirect, type ClientAccess } from '../auth/client-registry.js'
import {
  isHandshakeComplete,
  readConnectionTelemetryFile,
  type ClientConnectionTelemetry,
  type ConnectionTelemetrySnapshot,
} from '../auth/connection-telemetry.js'
import { evaluateRuntimeMatrix, type RuntimeProviderId, type RuntimeToolMode } from '../runtime/provider.js'
import { CLIENT_PRESETS, clientRegistryDir, listRegisteredClients, setRegisteredClientAccess, type RegisteredClientInfo } from '../cli/client.js'
import { detectDistro, detectPackageManager, formatInstallHint } from '../cli/deps.js'
import { installedVersion, isSystemPath, type Layout } from '../cli/layout.js'
import { nodeVersionOk } from '../cli/probe.js'
import { resolveEnabledRuntimeProviders, resolveProviderInstallPath } from '../cli/runtime.js'
import { fetchHealth, isFullAccess, isLoopbackHostname, loadServerEnv, probeGhCliAuth, validateAllowedRepos, validatePublicUrl, type HealthProbe } from '../cli/serverenv.js'
import { inspectRuntimeInstallPath } from '../cli/setup-steps.js'
import { isRoot, statOrNull, which } from '../cli/util.js'
import { listWorkspaceSummaries } from '../cli/workspace.js'
import type { OperationTracker } from './operations.js'
import { QuickSessionController, checkPrivateFile, quickBaseDirectory, readQuickBinding, resolveQuickProfileRoot, type QuickSessionEvent, type QuickSessionHandle, type QuickSessionHooks, type QuickSessionStateSnapshot } from '../cli/quick-controller.js'
import { availableTunnelProviders, fixedHttpsOrigin, tunnelProviderAvailability, type TunnelProviderId } from '../cli/tunnel-provider.js'
import { resolveClientPreset } from '../cli/client.js'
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
  OperationState,
  RuntimeItemDto,
  RuntimesDto,
  StatusDto,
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
  setClientAccess?(clientId: string, access: ClientAccess): Promise<AdapterActionResult>
  getDiagnostics(options?: { refresh?: boolean }): Promise<DiagnosticsDto>
  getLogs(lines?: number): Promise<LogsDto>
  planConnection(req: ConnectionPlanRequest): Promise<ConnectionPlanResponse>
  startConnection(req: ConnectionStartRequest, tracker: OperationTracker): Promise<AdapterActionResult>
  stopConnection(confirm: boolean, tracker: OperationTracker): Promise<AdapterActionResult>
  subscribeStatus?(listener: () => void): () => void
  close?(): Promise<void>
  revealClientSecret(clientId: string): Promise<AdapterActionResult<RevealSecretResponse | { error: string }>>
}

function tunnelId(id: ProviderId): TunnelProviderId {
  return id === 'tunnl-temp' ? 'tunnl' : id === 'tailscale-funnel' ? 'tailscale' : id
}

function uiProviderId(id: TunnelProviderId): ProviderId {
  return id === 'tunnl' ? 'tunnl-temp' : id === 'tailscale' ? 'tailscale-funnel' : id
}

type ProviderAvailabilityList = ReturnType<typeof tunnelProviderAvailability>

export function buildProviderCatalog(mode: UiMode, platform: NodeJS.Platform = process.platform, options: {
  live?: boolean
  available?: ProviderAvailabilityList
  credentialsFile?: string
  sshKey?: string
  ngrokConfigured?: boolean
} = {}): ProviderCatalogEntry[] {
  const available = options.available ?? (mode === 'real' ? tunnelProviderAvailability(platform) : [])
  const gate = (id: ProviderId): { availability: ProviderAvailability; unavailableReason?: string } => {
    if (mode === 'fixture') return { availability: 'demo_only' }
    const item = available.find(provider => provider.id === tunnelId(id))
    const reason = !options.live ? 'Live Quick Connect is unavailable under this account or platform.'
      : !item?.supported ? 'This provider is not supported on this platform.'
      : item.installed === false ? 'The required local tunnel executable is missing.'
      : id === 'tailscale-funnel' ? 'Use rcm quick for device-wide Tailscale Funnel configuration.'
      : id === 'cloudflare-named' && !options.credentialsFile ? 'Start rcm ui with --credentials-file from your private terminal.'
      : id === 'tunnl-stable' && !options.sshKey ? 'Start rcm ui with --ssh-key from your private terminal.'
      : id === 'ngrok' && !options.ngrokConfigured ? 'Set NGROK_AUTHTOKEN or start rcm ui with --ngrok-token-file from your private terminal.'
      : undefined
    return reason ? { availability: 'unavailable', unavailableReason: reason } : { availability: 'available' }
  }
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
    const avail = gate(entry.id)
    return {
      ...entry,
      supportedPlatforms: (['linux', 'darwin', 'win32', 'android'] as const).filter(os => availableTunnelProviders(os).some(p => p.id === tunnelId(entry.id))),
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
    catalog?: ProviderCatalogEntry[]
    existingRedirect?: string
    existingPolicy?: string
  },
): ConnectionPlanResponse {
  const catalog = context.catalog ?? buildProviderCatalog(context.mode, context.platform)
  const provider = catalog.find((p) => p.id === req.provider) ?? catalog[0]!
  const errors: string[] = []
  const warnings: ConnectionPlanWarning[] = []
  const consentReasons: string[] = []

  if (!catalog.some((p) => p.id === req.provider)) {
    errors.push(`Unknown connection provider "${String(req.provider)}".`)
  }

  if (context.mode === 'real' && provider.availability !== 'available') errors.push(provider.unavailableReason ?? 'Provider unavailable.')
  if (context.mode === 'real' && req.runtime && req.runtime !== 'native') errors.push('Quick Connect starts the native runtime only.')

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

  let targetOrigin: string | null = null
  const needsOrigin = provider.id === 'custom' || provider.id === 'cloudflare-named'
  const originInput = needsOrigin ? req.customUrl || req.proposedOrigin : req.proposedOrigin
  if (needsOrigin || originInput) {
    try {
      targetOrigin = context.mode === 'fixture' ? validatePublicUrl(originInput ?? '') : fixedHttpsOrigin(originInput ?? '')
      if (context.mode === 'real') {
        const url = new URL(targetOrigin)
        if (url.port || !/^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/i.test(url.hostname)) throw new Error('Public DNS origin required')
      }
    } catch {
      targetOrigin = null
      errors.push('Enter a canonical public HTTPS origin on port 443.')
    }
  }
  if (context.mode === 'real' && provider.id === 'custom' && !req.localPort) errors.push('Enter the fixed loopback port configured in your HTTPS proxy.')
  if (context.mode === 'real' && provider.temporary && targetOrigin) errors.push('A temporary provider assigns its own origin.')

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

  if (existingOrigin && context.existingRedirect && context.existingRedirect !== effectiveRedirectUri) {
    requiresExplicitRebind = true
    rebindReason = 'The stored OAuth callback differs. Confirm rebinding before replacing credentials.'
  }
  if (existingOrigin && !context.existingPolicy && context.mode === 'real') {
    requiresExplicitRebind = true
    rebindReason = 'This older profile does not record its access policy. Review the policy and explicitly rebind once.'
  }
  if (provider.availability === 'unavailable') {
    warnings.push({
      code: 'provider-unavailable-in-build',
      severity: 'info',
      title: `${provider.name} is not active in this build`,
      detail: provider.unavailableReason ?? 'Provider unavailable.',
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
      ...(context.mode === 'real' && existingOrigin && !provider.temporary ? { requiresExactOrigin: true } : {}),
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
  allowFullAccess?: boolean
  experimentalWindows?: boolean
  githubTokenFile?: string
  ngrokTokenFile?: string
  credentialsFile?: string
  sshKey?: string
  baseDir?: string
  sessionHooks?: QuickSessionHooks
  resolveToken?: () => Promise<string | null>
  providerAvailabilityFn?: (platform: NodeJS.Platform) => ProviderAvailabilityList
}

export function createRealUiAdapter(layout: Layout, options: RealAdapterOptions = {}): UiBackendAdapter {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const isRootFn = options.isRootFn ?? isRoot
  const fetchHealthFn = options.fetchHealthFn ?? fetchHealth
  const listClientsFn = options.listClientsFn ?? listRegisteredClients
  const readTelemetryFn = options.readTelemetryFn ?? readConnectionTelemetryFile
  const nowFn = options.nowFn ?? (() => Date.now())

  const root = options.baseDir ?? quickBaseDirectory(platform)
  const controller = new QuickSessionController()
  const live = !isRootFn() && ['linux', 'darwin', 'android', 'win32'].includes(platform) && (platform !== 'win32' || options.experimentalWindows === true)
  const statusListeners = new Set<() => void>()
  controller.subscribeState(() => { for (const listener of statusListeners) listener() })
  let active: QuickSessionHandle | null = null
  let pending: Promise<void> | null = null
  let closing = false
  const providers = () => buildProviderCatalog('real', platform, {
    live, available: (options.providerAvailabilityFn ?? tunnelProviderAvailability)(platform),
    credentialsFile: options.credentialsFile, sshKey: options.sshKey,
    ngrokConfigured: Boolean(options.ngrokTokenFile || process.env.NGROK_AUTHTOKEN?.trim()),
  })
  const readPrivateToken = async (filename: string) => {
    await checkPrivateFile(filename)
    const info = await fs.stat(filename)
    if (info.size > 8192) throw new Error('Credential file is too large.')
    const token = (await fs.readFile(filename, 'utf8')).trim()
    if (!token || /\s/.test(token)) throw new Error('Invalid local credential.')
    return token
  }
  const resolveToken = options.resolveToken ?? (async () => {
    if (options.githubTokenFile) return readPrivateToken(options.githubTokenFile)
    try { return await readPrivateToken(layout.githubTokenFile) }
    catch (error) { if (!['ENOENT', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error }
    return process.env.GITHUB_TOKEN?.trim() || (await probeGhCliAuth()).token
  })
  const planFor = async (req: ConnectionPlanRequest) => {
    const catalog = providers()
    let binding: Awaited<ReturnType<typeof readQuickBinding>>
    try {
      const preset = resolveClientPreset(req.clientPreset ?? 'gemini')
      if (catalog.some(p => p.id === req.provider && !p.temporary && p.availability === 'available')) {
        binding = await readQuickBinding(resolveQuickProfileRoot(root, preset.id, tunnelId(req.provider)))
      }
    } catch { /* The controller verifies the real binding again under the profile lease. */ }
    const plan = evaluateConnectionPlan(req, {
      mode: 'real', platform, catalog, existingOrigin: binding?.origin ?? null,
      existingRedirect: binding?.redirect, existingPolicy: binding?.policy, defaultPort: 0,
    })
    if (plan.securityMode === 'sandboxed' && !(options.sessionHooks?.which ?? which)('/usr/bin/bwrap')) {
      plan.errors.push('The Linux sandbox needs bubblewrap at /usr/bin/bwrap. It never falls back to full access.')
      plan.valid = false
    }
    if (plan.securityMode === 'full-access' && options.allowFullAccess !== true) {
      plan.errors.push('Start rcm ui with --allow-full-access in a private terminal before using unsandboxed execution.')
      plan.valid = false
    }
    return plan
  }
  const stageText: Partial<Record<QuickSessionEvent['type'], string>> = {
    'starting-gate': 'Starting the local loopback gate.', 'starting-tunnel': 'Starting the selected tunnel provider.',
    preflight: 'Checking public route ownership and OAuth discovery.', ready: 'Public route verified. Pair the OAuth client to finish.',
  }
  const handshakeFor = (snapshot: QuickSessionStateSnapshot): HandshakeState => {
    const t = snapshot.telemetry
    if (!snapshot.active) return t.hasHistoricActivity || t.connected || t.oauthAuthorized.timestamp || t.mcpInitialized.timestamp || t.toolsListed.timestamp ? 'historical' : 'not-started'
    if (t.connected) return 'tools-listed'
    if (t.mcpInitialized.fresh) return 'mcp-initialized'
    if (t.oauthAuthorized.fresh) return 'oauth-authorized'
    return t.hasHistoricActivity ? 'historical' : 'not-started'
  }
  const controllerError = (error: unknown, fallback: string) => {
    // Only fixed messages cross the HTTP/SSE boundary, never raw process output or FS paths.
    const text = error instanceof Error ? error.message : ''
    if (text.startsWith('A Quick Connect session is active or was interrupted')) return 'This Quick Connect profile is already in use or was interrupted. Stop its owner first.'
    if (text.startsWith('The stable tunnel origin or callback changed') || text.startsWith('Confirm the exact new HTTPS origin')) return 'The stable origin or callback changed. Review and explicitly confirm the exact new origin before rebinding.'
    if (text.startsWith('The stable profile access policy changed')) return 'The stable profile’s GitHub credential, repo policy or execution mode changed. Review it and explicitly rebind.'
    if (text.includes('public OAuth preflight')) return 'The tunnel did not pass HTTPS/OAuth preflight or does not reach this session.'
    if (text.includes('bubblewrap')) return 'The Linux sandbox needs bubblewrap. No full-access fallback was used.'
    return fallback
  }

  return {
    mode: 'real',

    async getCapabilities(): Promise<CapabilitiesDto> {
      const distro = detectDistro({ platform })
      const packageManager = detectPackageManager({ platform })
      const nodeVersion = process.versions.node.split('.').map(Number)
      const supportsSandbox = platform === 'linux' && Boolean((options.sessionHooks?.which ?? which)('/usr/bin/bwrap'))
      const supportsNativeOAuth = live
      const platformNotices = ['This UI manages only the Quick Connect session it starts; it does not stop an existing service.']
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
        liveFullAccess: options.allowFullAccess === true,
        platformNotices,
        dependencies,
        providers: providers(),
        clientPresets: Object.values(CLIENT_PRESETS).map((preset) => ({
          id: preset.id,
          label: preset.label,
          redirectUri: preset.redirectUri,
          note: preset.note,
        })),
        operations: {
          plan: true,
          start: live,
          stop: live,
          cancel: live,
          revealSecret: live,
          diagnosticsRefresh: false,
        },
      }
    },

    async getStatus(currentOperationId: string | null): Promise<StatusDto> {
      const snapshot = controller.getState()
      if (snapshot.operationId) {
        const ready = snapshot.active && snapshot.stage === 'ready'
        const t = snapshot.telemetry
        const history = (milestone: typeof t.oauthAuthorized) => milestone.historic || (!snapshot.active && Boolean(milestone.timestamp))
        const lastSeen = t.lastSeenAt && Number.isFinite(Date.parse(t.lastSeenAt)) ? new Date(t.lastSeenAt).toISOString() : null
        return {
          mode: 'real', version: layout.version, profile: 'quick-connect', managedConnection: Boolean(active && snapshot.active),
          securityMode: snapshot.fullAccess ? 'full-access' : 'sandboxed',
          localService: snapshot.stage === 'stopping' ? 'stopping' : snapshot.active ? (snapshot.serverPort ? 'running' : 'starting') : snapshot.stage === 'error' ? 'error' : 'stopped',
          tunnel: snapshot.stage === 'ready' ? 'ready' : snapshot.stage === 'reconnecting' ? 'reconnecting' : snapshot.stage === 'preflight' ? 'verifying' : snapshot.stage === 'error' ? 'error' : snapshot.active && snapshot.stage !== 'stopping' ? 'allocating' : 'stopped',
          handshake: handshakeFor(snapshot),
          endpoint: { url: ready ? snapshot.origin : null, provider: snapshot.provider ? uiProviderId(snapshot.provider) : null, temporary: !snapshot.stable, reachable: ready ? true : null },
          repoPolicy: { configured: snapshot.repos.length > 0, wildcard: snapshot.repos.includes('*'), repos: [...snapshot.repos] },
          githubAuth: { configured: true, source: 'unknown' },
          milestones: {
            oauthAuthorizedAt: t.oauthAuthorized.timestamp, mcpInitializedAt: t.mcpInitialized.timestamp, toolsListedAt: t.toolsListed.timestamp,
            lastSeenAt: lastSeen, isHistorical: handshakeFor(snapshot) === 'historical',
            historical: { oauth: history(t.oauthAuthorized), initialize: history(t.mcpInitialized), tools: history(t.toolsListed) },
          },
          currentOperationId, error: snapshot.stage === 'error' ? controllerError(new Error(snapshot.error?.message), 'Quick Connect stopped with an error. Review the provider configuration or use rcm quick in a terminal.') : null,
          checkedAt: snapshot.updatedAt,
        }
      }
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
      const githubStored = Boolean(options.githubTokenFile || statOrNull(layout.githubTokenFile) !== null)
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
      const snapshot = controller.getState()
      const base = snapshot.clientPreset && snapshot.requestedProvider ? resolveQuickProfileRoot(root, snapshot.clientPreset, snapshot.requestedProvider) : null
      const workspaces = await listWorkspaceSummaries(layout, base ? path.join(base, 'var', 'control') : undefined)
      return {
        mode: 'real',
        workspaces,
      }
    },

    async getRuntimes(): Promise<RuntimesDto> {
      const snapshot = controller.getState()
      if (snapshot.operationId) return {
        mode: 'real', defaultRuntime: 'native', enabledRuntimes: ['native'],
        runtimes: [{ id: 'native', label: RUNTIME_LABELS.native, isDefault: true, enabled: true, installed: true, version: null,
          effectiveIsolation: snapshot.fullAccess ? 'none' : 'sandbox', allowed: true }],
      }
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
      const snapshot = controller.getState()
      if (snapshot.operationId) {
        return { mode: 'real', clients: snapshot.clientId && snapshot.redirectUri && snapshot.active ? [{
          clientId: snapshot.clientId, clientName: snapshot.clientLabel ?? 'Quick Connect', redirectUri: snapshot.redirectUri,
          createdAt: snapshot.sessionStartedAt ?? snapshot.updatedAt, hasRevealableSecret: Boolean(active && snapshot.stage === 'ready'),
          handshake: handshakeFor(snapshot), lastSeenAt: snapshot.telemetry.lastSeenAt,
        }] : [] }
      }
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

      const registry = clientRegistryDir(layout)
      const accessEditable = (isRootFn() || (!isSystemPath(layout.etc) && !isSystemPath(registry))) &&
        await fs.access(registry, fs.constants.W_OK).then(() => true, () => false)
      const clients: ClientItemDto[] = []
      for (const client of registered) {
        const rec = telemetry.clients[client.clientId]
        const classified = classifyHandshakeState(rec, localService, nowFn())
        clients.push({
          clientId: client.clientId,
          clientName: client.clientName,
          access: client.access, accessEditable,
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

    async setClientAccess(clientId, access) {
      if (controller.getState().operationId) return { status: 409, body: { error: 'Quick Connect owns this connection. Manage its access after stopping Quick Connect.' } }
      try {
        await setRegisteredClientAccess(layout, clientId, access)
        return { status: 200, body: { clientId, access } }
      } catch {
        return { status: 403, body: { error: 'Unable to change client access. Use rcm client access on the host with the registry owner permissions.' } }
      }
    },

    async getDiagnostics(): Promise<DiagnosticsDto> {
      return { mode: 'real', ok: false, checkedAt: new Date(nowFn()).toISOString(), checks: [], notice: 'Active diagnostics are not run by the WebUI. Run rcm doctor in a terminal.' }
    },

    async getLogs(): Promise<LogsDto> {
      return { mode: 'real', source: 'unavailable', entries: [], truncated: false, notice: 'Host logs are not sent to the browser. Inspect logs in your terminal.' }
    },

    subscribeStatus(listener): () => void {
      statusListeners.add(listener)
      return () => { statusListeners.delete(listener) }
    },

    async close(): Promise<void> {
      closing = true
      const owned = active
      await controller.abort()
      await pending
      if ((await owned?.done)?.reason === 'error') throw new Error('Quick Connect teardown could not be confirmed.')
    },

    planConnection: planFor,

    async startConnection(req: ConnectionStartRequest, tracker: OperationTracker): Promise<AdapterActionResult> {
      if (!live || closing) return { status: 503, body: { error: 'Live Quick Connect is not available under this account or platform.' } }
      const plan = await planFor(req)
      if (closing) return { status: 503, body: { error: 'WebUI is shutting down.' } }
      if (!plan.valid) return { status: 400, body: { error: plan.errors[0], plan } }
      if (req.consentPublicAccess !== true || (plan.securityMode === 'full-access' && req.consentUnsandboxed !== true)) {
        return { status: 400, body: { error: 'Confirm public exposure and, if selected, unsandboxed full access.', code: 'consent_required' } }
      }
      if (plan.rebind.requiresExplicitRebind && req.confirmRebind !== true) {
        return { status: 400, body: { error: 'Confirm the OAuth profile rebind.', code: 'rebind_confirmation_required' } }
      }
      if (pending || controller.running || tracker.isRunning()) return { status: 409, body: { error: 'A Quick Connect session is starting, running or stopping.' } }
      const op = tracker.start('connection.start', 'credentials', { message: 'Reading the selected local account credential.' })
      const { id } = op.operation
      const generation = op.generation
      const abort = () => { void controller.abort().catch(() => {}) }
      op.signal.addEventListener('abort', abort, { once: true })
      const start = async () => {
        let token: string | null, ngrokToken: string | undefined
        try {
          token = await resolveToken()
          if (plan.provider.id === 'ngrok') ngrokToken = options.ngrokTokenFile ? await readPrivateToken(options.ngrokTokenFile) : process.env.NGROK_AUTHTOKEN?.trim()
        } catch {
          tracker.fail(id, generation, 'Could not read a private local credential. Review rcm ui options in your terminal.')
          return
        }
        if (op.signal.aborted || closing) return
        if (!token || /\s/.test(token)) {
          tracker.fail(id, generation, 'No GitHub credential is available. Run gh auth login or provide --github-token-file to rcm ui.')
          return
        }
        const handle = await controller.start({
          provider: tunnelId(plan.provider.id), clientPreset: plan.clientPreset.id,
          repos: plan.normalizedRepos, githubToken: token, redirectUri: plan.clientPreset.redirectUri,
          fullAccess: plan.securityMode === 'full-access', experimentalWindows: options.experimentalWindows === true,
          customOrigin: plan.rebind.targetOrigin ?? undefined, port: req.localPort,
          credentialsFile: options.credentialsFile, sshKey: options.sshKey, ngrokToken,
          rebind: !plan.provider.temporary && req.confirmRebind === true,
          requireRebindOrigin: true, publicProbeOnly: true,
          baseDir: root, sessionHooks: options.sessionHooks,
          onEvent(event) {
            const message = stageText[event.type]
            if (message) tracker.recordEvent(id, generation, event.type, message, event.level)
          },
        })
        if (op.signal.aborted || closing) { await handle.stop(); return }
        active = handle
        tracker.complete(id, generation, 'ready', 'Public route verified. Waiting for the MCP client handshake.')
        void handle.done.finally(() => {
          if (active === handle) { active = null; for (const listener of statusListeners) listener() }
        }).catch(() => {})
      }
      pending = start().catch(error => {
        tracker.fail(id, generation, controllerError(error, 'Could not start Quick Connect. Verify the tunnel provider setup in your terminal.'))
      }).finally(() => {
        op.signal.removeEventListener('abort', abort)
        pending = null
        for (const listener of statusListeners) listener()
      })
      return { status: 202, body: { mode: 'real', operation: op.operation } }
    },

    async stopConnection(confirm: boolean, tracker: OperationTracker): Promise<AdapterActionResult> {
      if (!confirm) return { status: 400, body: { error: 'Explicit stop confirmation is required.' } }
      if (pending || tracker.isRunning()) return { status: 409, body: { error: 'Cancel startup first, or wait for the current operation.' } }
      const handle = active
      if (!handle) return { status: 409, body: { error: 'No live Quick Connect session is owned by this UI.' } }
      const op = tracker.start('connection.stop', 'stopping', { cancellable: false, message: 'Stopping the Quick Connect session owned by this UI.' })
      await handle.stop()
      const result = await handle.done
      if (result.reason === 'error') tracker.fail(op.operation.id, op.generation, 'Quick Connect cleanup encountered an error.')
      else tracker.complete(op.operation.id, op.generation, 'stopped', 'Quick Connect session stopped.')
      return { status: 200, body: { mode: 'real', operation: tracker.get(op.operation.id) as OperationState } }
    },

    async revealClientSecret(clientId): Promise<AdapterActionResult<RevealSecretResponse | { error: string }>> {
      const handle = active
      if (closing || !handle || handle.state.clientId !== clientId) return { status: 404, body: { error: 'No active Quick Connect credential for this client.' } }
      try {
        const clientSecret = await handle.revealSecret()
        return { status: 200, body: { mode: 'real', clientId, clientSecret, demo: false } }
      } catch {
        return { status: 409, body: { error: 'The Quick Connect credential is not currently available.' } }
      }
    },
  }
}
