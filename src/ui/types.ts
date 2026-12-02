import type { TunnelProviderId } from '../cli/tunnel-provider.js'

/**
 * Strict allowlisted DTO contracts for the local-only RCM WebUI management controller.
 * Never add raw env maps, secret hashes, credential file paths, or private keys here.
 */

export type UiMode = 'real' | 'fixture'

export type LocalServiceState = 'stopped' | 'starting' | 'running' | 'stopping' | 'error' | 'unknown'

export type TunnelState =
  | 'not-configured'
  | 'allocating'
  | 'verifying'
  | 'ready'
  | 'reconnecting'
  | 'stopped'
  | 'error'
  | 'unknown'

export type HandshakeState =
  | 'not-started'
  | 'oauth-authorized'
  | 'mcp-initialized'
  | 'tools-listed'
  | 'historical'
  | 'unknown'

export type OperationStatus = 'idle' | 'running' | 'succeeded' | 'failed' | 'cancelled'

export interface OperationEvent {
  seq: number
  timestamp: string
  stage: string
  level: 'info' | 'warn' | 'error'
  message: string
}

export interface OperationState {
  id: string
  generation: number
  kind: string
  status: OperationStatus
  stage: string
  cancellable: boolean
  startedAt: string
  updatedAt: string
  finishedAt?: string
  error?: string
  events: OperationEvent[]
}

export type ProviderGroup = 'temporary' | 'stable' | 'advanced'

export type ProviderId = TunnelProviderId

export type ProviderAvailability = 'available' | 'unavailable' | 'demo_only'

export type SupportedPlatform = 'linux' | 'darwin' | 'win32' | 'android'

export interface ProviderCatalogEntry {
  id: ProviderId
  name: string
  group: ProviderGroup
  groupLabel: 'Try without an account' | 'Keep the same address' | 'Advanced'
  temporary: boolean
  recommended?: boolean
  summary: string
  availability: ProviderAvailability
  unavailableReason?: string
  prerequisites: string[]
  tradeoffs: string[]
  supportedPlatforms: SupportedPlatform[]
  cliFallback?: string
}

export interface DependencyStatusDto {
  id: string
  label: string
  installed: boolean
  version: string | null
  required?: string
  installHint?: string
}

export interface ClientPresetDto {
  id: string
  label: string
  redirectUri: string
  note: string
}

export interface CapabilitiesDto {
  mode: UiMode
  version: string
  platform: NodeJS.Platform
  arch: string
  distroLabel: string
  packageManager: string
  isRoot: boolean
  supportsSandbox: boolean
  supportsNativeOAuth: boolean
  platformNotices: string[]
  dependencies: DependencyStatusDto[]
  providers: ProviderCatalogEntry[]
  clientPresets: ClientPresetDto[]
  operations: {
    plan: boolean
    start: boolean
    stop: boolean
    cancel: boolean
    revealSecret: boolean
    diagnosticsRefresh: boolean
  }
}

export interface StatusDto {
  mode: UiMode
  version: string
  profile: string
  securityMode: 'sandboxed' | 'full-access' | 'unknown'
  localService: LocalServiceState
  tunnel: TunnelState
  handshake: HandshakeState
  endpoint: {
    url: string | null
    provider: ProviderId | 'unknown' | null
    temporary: boolean | null
    reachable: boolean | null
  }
  repoPolicy: {
    configured: boolean
    wildcard: boolean
    repos: string[]
  }
  githubAuth: {
    configured: boolean
    source: 'stored' | 'environment' | 'gh' | 'none' | 'unknown'
  }
  milestones: {
    oauthAuthorizedAt: string | null
    mcpInitializedAt: string | null
    toolsListedAt: string | null
    lastSeenAt: string | null
    isHistorical: boolean
    sessionStartedAt?: string | null
    oauthAuthorizedFresh?: boolean
    mcpInitializedFresh?: boolean
    toolsListedFresh?: boolean
  }
  currentOperationId: string | null
  error: string | null
  checkedAt: string
}

export interface WorkspaceItemDto {
  id: string
  repo: string
  branch: string
  runtime: string
  status: 'running' | 'idle' | 'unknown'
  updatedAt?: string
}

export interface WorkspacesDto {
  mode: UiMode
  workspaces: WorkspaceItemDto[]
  notice?: string
}

export interface RuntimeItemDto {
  id: string
  label: string
  isDefault: boolean
  enabled: boolean
  installed: boolean
  version: string | null
  effectiveIsolation: string
  allowed: boolean
  reason?: string
}

export interface RuntimesDto {
  mode: UiMode
  defaultRuntime: string
  enabledRuntimes: string[]
  runtimes: RuntimeItemDto[]
}

export interface ClientItemDto {
  clientId: string
  clientName: string
  redirectUri: string
  createdAt: string
  hasRevealableSecret: boolean
  handshake: HandshakeState
  lastSeenAt: string | null
}

export interface ClientsDto {
  mode: UiMode
  clients: ClientItemDto[]
  notice?: string
}

export interface DiagnosticCheckDto {
  id: string
  label: string
  status: 'PASS' | 'WARN' | 'FAIL'
  detail: string
  hint?: string
}

export interface DiagnosticsDto {
  mode: UiMode
  ok: boolean
  checkedAt: string
  checks: DiagnosticCheckDto[]
  notice?: string
}

export interface LogEntryDto {
  timestamp?: string
  level?: string
  message: string
}

export interface LogsDto {
  mode: UiMode
  source: string
  entries: LogEntryDto[]
  truncated: boolean
  notice?: string
}

export interface ConnectionPlanRequest {
  provider: ProviderId
  repos: string
  securityMode?: 'sandboxed' | 'full-access'
  clientPreset?: string
  redirectUri?: string
  customUrl?: string
  proposedOrigin?: string
  runtime?: string
  localPort?: number
}

export interface ConnectionPlanWarning {
  code: string
  severity: 'info' | 'warn' | 'block'
  title: string
  detail: string
}

export interface ConnectionPlanResponse {
  valid: boolean
  mode: UiMode
  provider: ProviderCatalogEntry
  normalizedRepos: string[]
  wildcardRepos: boolean
  securityMode: 'sandboxed' | 'full-access'
  requiresConsent: boolean
  consentReasons: string[]
  requiredConsents: {
    consentPublicAccess: boolean
    consentUnsandboxed: boolean
    consentExperimentalWindows: boolean
  }
  clientPreset: {
    id: string
    label: string
    redirectUri: string
  }
  rebind: {
    existingOrigin: string | null
    targetOrigin: string | null
    sameOrigin: boolean
    requiresExplicitRebind: boolean
    reason: string
  }
  warnings: ConnectionPlanWarning[]
  errors: string[]
  cliCommands: string[]
}

export interface ConnectionStartRequest extends ConnectionPlanRequest {
  consentPublicAccess?: boolean
  consentUnsandboxed?: boolean
  consentExperimentalWindows?: boolean
  confirmRebind?: boolean
  credentialsFile?: string
  sshKey?: string
  ngrokToken?: string
  githubToken?: string
}

export interface OperationDto {
  mode: UiMode
  operation: OperationState
}

export interface RevealSecretResponse {
  mode: UiMode
  clientId: string
  clientSecret: string
  demo: boolean
  warning?: string
}
