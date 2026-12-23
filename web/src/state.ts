import type {
  CapabilitiesDto,
  ClientsDto,
  ConnectionPlanResponse,
  DiagnosticsDto,
  LogsDto,
  OperationState,
  ProviderId,
  RevealSecretResponse,
  RuntimesDto,
  StatusDto,
  WorkspacesDto,
} from './api.js'

export type NavRoute =
  | 'connection'
  | 'wizard'
  | 'workspaces'
  | 'runtimes'
  | 'clients'
  | 'logs'
  | 'settings'

export type ThemePreference = 'system' | 'light' | 'dark'
export type AuthStatus = 'bootstrapping' | 'locked' | 'authenticated'
export type WizardStep = 1 | 2 | 3 | 4 | 5 | 6

export interface WizardState {
  step: WizardStep
  provider: ProviderId
  customUrl: string
  localPort: string
  repos: string
  wildcardMode: boolean
  securityMode: 'sandboxed' | 'full-access'
  clientPreset: string
  useCustomRedirect: boolean
  customRedirectUri: string
  plan: ConnectionPlanResponse | null
  planLoading: boolean
  planError: string | null
  consentPublicAccess: boolean
  consentUnsandboxed: boolean
  confirmRebind: boolean
  starting: boolean
  startError: string | null
}

export interface AppState {
  auth: AuthStatus
  authError: string | null
  route: NavRoute
  theme: ThemePreference
  capabilities: CapabilitiesDto | null
  status: StatusDto | null
  diagnostics: DiagnosticsDto | null
  workspaces: WorkspacesDto | null
  runtimes: RuntimesDto | null
  clients: ClientsDto | null
  logs: LogsDto | null
  logLines: number
  loadingInitial: boolean
  refreshingDiagnostics: boolean
  refreshingLogs: boolean
  stoppingConnection: boolean
  stopConfirmOpen: boolean
  actionError: string | null
  sseConnected: boolean
  activeOperation: OperationState | null
  /** Strictly in JS memory — never written to localStorage or sessionStorage. */
  revealedSecrets: Record<string, RevealSecretResponse>
  revealingClientId: string | null
  revealErrors: Record<string, string>
  wizard: WizardState
}

const THEME_STORAGE_KEY = 'rcm_ui_theme'

export function loadSavedTheme(): ThemePreference {
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY)
    if (raw === 'light' || raw === 'dark' || raw === 'system') return raw
  } catch {
    // Ignore storage unavailability
  }
  return 'system'
}

export function applyTheme(theme: ThemePreference): void {
  const root = document.documentElement
  if (theme === 'system') {
    root.removeAttribute('data-theme')
  } else {
    root.setAttribute('data-theme', theme)
  }
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme)
  } catch {
    // Ignore storage unavailability
  }
}

export function createInitialState(): AppState {
  return {
    auth: 'bootstrapping',
    authError: null,
    route: 'connection',
    theme: loadSavedTheme(),
    capabilities: null,
    status: null,
    diagnostics: null,
    workspaces: null,
    runtimes: null,
    clients: null,
    logs: null,
    logLines: 50,
    loadingInitial: false,
    refreshingDiagnostics: false,
    refreshingLogs: false,
    stoppingConnection: false,
    stopConfirmOpen: false,
    actionError: null,
    sseConnected: false,
    activeOperation: null,
    revealedSecrets: {},
    revealingClientId: null,
    revealErrors: {},
    wizard: {
      step: 1,
      provider: 'auto',
      customUrl: '',
      localPort: '',
      repos: '',
      wildcardMode: false,
      securityMode: 'sandboxed',
      clientPreset: 'gemini',
      useCustomRedirect: false,
      customRedirectUri: '',
      plan: null,
      planLoading: false,
      planError: null,
      consentPublicAccess: false,
      consentUnsandboxed: false,
      confirmRebind: false,
      starting: false,
      startError: null,
    },
  }
}

export type Listener = () => void

export class AppStore {
  private state: AppState
  private readonly listeners = new Set<Listener>()

  constructor(initial?: AppState) {
    this.state = initial ?? createInitialState()
  }

  getState(): AppState {
    return this.state
  }

  setState(patch: Partial<AppState>): void {
    this.state = { ...this.state, ...patch }
    this.emit()
  }

  updateWizard(patch: Partial<WizardState>): void {
    this.state = {
      ...this.state,
      wizard: { ...this.state.wizard, ...patch },
    }
    this.emit()
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener()
    }
  }
}

export interface AppActions {
  navigate: (route: NavRoute) => void
  openWizard: (startStep?: WizardStep) => void
  setTheme: (theme: ThemePreference) => void
  refreshStatus: () => Promise<void>
  refreshDiagnostics: (forceRefresh: boolean) => Promise<void>
  loadWorkspaces: () => Promise<void>
  loadRuntimes: () => Promise<void>
  loadClients: () => Promise<void>
  setClientAccess: (clientId: string, access: 'read-only' | 'development') => Promise<void>
  loadLogs: (lines?: number) => Promise<void>
  requestStopToggle: (open: boolean) => void
  confirmStopConnection: () => Promise<void>
  revealClientSecret: (clientId: string) => Promise<void>
  hideClientSecret: (clientId: string) => void
  updateWizard: (patch: Partial<WizardState>) => void
  runWizardPlan: () => Promise<boolean>
  startWizardConnection: () => Promise<void>
  cancelActiveOperation: () => Promise<void>
}
