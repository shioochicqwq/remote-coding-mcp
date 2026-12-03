import type { DiagnosticCheckDto, LocalServiceState, StatusDto, TunnelState } from '../api.js'
import { badge, copyButton, el, emptyBox, formatTimestamp, noticeBox, type BadgeTone } from '../dom.js'
import type { AppActions, AppState } from '../state.js'

function serviceTone(state: LocalServiceState): BadgeTone {
  if (state === 'running') return 'info'
  if (state === 'error') return 'danger'
  if (state === 'starting' || state === 'stopping') return 'warn'
  return 'neutral'
}

function tunnelTone(state: TunnelState): BadgeTone {
  if (state === 'ready') return 'info'
  if (state === 'error') return 'danger'
  if (state === 'allocating' || state === 'verifying' || state === 'reconnecting') return 'warn'
  return 'neutral'
}

function diagnosticTone(status: DiagnosticCheckDto['status']): BadgeTone {
  if (status === 'PASS') return 'info'
  if (status === 'WARN') return 'warn'
  return 'danger'
}

function providerLabel(status: StatusDto, state: AppState): string {
  const id = status.endpoint.provider
  if (!id || id === 'unknown') return 'Unknown provider'
  const match = state.capabilities?.providers.find((p) => p.id === id)
  return match ? match.name : id
}

function isConfigured(status: StatusDto): boolean {
  return Boolean(
    status.endpoint.url ||
      status.repoPolicy.configured ||
      status.localService === 'running' ||
      status.tunnel === 'ready',
  )
}

function renderStatusReadout(status: StatusDto): HTMLElement {
  const milestones = status.milestones

  const milestoneCell = (label: string, timestamp: string | null, historical = milestones.isHistorical) => {
    const achieved = Boolean(timestamp)
    return el(
      'div',
      { className: 'status-cell' },
      el('div', { className: 'status-label' }, label),
      el(
        'div',
        { className: 'status-value' },
        badge(achieved ? 'Observed' : 'Not yet', achieved ? (historical ? 'warn' : 'info') : 'neutral'),
        achieved && historical ? badge('Historical', 'warn') : null,
      ),
      el('div', { className: 'status-meta' }, achieved ? formatTimestamp(timestamp) : 'Waiting for client'),
    )
  }

  const reachableText =
    status.endpoint.reachable === true
      ? 'Reachable'
      : status.endpoint.reachable === false
        ? 'Not reachable'
        : 'Unknown'
  const reachableTone: BadgeTone =
    status.endpoint.reachable === true ? 'info' : status.endpoint.reachable === false ? 'warn' : 'neutral'

  return el(
    'div',
    { className: 'status-grid', attrs: { 'aria-label': 'Connection state dimensions' } },
    el(
      'div',
      { className: 'status-cell' },
      el('div', { className: 'status-label' }, 'Local Service'),
      el('div', { className: 'status-value' }, badge(status.localService, serviceTone(status.localService))),
      el('div', { className: 'status-meta' }, `Profile: ${status.profile}`),
    ),
    el(
      'div',
      { className: 'status-cell' },
      el('div', { className: 'status-label' }, 'Tunnel'),
      el('div', { className: 'status-value' }, badge(status.tunnel, tunnelTone(status.tunnel))),
      el(
        'div',
        { className: 'status-meta' },
        status.endpoint.temporary === true
          ? 'Temporary address'
          : status.endpoint.temporary === false
            ? 'Stable address'
            : 'No tunnel active',
      ),
    ),
    el(
      'div',
      { className: 'status-cell' },
      el('div', { className: 'status-label' }, 'Public Reachable'),
      el('div', { className: 'status-value' }, badge(reachableText, reachableTone)),
      el('div', { className: 'status-meta' }, status.endpoint.url ? 'HTTPS endpoint' : 'No public endpoint'),
    ),
    milestoneCell('OAuth Authorized', milestones.oauthAuthorizedAt, milestones.historical?.oauth),
    milestoneCell('MCP Initialized', milestones.mcpInitializedAt, milestones.historical?.initialize),
    milestoneCell('Tools Listed', milestones.toolsListedAt, milestones.historical?.tools),
  )
}

