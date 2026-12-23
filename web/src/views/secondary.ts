import { badge, codeRow, copyButton, el, emptyBox, formatTimestamp, noticeBox } from '../dom.js'
import type { AppActions, AppState, ThemePreference } from '../state.js'

export function renderWorkspacesView(state: AppState, actions: AppActions): HTMLElement {
  const data = state.workspaces
  const container = el('div', { className: 'main-inner' })

  container.appendChild(
    el(
      'div',
      { className: 'page-header' },
      el(
        'div',
        null,
        el('h1', { className: 'page-title' }, 'Workspaces'),
        el('p', { className: 'page-subtitle' }, 'Persistent coding workspaces, including archived checkouts.'),
      ),
      el(
        'button',
        { type: 'button', className: 'btn btn-sm', onClick: () => void actions.loadWorkspaces() },
        'Refresh',
      ),
    ),
  )

  if (!data) {
    container.appendChild(el('section', { className: 'panel' }, el('p', null, 'Loading workspaces…')))
    return container
  }

  if (data.notice) {
    container.appendChild(noticeBox('neutral', null, data.notice))
  }

  if (data.workspaces.length === 0) {
    container.appendChild(
      emptyBox(
        'No workspaces yet',
        'Persistent workspaces appear here once an AI client opens a repository through this MCP server.',
      ),
    )
    return container
  }

  container.appendChild(
    el(
      'section',
      { className: 'panel' },
      el(
        'div',
        { className: 'item-list' },
        ...data.workspaces.map((ws) =>
          el(
            'div',
            { className: 'item-row' },
            el(
              'div',
              { className: 'item-main' },
              el(
                'div',
                { className: 'item-title' },
                el('span', null, ws.task || ws.repo),
                ws.group ? badge(ws.group, 'neutral') : null,
                ws.archivedAt ? badge('Archived', 'neutral') : null,
                badge(ws.status, ws.status === 'running' ? 'info' : 'neutral'),
                badge(ws.runtime, 'neutral'),
              ),
              el('div', { className: 'item-detail mono' }, `${ws.repo} · ${ws.id} · ${ws.branch}`),
              ws.updatedAt ? el('div', { className: 'form-hint' }, `Updated ${formatTimestamp(ws.updatedAt)}`) : null,
            ),
          ),
        ),
      ),
    ),
  )

  return container
}

export function renderRuntimesView(state: AppState, actions: AppActions): HTMLElement {
  const data = state.runtimes
  const container = el('div', { className: 'main-inner' })

  container.appendChild(
    el(
      'div',
      { className: 'page-header' },
      el(
        'div',
        null,
        el('h1', { className: 'page-title' }, 'Runtimes'),
        el('p', { className: 'page-subtitle' }, 'Detected agent runtimes, installation state, and effective isolation.'),
      ),
      el(
        'button',
        { type: 'button', className: 'btn btn-sm', onClick: () => void actions.loadRuntimes() },
        'Refresh',
      ),
    ),
  )

  if (!data) {
    container.appendChild(el('section', { className: 'panel' }, el('p', null, 'Loading runtimes…')))
    return container
  }

  container.appendChild(
    el(
      'section',
      { className: 'panel' },
      el(
        'dl',
        { className: 'kv-list' },
        el('dt', null, 'Default Runtime'),
        el('dd', { className: 'mono' }, data.defaultRuntime),
        el('dt', null, 'Enabled Runtimes'),
        el('dd', { className: 'mono' }, data.enabledRuntimes.join(', ') || 'None'),
      ),
      data.runtimes.length > 0
        ? el(
            'div',
            { className: 'item-list' },
            ...data.runtimes.map((rt) =>
              el(
                'div',
                { className: 'item-row' },
                el(
                  'div',
                  { className: 'item-main' },
                  el(
                    'div',
                    { className: 'item-title' },
                    el('span', null, rt.label),
                    rt.isDefault ? badge('Default', 'info') : null,
                    badge(rt.enabled ? 'Enabled' : 'Disabled', rt.enabled ? 'info' : 'neutral'),
                    badge(rt.installed ? 'Installed' : 'Not installed', rt.installed ? 'neutral' : 'warn'),
                    !rt.allowed ? badge('Blocked', 'danger') : null,
                  ),
                  el(
                    'div',
                    { className: 'item-detail' },
                    `Isolation: ${rt.effectiveIsolation}${rt.version ? ` · Version: ${rt.version}` : ''}`,
                  ),
                  rt.reason ? el('div', { className: 'form-hint' }, rt.reason) : null,
                ),
              ),
            ),
          )
        : emptyBox('No runtimes reported', 'No runtime entries were returned by the local controller.'),
    ),
  )

  return container
}

