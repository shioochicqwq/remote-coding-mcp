import { ApiClient, ApiError, type ConnectionPlanRequest, type OperationState, type ProviderId } from './api.js'
import { badge, clear, el, noticeBox } from './dom.js'
import {
  AppStore,
  applyTheme,
  type AppActions,
  type NavRoute,
  type ThemePreference,
  type WizardStep,
} from './state.js'
import { renderConnectionView } from './views/connection.js'
import {
  renderClientsView,
  renderLogsView,
  renderRuntimesView,
  renderSettingsView,
  renderWorkspacesView,
} from './views/secondary.js'
import { renderWizardView } from './views/wizard.js'

const NAV_ITEMS: ReadonlyArray<{ route: NavRoute; label: string }> = [
  { route: 'connection', label: 'Connection' },
  { route: 'workspaces', label: 'Workspaces' },
  { route: 'runtimes', label: 'Runtimes' },
  { route: 'clients', label: 'Clients' },
  { route: 'logs', label: 'Logs' },
  { route: 'settings', label: 'Settings' },
]

function buildPlanRequest(store: AppStore): ConnectionPlanRequest {
  const { wizard } = store.getState()
  const repos = wizard.wildcardMode ? '*' : wizard.repos.trim()
  const req: ConnectionPlanRequest = {
    provider: wizard.provider,
    repos,
    securityMode: wizard.securityMode,
    clientPreset: wizard.clientPreset || 'gemini',
  }
  if (wizard.customUrl.trim() && ['custom', 'cloudflare-named'].includes(wizard.provider)) req.customUrl = wizard.customUrl.trim()
  else if (wizard.customUrl.trim() && ['ngrok', 'tunnl-stable', 'tailscale-funnel'].includes(wizard.provider)) req.proposedOrigin = wizard.customUrl.trim()
  if (wizard.provider === 'custom' && /^\d+$/.test(wizard.localPort)) req.localPort = Number(wizard.localPort)
  if (wizard.useCustomRedirect && wizard.customRedirectUri.trim()) {
    req.redirectUri = wizard.customRedirectUri.trim()
  }
  return req
}

function pickInitialProvider(providers: ReadonlyArray<{ id: ProviderId; availability: string; recommended?: boolean }>): ProviderId {
  const recommended = providers.find((p) => p.recommended && p.availability !== 'unavailable')
  if (recommended) return recommended.id
  const firstAvailable = providers.find((p) => p.availability !== 'unavailable')
  return firstAvailable ? firstAvailable.id : 'auto'
}