function renderSecurityPolicy(status: StatusDto): HTMLElement {
  const isFullAccess = status.securityMode === 'full-access'
  const securityLabel =
    status.securityMode === 'sandboxed'
      ? 'Sandboxed'
      : isFullAccess
        ? 'Full Access'
        : 'Unknown'

  const repoDisplay = !status.repoPolicy.configured
    ? 'Not configured'
    : status.repoPolicy.wildcard
      ? '* (all accessible repositories)'
      : status.repoPolicy.repos.join(', ')

  const githubAuthLabel: Record<StatusDto['githubAuth']['source'], string> = {
    stored: 'Stored credential file (not shown)',
    environment: 'Environment variable (not shown)',
    gh: 'GitHub CLI (gh auth)',
    none: 'Not configured',
    unknown: 'Unknown',
  }

  return el(
    'section',
    { className: 'panel' },
    el(
      'div',
      { className: 'panel-header' },
      el(
        'div',
        null,
        el('h2', { className: 'section-title' }, 'Security & Policy'),
        el('p', { className: 'section-subtitle' }, 'Isolation mode, repository allowlist, and GitHub auth source. No secrets are displayed here.'),
      ),
    ),
    isFullAccess
      ? noticeBox(
          'danger',
          'Full Access (unsandboxed) mode',
          'Commands run directly as the host user without kernel sandbox isolation. Only enable this on hosts where you accept direct filesystem and process access.',
        )
      : null,
    status.repoPolicy.wildcard
      ? noticeBox(
          'warn',
          'Wildcard repository policy (*)',
          'All repositories accessible to the configured GitHub credential are allowed. Restrict to specific owner/repo entries when possible.',
        )
      : null,
    el(
      'dl',
      { className: 'kv-list' },
      el('dt', null, 'Execution Mode'),
      el('dd', null, badge(securityLabel, isFullAccess ? 'danger' : status.securityMode === 'sandboxed' ? 'info' : 'neutral')),
      el('dt', null, 'Repository Policy'),
      el('dd', { className: 'mono' }, repoDisplay),
      el('dt', null, 'GitHub Auth Source'),
      el(
        'dd',
        null,
        badge(status.githubAuth.configured ? 'Configured' : 'Missing', status.githubAuth.configured ? 'info' : 'warn'),
        el('span', null, githubAuthLabel[status.githubAuth.source]),
      ),
    ),
  )
}

function renderDiagnostics(state: AppState, actions: AppActions): HTMLElement {
  const diag = state.diagnostics
  const refreshBtn = el(
    'button',
    {
      type: 'button',
      className: 'btn btn-sm',
      disabled: state.refreshingDiagnostics || state.capabilities?.operations.diagnosticsRefresh !== true,
      onClick: () => void actions.refreshDiagnostics(true),
    },
    state.refreshingDiagnostics ? 'Refreshing…' : 'Refresh',
  )

  return el(
    'section',
    { className: 'panel' },
    el(
      'div',
      { className: 'panel-header' },
      el(
        'div',
        null,
        el('h2', { className: 'section-title' }, 'Diagnostics'),
        el(
          'p',
          { className: 'section-subtitle' },
          diag ? `Last checked ${formatTimestamp(diag.checkedAt)}` : 'Host readiness checks',
        ),
      ),
      el(
        'div',
        { className: 'btn-row' },
        refreshBtn,
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn-sm',
            onClick: () => actions.openWizard(2),
          },
          'Reconnect / Wizard',
        ),
      ),
    ),
    diag?.notice ? noticeBox('neutral', null, diag.notice) : null,
    diag && diag.checks.length > 0
      ? el(
          'div',
          { className: 'item-list' },
          ...diag.checks.map((chk) =>
            el(
              'div',
              { className: 'item-row' },
              el(
                'div',
                { className: 'item-main' },
                el('div', { className: 'item-title' }, badge(chk.status, diagnosticTone(chk.status)), el('span', null, chk.label)),
                el('div', { className: 'item-detail' }, chk.detail),
                chk.hint ? el('div', { className: 'form-hint' }, `Hint: ${chk.hint}`) : null,
              ),
            ),
          ),
        )
      : el('p', { className: 'section-subtitle' }, 'No diagnostic checks loaded yet.'),
  )
}