export function renderClientsView(state: AppState, actions: AppActions): HTMLElement {
  const data = state.clients
  const container = el('div', { className: 'main-inner' })

  container.appendChild(
    el(
      'div',
      { className: 'page-header' },
      el(
        'div',
        null,
        el('h1', { className: 'page-title' }, 'Clients'),
        el('p', { className: 'page-subtitle' }, 'Registered manual OAuth clients. Secrets remain masked until explicitly revealed.'),
      ),
      el(
        'button',
        { type: 'button', className: 'btn btn-sm', onClick: () => void actions.loadClients() },
        'Refresh',
      ),
    ),
  )

  if (!data) {
    container.appendChild(el('section', { className: 'panel' }, el('p', null, 'Loading OAuth clients…')))
    return container
  }

  if (data.notice) {
    container.appendChild(noticeBox('neutral', null, data.notice))
  }

  if (data.clients.length === 0) {
    container.appendChild(
      emptyBox(
        'No OAuth clients registered',
        'Run "rcm client add --preset gemini" or complete the Setup Wizard to register an OAuth client.',
      ),
    )
    return container
  }

  container.appendChild(
    el(
      'section',
      { className: 'panel' },
      el(
        'div',
        { className: 'item-list' },
        ...data.clients.map((client) => {
          const revealed = state.revealedSecrets[client.clientId]
          const revealErr = state.revealErrors[client.clientId]
          const isRevealing = state.revealingClientId === client.clientId

          return el(
            'div',
            { className: 'item-row' },
            el(
              'div',
              { className: 'item-main' },
              el(
                'div',
                { className: 'item-title' },
                el('span', null, client.clientName),
                badge(client.handshake, client.handshake === 'tools-listed' ? 'info' : client.handshake === 'historical' ? 'warn' : 'neutral'),
              ),
              el(
                'dl',
                { className: 'kv-list' },
                el('dt', null, 'Client ID'),
                el('dd', null, el('code', { className: 'mono' }, client.clientId), copyButton(client.clientId, 'Copy ID')),
                el('dt', null, 'Redirect URI'),
                el('dd', { className: 'mono' }, client.redirectUri),
                el('dt', null, 'Created'),
                el('dd', null, formatTimestamp(client.createdAt)),
                el('dt', null, 'Last Seen'),
                el('dd', null, formatTimestamp(client.lastSeenAt)),
                client.access ? el('dt', null, 'Access') : null,
                client.access ? el('dd', null,
                  badge(client.access === 'read-only' ? 'Read only' : 'Development', 'neutral'),
                  client.accessEditable ? el('button', { type: 'button', className: 'btn btn-sm',
                    onClick: e => {
                      (e.currentTarget as HTMLButtonElement).disabled = true
                      void actions.setClientAccess(client.clientId, client.access === 'read-only' ? 'development' : 'read-only')
                    } }, client.access === 'read-only' ? 'Allow development' : 'Make read only') : null,
                ) : null,
                el('dt', null, 'Client Secret'),
                el(
                  'dd',
                  null,
                  revealed
                    ? el('code', { className: 'mono' }, revealed.clientSecret)
                    : el('code', { className: 'mono' }, '••••••••••••••••••••••••'),
                  revealed
                    ? el(
                        'div',
                        { className: 'btn-row' },
                        copyButton(revealed.clientSecret, 'Copy Secret'),
                        el(
                          'button',
                          {
                            type: 'button',
                            className: 'btn btn-sm',
                            onClick: () => actions.hideClientSecret(client.clientId),
                          },
                          'Hide',
                        ),
                      )
                    : el(
                        'button',
                        {
                          type: 'button',
                          className: 'btn btn-sm',
                          disabled: isRevealing || !client.hasRevealableSecret,
                          onClick: () => void actions.revealClientSecret(client.clientId),
                        },
                        isRevealing ? 'Revealing…' : client.hasRevealableSecret ? 'Reveal Secret' : 'Unavailable',
                      ),
                ),
              ),
              revealed?.warning ? noticeBox('warn', null, revealed.warning) : null,
              revealErr ? noticeBox('danger', 'Reveal failed', revealErr) : null,
            ),
          )
        }),
      ),
    ),
  )

  return container
}

