/**
 * Typed HTTP + SSE client for the local loopback RCM WebUI control plane.
 * CSRF token is kept strictly in JS memory (never localStorage or sessionStorage).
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

export type ProviderId =
  | 'auto'
  | 'cloudflare-quick'
  | 'tunnl'
  | 'localhost-run'
  | 'tunnl-stable'
  | 'ngrok'
  | 'tailscale'
  | 'cloudflare-named'
  | 'custom'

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
  platform: string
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

export interface BootstrapResponse {
  ok: boolean
  mode: UiMode
  csrfToken: string
  expiresAt: string
}

export class ApiError extends Error {
  readonly status: number
  readonly code?: string
  readonly body: unknown

  constructor(status: number, message: string, body?: unknown, code?: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.body = body
    this.code = code
  }
}

export class ApiClient {
  private csrfToken: string | null = null

  hasCsrfToken(): boolean {
    return this.csrfToken !== null
  }

  clearCsrfToken(): void {
    this.csrfToken = null
  }

  async bootstrap(token: string): Promise<BootstrapResponse> {
    const res = await fetch('/api/v1/auth/bootstrap', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: token.trim() }),
    })
    const data = await this.parseBody(res)
    if (!res.ok) {
      throw this.toError(res.status, data, 'Failed to unlock local session.')
    }
    const payload = data as BootstrapResponse
    this.csrfToken = payload.csrfToken
    return payload
  }

  async get<T>(path: string): Promise<T> {
    const res = await fetch(path, {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
    })
    const data = await this.parseBody(res)
    if (!res.ok) {
      throw this.toError(res.status, data, `Request to ${path} failed.`)
    }
    return data as T
  }

  async post<T>(path: string, body: unknown = {}): Promise<T> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    }
    if (this.csrfToken) {
      headers['X-RCM-CSRF'] = this.csrfToken
    }
    const res = await fetch(path, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers,
      body: JSON.stringify(body),
    })
    const data = await this.parseBody(res)
    if (!res.ok) {
      throw this.toError(res.status, data, `Request to ${path} failed.`)
    }
    return data as T
  }

  getCapabilities(): Promise<CapabilitiesDto> {
    return this.get<CapabilitiesDto>('/api/v1/capabilities')
  }

  getStatus(): Promise<StatusDto> {
    return this.get<StatusDto>('/api/v1/status')
  }

  getDiagnostics(refresh = false): Promise<DiagnosticsDto> {
    return this.get<DiagnosticsDto>(refresh ? '/api/v1/diagnostics?refresh=1' : '/api/v1/diagnostics')
  }

  getWorkspaces(): Promise<WorkspacesDto> {
    return this.get<WorkspacesDto>('/api/v1/workspaces')
  }

  getRuntimes(): Promise<RuntimesDto> {
    return this.get<RuntimesDto>('/api/v1/runtimes')
  }

  getClients(): Promise<ClientsDto> {
    return this.get<ClientsDto>('/api/v1/clients')
  }

  getLogs(lines = 50): Promise<LogsDto> {
    return this.get<LogsDto>(`/api/v1/logs?lines=${encodeURIComponent(String(lines))}`)
  }

  planConnection(req: ConnectionPlanRequest): Promise<ConnectionPlanResponse> {
    return this.post<ConnectionPlanResponse>('/api/v1/connections/plan', req)
  }

  startConnection(req: ConnectionStartRequest): Promise<OperationDto> {
    return this.post<OperationDto>('/api/v1/connections/start', req)
  }

  stopConnection(confirm: boolean): Promise<OperationDto> {
    return this.post<OperationDto>('/api/v1/connections/stop', { confirm })
  }

  cancelOperation(opId: string): Promise<OperationDto> {
    return this.post<OperationDto>(`/api/v1/operations/${encodeURIComponent(opId)}/cancel`, {})
  }

  revealClientSecret(clientId: string): Promise<RevealSecretResponse> {
    return this.post<RevealSecretResponse>(`/api/v1/clients/${encodeURIComponent(clientId)}/reveal`, {})
  }

  connectEvents(handlers: {
    onOpen?: () => void
    onError?: () => void
    onOperation: (payload: OperationDto) => void
    onTelemetry?: () => void
  }): EventSource {
    const source = new EventSource('/api/v1/events', { withCredentials: true })
    source.addEventListener('ready', () => {
      handlers.onOpen?.()
    })
    source.addEventListener('operation', (evt) => {
      try {
        const parsed = JSON.parse((evt as MessageEvent<string>).data) as OperationDto
        handlers.onOperation(parsed)
      } catch {
        // Ignore malformed frame
      }
    })
    source.addEventListener('telemetry', () => {
      handlers.onTelemetry?.()
    })
    source.onerror = () => {
      handlers.onError?.()
    }
    return source
  }

  private async parseBody(res: Response): Promise<unknown> {
    const text = await res.text()
    if (!text) return null
    try {
      return JSON.parse(text) as unknown
    } catch {
      return { error: text }
    }
  }

  private toError(status: number, data: unknown, fallback: string): ApiError {
    if (data && typeof data === 'object') {
      const record = data as Record<string, unknown>
      const msg = typeof record.error === 'string' && record.error.trim() ? record.error : fallback
      const code = typeof record.code === 'string' ? record.code : undefined
      return new ApiError(status, msg, data, code)
    }
    return new ApiError(status, fallback, data)
  }
}