export function mountApp(root: HTMLElement): void {
  const api = new ApiClient()
  const store = new AppStore()
  let eventSource: { close: () => void } | null = null
  let sessionExpiry: ReturnType<typeof setTimeout> | undefined
  let refreshTimer: ReturnType<typeof setTimeout> | undefined
  let revealTimer: ReturnType<typeof setTimeout> | undefined
  let statusVersion = 0
  let clientVersion = 0
  let planVersion = 0

  applyTheme(store.getState().theme)

  const closeEvents = () => {
    if (eventSource) {
      eventSource.close()
      eventSource = null
    }
    store.setState({ sseConnected: false })
  }

  const handleUnauthorized = (message?: string) => {
    clearTimeout(sessionExpiry)
    closeEvents()
    clearTimeout(refreshTimer)
    clearTimeout(revealTimer)
    statusVersion++
    clientVersion++
    api.clearCsrfToken()
    store.setState({
      auth: 'locked',
      authError: message ?? 'Session expired or locked. Paste the one-time unlock token from your terminal.',
      revealedSecrets: {},
      revealingClientId: null,
      revealErrors: {},
    })
  }

  const handleApiError = (err: unknown, fallback: string): string => {
    if (err instanceof ApiError && err.status === 401) {
      handleUnauthorized(err.message)
      return err.message
    }
    return err instanceof Error ? err.message : fallback
  }

  const syncWizardDefaults = () => {
    const { capabilities, status, wizard } = store.getState()
    const patch: Partial<typeof wizard> = {}
    if (capabilities && (capabilities.mode === 'fixture' || capabilities.liveFullAccess) && !capabilities.supportsSandbox && wizard.securityMode === 'sandboxed') {
      patch.securityMode = 'full-access'
    }
    if (status) {
      if (status.repoPolicy.configured && !wizard.repos && !wizard.wildcardMode) {
        if (status.repoPolicy.wildcard) {
          patch.wildcardMode = true
        } else if (status.repoPolicy.repos.length > 0) {
          patch.repos = status.repoPolicy.repos.join(', ')
        }
      }
      if ((capabilities?.mode !== 'real' || capabilities.liveFullAccess) && (status.securityMode === 'sandboxed' || status.securityMode === 'full-access')) {
        patch.securityMode = status.securityMode
      }
    }
    if (capabilities?.mode === 'real' && capabilities.liveFullAccess && !capabilities.supportsSandbox) patch.securityMode = 'full-access'
    if (capabilities && capabilities.providers.length > 0) {
      const current = capabilities.providers.find((p) => p.id === wizard.provider)
      if (!current || current.availability === 'unavailable') {
        patch.provider = pickInitialProvider(capabilities.providers)
      }
    }
    if (Object.entries(patch).some(([key, value]) => wizard[key as keyof typeof wizard] !== value)) {
      planVersion++
      store.updateWizard({ ...patch, plan: null })
    }
  }

  const applyOperation = (operation: OperationState) => {
    const previous = store.getState().activeOperation
    if (!previous || operation.generation > previous.generation || (operation.generation === previous.generation && operation.events.length >= previous.events.length && operation.updatedAt >= previous.updatedAt)) {
      store.setState({ activeOperation: operation })
    }
  }
  const refreshAfterEvent = () => {
    clearTimeout(refreshTimer)
    refreshTimer = setTimeout(() => {
      if (store.getState().auth !== 'authenticated') return
      void actions.refreshStatus()
      void actions.loadClients()
    }, 80)
  }
  const openEvents = () => {
    closeEvents()
    eventSource = api.connectEvents({
      onOpen: () => store.setState({ sseConnected: true }),
      onError: () => {
        store.setState({ sseConnected: false })
        refreshAfterEvent()
      },
      onStatus: refreshAfterEvent,
      onOperation: ({ operation }) => {
        applyOperation(operation)
        if (operation.status !== 'running') refreshAfterEvent()
      },
    })
  }

  const loadInitialData = async () => {
    store.setState({ loadingInitial: true, actionError: null })
    try {
      const [capabilities, status, diagnostics, clients] = await Promise.all([
        api.getCapabilities(),
        api.getStatus(),
        api.getDiagnostics(false),
        api.getClients(),
      ])
      store.setState({
        capabilities,
        status,
        diagnostics,
        clients,
        loadingInitial: false,
      })
      syncWizardDefaults()
      openEvents()
    } catch (err) {
      const msg = handleApiError(err, 'Failed to load local controller state.')
      store.setState({ loadingInitial: false, actionError: msg })
    }
  }

  const unlockWithToken = async (token: string) => {
    store.setState({ auth: 'bootstrapping', authError: null })
    try {
      const session = await api.bootstrap(token)
      clearTimeout(sessionExpiry)
      sessionExpiry = setTimeout(() => {
        handleUnauthorized('Session expired. Restart rcm ui to obtain a new unlock code.')
      }, Math.max(0, Date.parse(session.expiresAt) - Date.now()))
      store.setState({ auth: 'authenticated', authError: null })
      await loadInitialData()
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Invalid or already-consumed unlock token.'
      store.setState({ auth: 'locked', authError: msg })
    }
  }

  const actions: AppActions = {
    navigate(route: NavRoute) {
      store.setState({ route, actionError: null, stopConfirmOpen: false, revealedSecrets: {} })
      if (route === 'connection') {
        void actions.refreshStatus()
      } else if (route === 'workspaces') {
        void actions.loadWorkspaces()
      } else if (route === 'runtimes') {
        void actions.loadRuntimes()
      } else if (route === 'clients') {
        void actions.loadClients()
      } else if (route === 'logs') {
        void actions.loadLogs(store.getState().logLines)
      }
    },

    openWizard(startStep: WizardStep = 1) {
      syncWizardDefaults()
      store.updateWizard({
        step: startStep,
        planError: null,
        startError: null,
      })
      store.setState({ route: 'wizard', actionError: null, stopConfirmOpen: false })
      if (startStep === 4) {
        void actions.runWizardPlan()
      } else if (startStep === 5) {
        void actions.loadClients()
        void actions.refreshStatus()
      }
    },

    setTheme(theme: ThemePreference) {
      applyTheme(theme)
      store.setState({ theme })
    },

    async refreshStatus() {
      const request = ++statusVersion
      try {
        const status = await api.getStatus()
        if (request !== statusVersion || store.getState().auth !== 'authenticated') return
        store.setState({ status, ...(status.mode === 'real' && status.tunnel !== 'ready' ? { revealedSecrets: {} } : {}) })
      } catch (err) {
        const msg = handleApiError(err, 'Failed to refresh status.')
        store.setState({ actionError: msg })
      }
    },

    async refreshDiagnostics(forceRefresh: boolean) {
      store.setState({ refreshingDiagnostics: true, actionError: null })
      try {
        const diagnostics = await api.getDiagnostics(forceRefresh)
        store.setState({ diagnostics, refreshingDiagnostics: false })
      } catch (err) {
        const msg = handleApiError(err, 'Failed to refresh diagnostics.')
        store.setState({ refreshingDiagnostics: false, actionError: msg })
      }
    },

    async loadWorkspaces() {
      try {
        const workspaces = await api.getWorkspaces()
        store.setState({ workspaces })
      } catch (err) {
        const msg = handleApiError(err, 'Failed to load workspaces.')
        store.setState({ actionError: msg })
      }
    },

    async loadRuntimes() {
      try {
        const runtimes = await api.getRuntimes()
        store.setState({ runtimes })
      } catch (err) {
        const msg = handleApiError(err, 'Failed to load runtimes.')
        store.setState({ actionError: msg })
      }
    },

    async loadClients() {
      const request = ++clientVersion
      try {
        const clients = await api.getClients()
        if (request === clientVersion && store.getState().auth === 'authenticated') store.setState({ clients })
      } catch (err) {
        const msg = handleApiError(err, 'Failed to load clients.')
        store.setState({ actionError: msg })
      }
    },

    async setClientAccess(clientId, access) {
      store.setState({ actionError: null })
      try {
        await api.setClientAccess(clientId, access)
      } catch (err) {
        store.setState({ actionError: handleApiError(err, 'Failed to change client access.') })
      } finally { await actions.loadClients() }
    },

    async loadLogs(lines?: number) {
      const targetLines = lines ?? store.getState().logLines
      store.setState({ refreshingLogs: true, logLines: targetLines, actionError: null })
      try {
        const logs = await api.getLogs(targetLines)
        store.setState({ logs, refreshingLogs: false })
      } catch (err) {
        const msg = handleApiError(err, 'Failed to load logs.')
        store.setState({ refreshingLogs: false, actionError: msg })
      }
    },

    requestStopToggle(open: boolean) {
      store.setState({ stopConfirmOpen: open, actionError: null })
    },

    async confirmStopConnection() {
      store.setState({ stoppingConnection: true, actionError: null })
      try {
        const res = await api.stopConnection(true)
        store.setState({
          stoppingConnection: false,
          stopConfirmOpen: false,
          revealedSecrets: {},
        })
        applyOperation(res.operation)
        await actions.refreshStatus()
      } catch (err) {
        const msg = handleApiError(err, 'Failed to stop connection.')
        store.setState({ stoppingConnection: false, actionError: msg })
      }
    },

    async revealClientSecret(clientId: string) {
      const nextErrors = { ...store.getState().revealErrors }
      delete nextErrors[clientId]
      store.setState({ revealingClientId: clientId, revealErrors: nextErrors })
      try {
        const route = store.getState().route
        const revealed = await api.revealClientSecret(clientId)
        if (store.getState().auth !== 'authenticated' || store.getState().route !== route) return
        clearTimeout(revealTimer)
        revealTimer = setTimeout(() => store.setState({ revealedSecrets: {} }), 30_000)
        store.setState({
          revealingClientId: null,
          revealedSecrets: { ...store.getState().revealedSecrets, [clientId]: revealed },
        })
      } catch (err) {
        const msg = handleApiError(err, 'Failed to reveal client secret.')
        store.setState({
          revealingClientId: null,
          revealErrors: { ...store.getState().revealErrors, [clientId]: msg },
        })
      }
    },

    hideClientSecret(clientId: string) {
      const next = { ...store.getState().revealedSecrets }
      delete next[clientId]
      store.setState({ revealedSecrets: next })
    },

    updateWizard(patch) {
      if ('plan' in patch && patch.plan === null) planVersion++
      store.updateWizard(patch)
    },

    async runWizardPlan(): Promise<boolean> {
      const request = ++planVersion
      store.updateWizard({ planLoading: true, planError: null, startError: null })
      try {
        const plan = await api.planConnection(buildPlanRequest(store))
        if (request !== planVersion) { store.updateWizard({ planLoading: false }); return false }
        store.updateWizard({
          plan,
          planLoading: false,
          consentPublicAccess: false,
          consentUnsandboxed: false,
          confirmRebind: false,
        })
        return true
      } catch (err) {
        const msg = handleApiError(err, 'Failed to validate connection plan.')
        store.updateWizard({ planLoading: false, planError: msg })
        return false
      }
    },

    async startWizardConnection() {
      const { wizard } = store.getState()
      if (!wizard.plan?.valid) return
      store.updateWizard({ starting: true, startError: null })
      try {
        const req = {
          ...buildPlanRequest(store),
          consentPublicAccess: wizard.consentPublicAccess,
          consentUnsandboxed: wizard.consentUnsandboxed,
          confirmRebind: wizard.confirmRebind,
        }
        const res = await api.startConnection(req)
        applyOperation(res.operation)
        store.updateWizard({ starting: false })
        await actions.refreshStatus()
      } catch (err) {
        const msg = handleApiError(err, 'Failed to start connection.')
        store.updateWizard({ starting: false, startError: msg })
      }
    },

    async cancelActiveOperation() {
      const op = store.getState().activeOperation
      if (!op) return
      try {
        const res = await api.cancelOperation(op.id)
        applyOperation(res.operation)
        await actions.refreshStatus()
      } catch (err) {
        const msg = handleApiError(err, 'Failed to cancel operation.')
        store.updateWizard({ startError: msg })
      }
    },
  }

  const renderThemeControl = (current: ThemePreference): HTMLElement => {
    const items: ReadonlyArray<{ id: ThemePreference; label: string }> = [
      { id: 'system', label: 'System' },
      { id: 'light', label: 'Light' },
      { id: 'dark', label: 'Dark' },
    ]
    return el(
      'div',
      { className: 'theme-toggle', role: 'group', attrs: { 'aria-label': 'Theme' } },
      ...items.map((item) =>
        el(
          'button',
          {
            type: 'button',
            className: 'theme-btn',
            attrs: { 'aria-pressed': current === item.id ? 'true' : 'false' },
            onClick: () => actions.setTheme(item.id),
          },
          item.label,
        ),
      ),
    )
  }

  const renderHeader = (): HTMLElement => {
    const state = store.getState()
    const status = state.status
    const caps = state.capabilities
    const mode = status?.mode ?? caps?.mode
    const svcState = status?.localService ?? 'unknown'
    const svcTone =
      svcState === 'running' ? 'info' : svcState === 'error' ? 'danger' : svcState === 'starting' || svcState === 'stopping' ? 'warn' : 'neutral'

    return el(
      'header',
      { className: 'top-header' },
      el(
        'div',
        { className: 'top-header-inner' },
        el(
          'div',
          { className: 'header-left' },
          el(
            'div',
            { className: 'wordmark' },
            el('span', { className: 'wordmark-mark', attrs: { 'aria-hidden': 'true' } }, 'R'),
            el('span', null, 'Remote Coding MCP'),
          ),
          state.auth === 'authenticated'
            ? el(
                'div',
                { className: 'header-meta' },
                badge(`Service: ${svcState}`, svcTone),
                status ? el('span', null, status.profile) : null,
                caps ? el('span', null, `${caps.platform}/${caps.arch}`) : null,
              )
            : null,
        ),
        el('div', { className: 'header-right' }, renderThemeControl(state.theme)),
      ),
      state.auth === 'authenticated' && mode === 'fixture'
        ? el(
            'div',
            { className: 'fixture-banner', role: 'status' },
            el('span', null, 'Fixture Demo Mode — simulated in memory with zero host side effects and synthetic credentials.'),
            badge('Fixture', 'warn'),
          )
        : null,
    )
  }

  const renderUnlockGate = (): HTMLElement => {
    const state = store.getState()
    const input = el('input', {
      id: 'unlock-token-input',
      type: 'password',
      className: 'input mono',
      placeholder: 'Paste one-time unlock token',
      autocomplete: 'off',
      required: true,
    })

    const form = el(
      'form',
      {
        className: 'unlock-card',
        onSubmit: (e) => {
          e.preventDefault()
          const val = input.value.trim()
          if (!val) return
          void unlockWithToken(val)
        },
      },
      el(
        'div',
        null,
        el('h1', { className: 'page-title' }, 'Local Unlock'),
        el(
          'p',
          { className: 'page-subtitle' },
          'Paste the one-time unlock code from your private terminal. It expires after five minutes; if used or expired, restart rcm ui.',
        ),
      ),
      state.authError ? noticeBox('danger', 'Unlock failed', state.authError) : null,
      el(
        'div',
        { className: 'form-group' },
        el('label', { className: 'form-label', htmlFor: 'unlock-token-input' }, 'One-Time Unlock Token'),
        input,
      ),
      el(
        'div',
        { className: 'btn-row' },
        el(
          'button',
          {
            type: 'submit',
            className: 'btn btn-primary',
            disabled: state.auth === 'bootstrapping',
          },
          state.auth === 'bootstrapping' ? 'Unlocking…' : 'Unlock Local UI',
        ),
      ),
    )

    return el('main', { className: 'unlock-wrap' }, form)
  }

  const renderBody = (): HTMLElement => {
    const state = store.getState()
    if (state.auth === 'bootstrapping' && !state.status) {
      return el(
        'main',
        { className: 'unlock-wrap' },
        el(
          'div',
          { className: 'unlock-card' },
          el('h1', { className: 'page-title' }, 'Connecting to local controller…'),
          el('p', { className: 'page-subtitle' }, 'Exchanging one-time bootstrap token over loopback.'),
        ),
      )
    }

    if (state.auth !== 'authenticated') {
      return renderUnlockGate()
    }

    const activeNav = state.route === 'wizard' ? 'connection' : state.route

    const sidebar = el(
      'aside',
      { className: 'sidebar' },
      el(
        'nav',
        { attrs: { 'aria-label': 'Primary navigation' } },
        el(
          'ul',
          { className: 'nav-list' },
          ...NAV_ITEMS.map((item) =>
            el(
              'li',
              null,
              el(
                'button',
                {
                  type: 'button',
                  className: 'nav-btn',
                  attrs: activeNav === item.route ? { 'aria-current': 'page' } : undefined,
                  onClick: () => actions.navigate(item.route),
                },
                item.label,
              ),
            ),
          ),
        ),
      ),
    )

    let viewNode: HTMLElement
    switch (state.route) {
      case 'wizard':
        viewNode = renderWizardView(state, actions)
        break
      case 'workspaces':
        viewNode = renderWorkspacesView(state, actions)
        break
      case 'runtimes':
        viewNode = renderRuntimesView(state, actions)
        break
      case 'clients':
        viewNode = renderClientsView(state, actions)
        break
      case 'logs':
        viewNode = renderLogsView(state, actions)
        break
      case 'settings':
        viewNode = renderSettingsView(state, actions)
        break
      case 'connection':
      default:
        viewNode = renderConnectionView(state, actions)
        break
    }

    return el(
      'div',
      { className: 'shell-body' },
      sidebar,
      el('main', { className: 'main-area', id: 'main-content' }, viewNode),
    )
  }

  const render = () => {
    const active = document.activeElement
    const activeId = active instanceof HTMLElement && active.id ? active.id : null
    let selStart: number | null = null
    let selEnd: number | null = null
    if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
      selStart = active.selectionStart
      selEnd = active.selectionEnd
    }

    clear(root)
    root.appendChild(renderHeader())
    root.appendChild(renderBody())

    if (activeId) {
      const restored = document.getElementById(activeId)
      if (restored instanceof HTMLElement) {
        restored.focus()
        if (
          (restored instanceof HTMLInputElement || restored instanceof HTMLTextAreaElement) &&
          selStart !== null &&
          selEnd !== null
        ) {
          try {
            restored.setSelectionRange(selStart, selEnd)
          } catch {
            // Non-selectable input type (e.g., radio/checkbox)
          }
        }
      }
    }
  }

  store.subscribe(render)
  render()

  store.setState({ auth: 'locked', authError: null })
}

const appRoot = document.getElementById('app')
if (appRoot) {
  mountApp(appRoot)
}