export function renderLogsView(state: AppState, actions: AppActions): HTMLElement {
  const data = state.logs
  const container = el('div', { className: 'main-inner' })

  const lineSelect = el(
    'select',
    {
      className: 'select',
      attrs: { 'aria-label': 'Log line count' },
      value: String(state.logLines),
      onChange: (e) => {
        const next = Number((e.target as HTMLSelectElement).value) || 50
        void actions.loadLogs(next)
      },
    },
    el('option', { value: '25' }, 'Last 25 lines'),
    el('option', { value: '50' }, 'Last 50 lines'),
    el('option', { value: '100' }, 'Last 100 lines'),
    el('option', { value: '200' }, 'Last 200 lines'),
  )

  container.appendChild(
    el(
      'div',
      { className: 'page-header' },
      el(
        'div',
        null,
        el('h1', { className: 'page-title' }, 'Logs'),
        el('p', { className: 'page-subtitle' }, 'Bounded, redacted service logs from this host.'),
      ),
      el(
        'div',
        { className: 'btn-row' },
        lineSelect,
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn-sm',
            disabled: state.refreshingLogs,
            onClick: () => void actions.loadLogs(state.logLines),
          },
          state.refreshingLogs ? 'Refreshing…' : 'Refresh',
        ),
      ),
    ),
  )

  if (!data) {
    container.appendChild(el('section', { className: 'panel' }, el('p', null, 'Loading logs…')))
    return container
  }

  if (data.notice) {
    container.appendChild(noticeBox('neutral', null, data.notice))
  }

  container.appendChild(
    el(
      'section',
      { className: 'panel' },
      el(
        'div',
        { className: 'panel-header' },
        el('span', { className: 'section-subtitle mono' }, `Source: ${data.source}`),
        data.truncated ? badge('Truncated', 'warn') : badge(`${data.entries.length} lines`, 'neutral'),
      ),
      data.entries.length > 0
        ? el(
            'div',
            { className: 'log-viewer', role: 'log' },
            ...data.entries.map((entry) => {
              const lvl = (entry.level ?? 'info').toLowerCase()
              const lvlCls = lvl === 'error' ? ' log-lvl-error' : lvl === 'warn' ? ' log-lvl-warn' : ''
              return el(
                'div',
                { className: `log-line${lvlCls}` },
                entry.timestamp ? el('span', { className: 'log-ts' }, entry.timestamp) : null,
                el('span', null, entry.message),
              )
            }),
          )
        : emptyBox('No log entries available', 'No recent log output was returned from the local service.'),
    ),
  )

  return container
}

export function renderSettingsView(state: AppState, actions: AppActions): HTMLElement {
  const status = state.status
  const caps = state.capabilities
  const container = el('div', { className: 'main-inner' })

  const themeOptions: ReadonlyArray<{ id: ThemePreference; label: string }> = [
    { id: 'system', label: 'System' },
    { id: 'light', label: 'Light' },
    { id: 'dark', label: 'Dark' },
  ]

  container.appendChild(
    el(
      'div',
      { className: 'page-header' },
      el(
        'div',
        null,
        el('h1', { className: 'page-title' }, 'Settings'),
        el('p', { className: 'page-subtitle' }, 'Read-only host summary, interface theme, and CLI management reference.'),
      ),
    ),
  )

  container.appendChild(
    el(
      'section',
      { className: 'panel' },
      el('h2', { className: 'section-title' }, 'Host & Profile'),
      el(
        'dl',
        { className: 'kv-list' },
        el('dt', null, 'Mode'),
        el('dd', null, badge(status?.mode ?? caps?.mode ?? 'real', status?.mode === 'fixture' ? 'warn' : 'info')),
        el('dt', null, 'Version'),
        el('dd', { className: 'mono' }, status?.version ?? caps?.version ?? '—'),
        el('dt', null, 'Profile'),
        el('dd', { className: 'mono' }, status?.profile ?? '—'),
        el('dt', null, 'Platform'),
        el('dd', null, caps ? `${caps.distroLabel} (${caps.platform} / ${caps.arch})` : '—'),
        el('dt', null, 'Security Mode'),
        el(
          'dd',
          null,
          badge(
            status?.securityMode === 'full-access'
              ? 'Full Access'
              : status?.securityMode === 'sandboxed'
                ? 'Sandboxed'
                : 'Unknown',
            status?.securityMode === 'full-access' ? 'danger' : 'info',
          ),
        ),
      ),
    ),
  )

  container.appendChild(
    el(
      'section',
      { className: 'panel' },
      el('h2', { className: 'section-title' }, 'Appearance'),
      el('p', { className: 'section-subtitle' }, 'Follows your OS color scheme by default. Theme preference is stored locally in this browser.'),
      el(
        'div',
        { className: 'theme-toggle', role: 'group', attrs: { 'aria-label': 'Theme preference' } },
        ...themeOptions.map((opt) =>
          el(
            'button',
            {
              type: 'button',
              className: 'theme-btn',
              attrs: { 'aria-pressed': state.theme === opt.id ? 'true' : 'false' },
              onClick: () => actions.setTheme(opt.id),
            },
            opt.label,
          ),
        ),
      ),
    ),
  )

  container.appendChild(
    el(
      'section',
      { className: 'panel' },
      el('h2', { className: 'section-title' }, 'CLI Management Reference'),
      el('p', { className: 'section-subtitle' }, 'All configuration and lifecycle operations remain accessible from the terminal.'),
      codeRow('rcm status'),
      codeRow('rcm doctor'),
      codeRow('rcm connect'),
      codeRow('rcm client list'),
      codeRow('rcm ui --no-open'),
    ),
  )

  return container
}