export function renderConnectionView(state: AppState, actions: AppActions): HTMLElement {
  const status = state.status
  const container = el('div', { className: 'main-inner' })

  if (!status) {
    container.appendChild(
      el(
        'section',
        { className: 'panel' },
        el('h1', { className: 'page-title' }, 'Connection'),
        el('p', { className: 'page-subtitle' }, 'Loading local service status…'),
      ),
    )
    return container
  }

  const configured = isConfigured(status)

  container.appendChild(
    el(
      'div',
      { className: 'page-header' },
      el(
        'div',
        null,
        el('h1', { className: 'page-title' }, 'Connection'),
        el('p', { className: 'page-subtitle' }, 'Manage how your AI client connects to this computer.'),
      ),
      el(
        'div',
        { className: 'btn-row' },
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn-sm',
            onClick: () => void actions.refreshStatus(),
          },
          'Refresh Status',
        ),
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn-primary btn-sm',
            onClick: () => actions.openWizard(configured ? 2 : 1),
          },
          configured ? 'Setup Wizard' : 'Connect',
        ),
      ),
    ),
  )

  if (state.actionError) {
    container.appendChild(noticeBox('danger', 'Action failed', state.actionError))
  }

  if (status.error) {
    container.appendChild(noticeBox('danger', 'Service error', status.error))
  }

  if (!configured) {
    container.appendChild(
      emptyBox(
        'Connect your AI client to this computer.',
        'Start the guided setup wizard to inspect dependencies, choose a tunnel method, set your repository allowlist, and pair an OAuth client.',
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn-primary',
            onClick: () => actions.openWizard(1),
          },
          'Connect',
        ),
      ),
    )
  } else {
    const endpointUrl = status.endpoint.url
    const mcpUrl = endpointUrl ? `${endpointUrl.replace(/\/+$/, '')}/mcp` : null
    const canStop = Boolean(state.capabilities?.operations.stop) && (status.mode === 'fixture' ? status.localService === 'running' : status.managedConnection === true && status.localService !== 'stopping')

    const endpointPanel = el(
      'section',
      { className: 'panel' },
      el(
        'div',
        { className: 'panel-header' },
        el(
          'div',
          null,
          el('h2', { className: 'section-title' }, 'MCP Endpoint'),
          el(
            'div',
            { className: 'btn-row' },
            el('span', { className: 'section-subtitle' }, providerLabel(status, state)),
            status.endpoint.temporary === true
              ? badge('Temporary', 'warn')
              : status.endpoint.temporary === false
                ? badge('Stable', 'info')
                : null,
          ),
        ),
        el(
          'div',
          { className: 'btn-row' },
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-sm',
              onClick: () => actions.openWizard(5),
            },
            'Pair Client',
          ),
          canStop
            ? el(
                'button',
                {
                  type: 'button',
                  className: 'btn btn-danger btn-sm',
                  disabled: state.stoppingConnection,
                  onClick: () => actions.requestStopToggle(!state.stopConfirmOpen),
                },
                state.stoppingConnection ? 'Stopping…' : 'Stop',
              )
            : null,
        ),
      ),
      mcpUrl
        ? el(
            'div',
            { className: 'endpoint-bar' },
            el('span', { className: 'endpoint-url' }, mcpUrl),
            copyButton(mcpUrl, 'Copy MCP URL'),
          )
        : noticeBox('neutral', null, 'No active public endpoint URL yet. Run the Setup Wizard to start a tunnel.'),
      state.stopConfirmOpen
        ? el(
            'div',
            { className: 'notice notice-warn', role: 'alert' },
            el('div', { className: 'notice-title' }, 'Stop current connection?'),
            el('div', null, 'This stops the local service and active tunnel. Clients will not be able to reach this host until started again.'),
            el(
              'div',
              { className: 'btn-row' },
              el(
                'button',
                {
                  type: 'button',
                  className: 'btn btn-danger btn-sm',
                  disabled: state.stoppingConnection,
                  onClick: () => void actions.confirmStopConnection(),
                },
                'Confirm Stop',
              ),
              el(
                'button',
                {
                  type: 'button',
                  className: 'btn btn-sm',
                  onClick: () => actions.requestStopToggle(false),
                },
                'Cancel',
              ),
            ),
          )
        : null,
      status.milestones.isHistorical
        ? noticeBox(
            'warn',
            'Historical handshake telemetry',
            'The OAuth/MCP timestamps below are from a previous session and have not been observed on the current live connection yet.',
          )
        : null,
      renderStatusReadout(status),
    )

    container.appendChild(endpointPanel)
  }

  container.appendChild(renderSecurityPolicy(status))
  container.appendChild(renderDiagnostics(state, actions))

  return container
}
