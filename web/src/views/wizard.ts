import type { ProviderCatalogEntry, ProviderGroup } from '../api.js'
import { badge, codeRow, copyButton, el, formatTimestamp, noticeBox, type BadgeTone } from '../dom.js'
import type { AppActions, AppState, WizardStep } from '../state.js'

const STEP_LABELS: ReadonlyArray<{ step: WizardStep; label: string }> = [
  { step: 1, label: 'Environment' },
  { step: 2, label: 'Connect Method' },
  { step: 3, label: 'GitHub & Repos' },
  { step: 4, label: 'Prepare & Start' },
  { step: 5, label: 'Pair Client' },
  { step: 6, label: 'Done' },
]

function renderStepper(current: WizardStep, actions: AppActions): HTMLElement {
  return el(
    'nav',
    { attrs: { 'aria-label': 'Setup wizard steps' } },
    el(
      'ol',
      { className: 'wizard-steps' },
      ...STEP_LABELS.map(({ step, label }) => {
        const isCurrent = step === current
        return el(
          'li',
          null,
          el(
            'button',
            {
              type: 'button',
              className: 'wizard-step-btn',
              attrs: isCurrent ? { 'aria-current': 'step' } : undefined,
              onClick: () => {
                actions.updateWizard({ step })
                if (step === 4) {
                  void actions.runWizardPlan()
                }
                if (step === 5) {
                  void actions.loadClients()
                  void actions.refreshStatus()
                }
              },
            },
            el('span', { className: 'wizard-step-num' }, String(step)),
            el('span', null, label),
          ),
        )
      }),
    ),
  )
}

function renderStep1Environment(state: AppState, actions: AppActions): HTMLElement {
  const caps = state.capabilities
  if (!caps) {
    return el('section', { className: 'panel' }, el('p', null, 'Loading environment capabilities…'))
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
        el('h2', { className: 'section-title' }, 'Step 1 — Environment'),
        el('p', { className: 'section-subtitle' }, 'Host platform, sandbox capability, and required local dependencies.'),
      ),
    ),
    caps.isRoot
      ? noticeBox(
          'warn',
          'Running as root',
          'Browser auto-open is disabled when running as root. Paste the one-time unlock token manually or run under a non-root operator account.',
        )
      : null,
    ...caps.platformNotices.map((msg) => noticeBox('info', null, msg)),
    el(
      'dl',
      { className: 'kv-list' },
      el('dt', null, 'Operating System'),
      el('dd', null, `${caps.distroLabel} (${caps.platform} / ${caps.arch})`),
      el('dt', null, 'Package Manager'),
      el('dd', { className: 'mono' }, caps.packageManager),
      el('dt', null, 'Kernel Sandbox'),
      el(
        'dd',
        null,
        badge(caps.supportsSandbox ? 'Supported' : 'Not supported', caps.supportsSandbox ? 'info' : 'warn'),
        el('span', { className: 'section-subtitle' }, caps.supportsSandbox ? 'bubblewrap isolation available' : 'Full Access mode required on this host'),
      ),
      el('dt', null, 'Native OAuth'),
      el(
        'dd',
        null,
        badge(caps.supportsNativeOAuth ? 'Available' : 'Blocked', caps.supportsNativeOAuth ? 'info' : 'danger'),
      ),
    ),
    el('h3', { className: 'section-title' }, 'Dependencies'),
    el(
      'div',
      { className: 'item-list' },
      ...caps.dependencies.map((dep) =>
        el(
          'div',
          { className: 'item-row' },
          el(
            'div',
            { className: 'item-main' },
            el(
              'div',
              { className: 'item-title' },
              badge(dep.installed ? 'Installed' : 'Missing', dep.installed ? 'info' : 'warn'),
              el('span', null, dep.label),
              dep.required ? el('span', { className: 'form-hint' }, `(${dep.required})`) : null,
            ),
            dep.version
              ? el('div', { className: 'item-detail mono' }, dep.version)
              : el('div', { className: 'item-detail' }, 'Not detected on PATH'),
            !dep.installed && dep.installHint ? codeRow(dep.installHint, 'Copy install') : null,
          ),
        ),
      ),
    ),
    el(
      'div',
      { className: 'wizard-footer' },
      el(
        'button',
        { type: 'button', className: 'btn', onClick: () => actions.navigate('connection') },
        'Cancel',
      ),
      el(
        'button',
        {
          type: 'button',
          className: 'btn btn-primary',
          onClick: () => actions.updateWizard({ step: 2 }),
        },
        'Continue to Connect Method',
      ),
    ),
  )
}

function renderProviderCard(
  provider: ProviderCatalogEntry,
  selectedId: string,
  actions: AppActions,
): HTMLElement {
  const isSelected = provider.id === selectedId
  const isUnavailable = provider.availability === 'unavailable'
  const isDemoOnly = provider.availability === 'demo_only'

  const availabilityBadge = isUnavailable
    ? badge('Unavailable', 'danger')
    : isDemoOnly
      ? badge('Demo simulation', 'warn')
      : badge('Available', 'info')

  const radio = el('input', {
    type: 'radio',
    name: 'wizard-provider',
    value: provider.id,
    checked: isSelected,
    disabled: isUnavailable,
    onChange: () => {
      if (!isUnavailable) {
        actions.updateWizard({ provider: provider.id, plan: null, planError: null })
      }
    },
  })

  return el(
    'label',
    {
      className: `radio-card${isSelected ? ' selected' : ''}${isUnavailable ? ' disabled' : ''}`,
    },
    radio,
    el(
      'div',
      { className: 'item-main' },
      el(
        'div',
        { className: 'item-title' },
        el('span', null, provider.name),
        provider.recommended ? badge('Recommended', 'info') : null,
        badge(provider.temporary ? 'Temporary' : 'Stable', provider.temporary ? 'warn' : 'neutral'),
        availabilityBadge,
      ),
      el('div', { className: 'item-detail' }, provider.summary),
      provider.prerequisites.length > 0
        ? el(
            'ul',
            { className: 'provider-meta-list' },
            ...provider.prerequisites.map((item) => el('li', null, `Prerequisite: ${item}`)),
          )
        : null,
      provider.tradeoffs.length > 0
        ? el(
            'ul',
            { className: 'provider-meta-list' },
            ...provider.tradeoffs.map((item) => el('li', null, `Trade-off: ${item}`)),
          )
        : null,
      isUnavailable && provider.unavailableReason
        ? noticeBox('warn', 'Unavailable in this WebUI', provider.unavailableReason)
        : null,
      isUnavailable && provider.cliFallback ? codeRow(provider.cliFallback, 'Copy CLI') : null,
    ),
  )
}

function renderStep2ConnectMethod(state: AppState, actions: AppActions): HTMLElement {
  const caps = state.capabilities
  const wiz = state.wizard
  if (!caps) {
    return el('section', { className: 'panel' }, el('p', null, 'Loading tunnel providers…'))
  }

  const groups: ReadonlyArray<{ group: ProviderGroup; heading: string; note: string }> = [
    {
      group: 'temporary',
      heading: 'Try without an account',
      note: 'Fastest way to test. Temporary hosts change across restarts, which requires re-binding your client when the origin changes.',
    },
    {
      group: 'stable',
      heading: 'Keep the same address',
      note: 'Recommended for daily Gemini Tasks and recurring workflows so your OAuth redirect and MCP URL remain fixed.',
    },
    {
      group: 'advanced',
      heading: 'Advanced',
      note: 'Bring your own pre-existing TLS reverse proxy and public HTTPS domain.',
    },
  ]

  const selectedProvider = caps.providers.find((p) => p.id === wiz.provider)
  const canContinue =
    Boolean(selectedProvider) &&
    selectedProvider?.availability !== 'unavailable' &&
    (wiz.provider !== 'custom' || wiz.customUrl.trim().length > 0)

  return el(
    'section',
    { className: 'panel' },
    el(
      'div',
      { className: 'panel-header' },
      el(
        'div',
        null,
        el('h2', { className: 'section-title' }, 'Step 2 — Connect Method'),
        el('p', { className: 'section-subtitle' }, 'Choose how your AI client reaches this computer over HTTPS.'),
      ),
    ),
    ...groups.map(({ group, heading, note }) => {
      const entries = caps.providers.filter((p) => p.group === group)
      if (entries.length === 0) return null
      return el(
        'div',
        { className: 'provider-group' },
        el(
          'div',
          { className: 'provider-group-heading' },
          el('h3', { className: 'section-title' }, heading),
        ),
        el('p', { className: 'section-subtitle' }, note),
        el(
          'div',
          { className: 'radio-card-list' },
          ...entries.map((entry) => renderProviderCard(entry, wiz.provider, actions)),
        ),
      )
    }),
    wiz.provider === 'custom'
      ? el(
          'div',
          { className: 'form-group' },
          el('label', { className: 'form-label', htmlFor: 'wizard-custom-url' }, 'Public HTTPS Origin'),
          el('input', {
            id: 'wizard-custom-url',
            type: 'url',
            className: 'input mono',
            placeholder: 'https://rcm.example.com',
            value: wiz.customUrl,
            onInput: (e) => {
              actions.updateWizard({
                customUrl: (e.target as HTMLInputElement).value,
                plan: null,
              })
            },
          }),
          el('div', { className: 'form-hint' }, 'Must be an HTTPS origin routed by your reverse proxy to the local RCM service.'),
        )
      : null,
    el(
      'div',
      { className: 'wizard-footer' },
      el(
        'button',
        { type: 'button', className: 'btn', onClick: () => actions.updateWizard({ step: 1 }) },
        'Back',
      ),
      el(
        'button',
        {
          type: 'button',
          className: 'btn btn-primary',
          disabled: !canContinue,
          onClick: () => actions.updateWizard({ step: 3 }),
        },
        'Continue to GitHub & Repos',
      ),
    ),
  )
}

function renderStep3GitHubRepos(state: AppState, actions: AppActions): HTMLElement {
  const status = state.status
  const caps = state.capabilities
  const wiz = state.wizard

  const githubAuthText = !status
    ? 'Checking…'
    : status.githubAuth.configured
      ? `Detected via ${status.githubAuth.source}`
      : 'Not detected (configure with gh auth login or rcm auth before running real jobs)'

  return el(
    'section',
    { className: 'panel' },
    el(
      'div',
      { className: 'panel-header' },
      el(
        'div',
        null,
        el('h2', { className: 'section-title' }, 'Step 3 — GitHub & Repositories'),
        el('p', { className: 'section-subtitle' }, 'Set which GitHub repositories this host may access and choose the execution isolation mode.'),
      ),
    ),
    el(
      'div',
      { className: 'panel-subtle' },
      el('div', { className: 'item-title' }, el('span', null, 'GitHub Authentication'), badge(status?.githubAuth.configured ? 'Detected' : 'Missing', status?.githubAuth.configured ? 'info' : 'warn')),
      el('div', { className: 'item-detail' }, githubAuthText),
      el('div', { className: 'form-hint' }, 'GitHub tokens are never stored in browser storage or returned to the UI.'),
    ),
    el(
      'div',
      { className: 'form-group' },
      el('div', { className: 'form-label' }, 'Repository Policy'),
      el(
        'div',
        { className: 'radio-card-list' },
        el(
          'label',
          { className: `radio-card${!wiz.wildcardMode ? ' selected' : ''}` },
          el('input', {
            type: 'radio',
            name: 'repo-policy-mode',
            checked: !wiz.wildcardMode,
            onChange: () => actions.updateWizard({ wildcardMode: false, plan: null }),
          }),
          el(
            'div',
            { className: 'item-main' },
            el('div', { className: 'item-title' }, 'Exact repository allowlist (recommended)'),
            el('div', { className: 'item-detail' }, 'Restrict workspaces to specific owner/repo entries.'),
          ),
        ),
        el(
          'label',
          { className: `radio-card${wiz.wildcardMode ? ' selected' : ''}` },
          el('input', {
            type: 'radio',
            name: 'repo-policy-mode',
            checked: wiz.wildcardMode,
            onChange: () => actions.updateWizard({ wildcardMode: true, plan: null }),
          }),
          el(
            'div',
            { className: 'item-main' },
            el('div', { className: 'item-title' }, 'All accessible repositories (*)', badge('Broad access', 'warn')),
            el('div', { className: 'item-detail' }, 'Allows any repository visible to the host GitHub credential.'),
          ),
        ),
      ),
    ),
    !wiz.wildcardMode
      ? el(
          'div',
          { className: 'form-group' },
          el('label', { className: 'form-label', htmlFor: 'wizard-repos-input' }, 'Allowed Repositories (owner/repo)'),
          el('textarea', {
            id: 'wizard-repos-input',
            className: 'textarea mono',
            placeholder: 'octocat/hello-world, owner/second-repo',
            value: wiz.repos,
            onInput: (e) => actions.updateWizard({ repos: (e.target as HTMLTextAreaElement).value, plan: null }),
          }),
          el('div', { className: 'form-hint' }, 'Separate multiple repositories with commas or new lines.'),
        )
      : noticeBox(
          'warn',
          'Wildcard repository access selected',
          'Using * grants this MCP host access to every repository your GitHub credential can read or push to.',
        ),
    el(
      'div',
      { className: 'form-group' },
      el('div', { className: 'form-label' }, 'Execution Security Mode'),
      el(
        'div',
        { className: 'radio-card-list' },
        el(
          'label',
          { className: `radio-card${wiz.securityMode === 'sandboxed' ? ' selected' : ''}${caps && !caps.supportsSandbox ? ' disabled' : ''}` },
          el('input', {
            type: 'radio',
            name: 'security-mode',
            checked: wiz.securityMode === 'sandboxed',
            disabled: Boolean(caps && !caps.supportsSandbox),
            onChange: () => actions.updateWizard({ securityMode: 'sandboxed', plan: null }),
          }),
          el(
            'div',
            { className: 'item-main' },
            el('div', { className: 'item-title' }, 'Sandboxed', badge('Recommended', 'info')),
            el('div', { className: 'item-detail' }, 'Runs workspace commands inside bubblewrap filesystem/network isolation.'),
          ),
        ),
        el(
          'label',
          { className: `radio-card${wiz.securityMode === 'full-access' ? ' selected' : ''}` },
          el('input', {
            type: 'radio',
            name: 'security-mode',
            checked: wiz.securityMode === 'full-access',
            onChange: () => actions.updateWizard({ securityMode: 'full-access', plan: null }),
          }),
          el(
            'div',
            { className: 'item-main' },
            el('div', { className: 'item-title' }, 'Full Access (unsandboxed)', badge('Host access', 'danger')),
            el('div', { className: 'item-detail' }, 'Runs commands directly as the local user without a kernel sandbox. Explicit consent is required in the next step.'),
          ),
        ),
      ),
    ),
    wiz.securityMode === 'full-access'
      ? noticeBox(
          'danger',
          'Unsandboxed execution warning',
          'Full Access allows workspace commands to read and modify files accessible to your local OS user without bubblewrap isolation.',
        )
      : null,
    wiz.planError ? noticeBox('danger', 'Validation failed', wiz.planError) : null,
    el(
      'div',
      { className: 'wizard-footer' },
      el(
        'button',
        { type: 'button', className: 'btn', onClick: () => actions.updateWizard({ step: 2 }) },
        'Back',
      ),
      el(
        'button',
        {
          type: 'button',
          className: 'btn btn-primary',
          disabled: wiz.planLoading,
          onClick: () => {
            void actions.runWizardPlan().then((ok) => {
              if (ok) actions.updateWizard({ step: 4 })
            })
          },
        },
        wiz.planLoading ? 'Validating plan…' : 'Validate & Continue',
      ),
    ),
  )
}

function warningTone(sev: 'info' | 'warn' | 'block'): 'info' | 'warn' | 'danger' {
  if (sev === 'block') return 'danger'
  if (sev === 'warn') return 'warn'
  return 'info'
}

function renderStep4PrepareStart(state: AppState, actions: AppActions): HTMLElement {
  const wiz = state.wizard
  const plan = wiz.plan
  const op = state.activeOperation
  const opRunning = op?.status === 'running'
  const opSucceeded = op?.status === 'succeeded' && op.kind === 'connection.start'

  const needsUnsandboxedConsent = Boolean(plan?.requiredConsents?.consentUnsandboxed ?? plan?.securityMode === 'full-access')
  const needsWindowsConsent = Boolean(plan?.requiredConsents?.consentExperimentalWindows)
  const needsRebindConsent = Boolean(plan?.rebind.requiresExplicitRebind)
  const canStart =
    Boolean(plan?.valid) &&
    wiz.consentPublicAccess &&
    (!needsUnsandboxedConsent || wiz.consentUnsandboxed) &&
    (!needsWindowsConsent || wiz.consentExperimentalWindows) &&
    (!needsRebindConsent || wiz.confirmRebind) &&
    !wiz.starting &&
    !opRunning

  return el(
    'section',
    { className: 'panel' },
    el(
      'div',
      { className: 'panel-header' },
      el(
        'div',
        null,
        el('h2', { className: 'section-title' }, 'Step 4 — Prepare & Start'),
        el('p', { className: 'section-subtitle' }, 'Review the validated connection plan, confirm required consents, and start the connection.'),
      ),
      el(
        'button',
        {
          type: 'button',
          className: 'btn btn-sm',
          disabled: wiz.planLoading,
          onClick: () => void actions.runWizardPlan(),
        },
        wiz.planLoading ? 'Validating…' : 'Re-validate Plan',
      ),
    ),
    wiz.planError ? noticeBox('danger', 'Plan request failed', wiz.planError) : null,
    !plan && !wiz.planLoading
      ? noticeBox('neutral', null, 'No validated plan yet. Click "Re-validate Plan" to evaluate your selections.')
      : null,
    plan
      ? el(
          'div',
          { className: 'panel-subtle' },
          el(
            'dl',
            { className: 'kv-list' },
            el('dt', null, 'Provider'),
            el(
              'dd',
              null,
              el('span', null, plan.provider.name),
              badge(plan.provider.temporary ? 'Temporary' : 'Stable', plan.provider.temporary ? 'warn' : 'info'),
              badge(plan.provider.availability, plan.provider.availability === 'unavailable' ? 'danger' : 'neutral'),
            ),
            el('dt', null, 'Repositories'),
            el('dd', { className: 'mono' }, plan.wildcardRepos ? '* (all accessible)' : plan.normalizedRepos.join(', ') || 'None'),
            el('dt', null, 'Security Mode'),
            el('dd', null, badge(plan.securityMode === 'full-access' ? 'Full Access' : 'Sandboxed', plan.securityMode === 'full-access' ? 'danger' : 'info')),
            el('dt', null, 'Origin Rebind'),
            el(
              'dd',
              null,
              badge(plan.rebind.requiresExplicitRebind ? 'Rebind required' : 'No rebind', plan.rebind.requiresExplicitRebind ? 'warn' : 'neutral'),
              el('span', { className: 'section-subtitle' }, plan.rebind.reason),
            ),
          ),
        )
      : null,
    ...(plan?.errors ?? []).map((err) => noticeBox('danger', 'Plan error', err)),
    ...(plan?.warnings ?? []).map((w) => noticeBox(warningTone(w.severity), w.title, w.detail)),
    plan && plan.valid
      ? el(
          'div',
          { className: 'form-group' },
          el('div', { className: 'form-label' }, 'Required Confirmations'),
          el(
            'label',
            { className: 'checkbox-row' },
            el('input', {
              type: 'checkbox',
              checked: wiz.consentPublicAccess,
              onChange: (e) => actions.updateWizard({ consentPublicAccess: (e.target as HTMLInputElement).checked }),
            }),
            el(
              'div',
              null,
              el('div', { className: 'form-label' }, 'Expose this local MCP service over an HTTPS tunnel'),
              el('div', { className: 'form-hint' }, 'OAuth client authentication remains required for MCP requests.'),
            ),
          ),
          needsUnsandboxedConsent
            ? el(
                'label',
                { className: 'checkbox-row' },
                el('input', {
                  type: 'checkbox',
                  checked: wiz.consentUnsandboxed,
                  onChange: (e) => actions.updateWizard({ consentUnsandboxed: (e.target as HTMLInputElement).checked }),
                }),
                el(
                  'div',
                  null,
                  el('div', { className: 'form-label' }, 'I accept unsandboxed Full Access execution on this host'),
                  el('div', { className: 'form-hint' }, 'Workspace commands will execute without bubblewrap isolation.'),
                ),
              )
            : null,
          needsWindowsConsent
            ? el(
                'label',
                { className: 'checkbox-row' },
                el('input', {
                  type: 'checkbox',
                  checked: wiz.consentExperimentalWindows,
                  onChange: (e) => actions.updateWizard({ consentExperimentalWindows: (e.target as HTMLInputElement).checked }),
                }),
                el(
                  'div',
                  null,
                  el('div', { className: 'form-label' }, 'I accept experimental native Windows Quick Connect'),
                  el('div', { className: 'form-hint' }, 'Runs without kernel isolation using Windows ACL checks; use WSL2 for sandboxed mode.'),
                ),
              )
            : null,
          needsRebindConsent
            ? el(
                'label',
                { className: 'checkbox-row' },
                el('input', {
                  type: 'checkbox',
                  checked: wiz.confirmRebind,
                  onChange: (e) => actions.updateWizard({ confirmRebind: (e.target as HTMLInputElement).checked }),
                }),
                el(
                  'div',
                  null,
                  el('div', { className: 'form-label' }, 'Confirm origin change and client rebind'),
                  el('div', { className: 'form-hint' }, plan.rebind.reason),
                ),
              )
            : null,
        )
      : null,
    wiz.startError ? noticeBox('danger', 'Start failed', wiz.startError) : null,
    el(
      'div',
      { className: 'btn-row' },
      el(
        'button',
        {
          type: 'button',
          className: 'btn btn-primary',
          disabled: !canStart,
          onClick: () => void actions.startWizardConnection(),
        },
        wiz.starting || opRunning ? 'Starting…' : op?.status === 'failed' || op?.status === 'cancelled' ? 'Retry Start' : 'Start Connection',
      ),
      opRunning && op?.cancellable
        ? el(
            'button',
            {
              type: 'button',
              className: 'btn btn-danger',
              onClick: () => void actions.cancelActiveOperation(),
            },
            'Cancel Operation',
          )
        : null,
    ),
    op
      ? el(
          'div',
          { className: 'panel-subtle' },
          el(
            'div',
            { className: 'panel-header' },
            el(
              'div',
              { className: 'item-title' },
              el('span', null, `Operation: ${op.kind}`),
              badge(op.status, op.status === 'succeeded' ? 'info' : op.status === 'failed' ? 'danger' : op.status === 'cancelled' ? 'warn' : 'neutral'),
              el('span', { className: 'form-hint mono' }, op.stage),
            ),
            el('span', { className: 'form-hint' }, state.sseConnected ? 'Live stream connected' : 'Polling/connecting'),
          ),
          op.error ? noticeBox('danger', 'Operation error', op.error) : null,
          el(
            'div',
            { className: 'log-viewer' },
            ...op.events.map((evt) =>
              el(
                'div',
                { className: `log-line log-lvl-${evt.level}` },
                el('span', { className: 'log-ts' }, evt.stage),
                el('span', null, evt.message),
              ),
            ),
          ),
        )
      : null,
    plan && plan.cliCommands.length > 0
      ? el(
          'div',
          { className: 'form-group' },
          el('div', { className: 'form-label' }, 'CLI Equivalents'),
          ...plan.cliCommands.map((cmd) => codeRow(cmd)),
        )
      : null,
    el(
      'div',
      { className: 'wizard-footer' },
      el(
        'button',
        { type: 'button', className: 'btn', onClick: () => actions.updateWizard({ step: 3 }) },
        'Back',
      ),
      el(
        'button',
        {
          type: 'button',
          className: opSucceeded ? 'btn btn-primary' : 'btn',
          onClick: () => {
            actions.updateWizard({ step: 5 })
            void actions.loadClients()
            void actions.refreshStatus()
          },
        },
        opSucceeded ? 'Continue to Pair Client' : 'Skip to Pair Client',
      ),
    ),
  )
}

function renderStep5PairClient(state: AppState, actions: AppActions): HTMLElement {
  const caps = state.capabilities
  const status = state.status
  const wiz = state.wizard
  const presets = caps?.clientPresets ?? []
  const activePreset = presets.find((p) => p.id === wiz.clientPreset) ?? presets[0]
  const clients = state.clients?.clients ?? []
  const primaryClient = clients[0] ?? null
  const revealed = primaryClient ? state.revealedSecrets[primaryClient.clientId] : undefined
  const revealErr = primaryClient ? state.revealErrors[primaryClient.clientId] : undefined
  const isRevealing = primaryClient ? state.revealingClientId === primaryClient.clientId : false

  const endpointUrl = status?.endpoint.url
  const mcpUrl = endpointUrl ? `${endpointUrl.replace(/\/+$/, '')}/mcp` : null

  const milestoneBadge = (done: boolean, historical: boolean): BadgeTone => {
    if (!done) return 'neutral'
    return historical ? 'warn' : 'info'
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
        el('h2', { className: 'section-title' }, 'Step 5 — Pair Client'),
        el('p', { className: 'section-subtitle' }, 'Copy the MCP endpoint and OAuth client credentials into your AI client, then verify the live handshake.'),
      ),
      el(
        'button',
        {
          type: 'button',
          className: 'btn btn-sm',
          onClick: () => {
            void actions.refreshStatus()
            void actions.loadClients()
          },
        },
        'Refresh Handshake',
      ),
    ),
    presets.length > 0
      ? el(
          'div',
          { className: 'form-group' },
          el('label', { className: 'form-label', htmlFor: 'wizard-client-preset' }, 'Client Preset'),
          el(
            'select',
            {
              id: 'wizard-client-preset',
              className: 'select',
              value: wiz.clientPreset,
              onChange: (e) => actions.updateWizard({ clientPreset: (e.target as HTMLSelectElement).value }),
            },
            ...presets.map((preset) => el('option', { value: preset.id }, preset.label)),
          ),
          activePreset ? el('div', { className: 'form-hint' }, `${activePreset.note} — Callback: ${activePreset.redirectUri}`) : null,
          el(
            'label',
            { className: 'checkbox-row' },
            el('input', {
              type: 'checkbox',
              checked: wiz.useCustomRedirect,
              onChange: (e) => actions.updateWizard({ useCustomRedirect: (e.target as HTMLInputElement).checked }),
            }),
            el('span', null, 'Override redirect/callback URI'),
          ),
          wiz.useCustomRedirect
            ? el('input', {
                type: 'url',
                className: 'input mono',
                placeholder: 'https://client.example.com/oauth/callback',
                value: wiz.customRedirectUri,
                onInput: (e) => actions.updateWizard({ customRedirectUri: (e.target as HTMLInputElement).value }),
              })
            : null,
        )
      : null,
    el('h3', { className: 'section-title' }, 'Connection Details'),
    mcpUrl
      ? el(
          'div',
          { className: 'endpoint-bar' },
          el('span', { className: 'endpoint-url' }, mcpUrl),
          copyButton(mcpUrl, 'Copy MCP URL'),
        )
      : noticeBox('warn', 'No active MCP URL', 'Start a connection in Step 4 to generate an HTTPS endpoint URL.'),
    primaryClient
      ? el(
          'div',
          { className: 'panel-subtle' },
          el(
            'dl',
            { className: 'kv-list' },
            el('dt', null, 'Client Name'),
            el('dd', null, primaryClient.clientName),
            el('dt', null, 'Client ID'),
            el('dd', null, el('code', { className: 'mono' }, primaryClient.clientId), copyButton(primaryClient.clientId, 'Copy ID')),
            el('dt', null, 'Redirect URI'),
            el('dd', { className: 'mono' }, wiz.useCustomRedirect && wiz.customRedirectUri.trim() ? wiz.customRedirectUri.trim() : primaryClient.redirectUri),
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
                        onClick: () => actions.hideClientSecret(primaryClient.clientId),
                      },
                      'Hide',
                    ),
                  )
                : el(
                    'button',
                    {
                      type: 'button',
                      className: 'btn btn-sm',
                      disabled: isRevealing || !primaryClient.hasRevealableSecret,
                      onClick: () => void actions.revealClientSecret(primaryClient.clientId),
                    },
                    isRevealing ? 'Revealing…' : primaryClient.hasRevealableSecret ? 'Reveal Secret' : 'Secret Unavailable',
                  ),
            ),
          ),
          revealed?.warning ? noticeBox('warn', null, revealed.warning) : null,
          revealErr ? noticeBox('danger', 'Reveal failed', revealErr) : null,
        )
      : noticeBox('neutral', 'No registered OAuth client found', 'Create a client with "rcm client add --preset gemini" or complete Step 4.'),
    el('h3', { className: 'section-title' }, 'Live Handshake Milestones'),
    status
      ? el(
          'div',
          { className: 'status-grid' },
          el(
            'div',
            { className: 'status-cell' },
            el('div', { className: 'status-label' }, '1. OAuth Authorized'),
            el(
              'div',
              { className: 'status-value' },
              badge(
                status.milestones.oauthAuthorizedAt ? 'Observed' : 'Waiting',
                milestoneBadge(
                  Boolean(status.milestones.oauthAuthorizedAt),
                  status.milestones.oauthAuthorizedFresh === undefined
                    ? status.milestones.isHistorical
                    : !status.milestones.oauthAuthorizedFresh,
                ),
              ),
              status.milestones.oauthAuthorizedAt &&
              (status.milestones.oauthAuthorizedFresh === undefined
                ? status.milestones.isHistorical
                : !status.milestones.oauthAuthorizedFresh)
                ? badge('Historical', 'warn')
                : null,
            ),
            el('div', { className: 'status-meta' }, formatTimestamp(status.milestones.oauthAuthorizedAt)),
          ),
          el(
            'div',
            { className: 'status-cell' },
            el('div', { className: 'status-label' }, '2. MCP Initialized'),
            el(
              'div',
              { className: 'status-value' },
              badge(
                status.milestones.mcpInitializedAt ? 'Observed' : 'Waiting',
                milestoneBadge(
                  Boolean(status.milestones.mcpInitializedAt),
                  status.milestones.mcpInitializedFresh === undefined
                    ? status.milestones.isHistorical
                    : !status.milestones.mcpInitializedFresh,
                ),
              ),
              status.milestones.mcpInitializedAt &&
              (status.milestones.mcpInitializedFresh === undefined
                ? status.milestones.isHistorical
                : !status.milestones.mcpInitializedFresh)
                ? badge('Historical', 'warn')
                : null,
            ),
            el('div', { className: 'status-meta' }, formatTimestamp(status.milestones.mcpInitializedAt)),
          ),
          el(
            'div',
            { className: 'status-cell' },
            el('div', { className: 'status-label' }, '3. Tools Listed'),
            el(
              'div',
              { className: 'status-value' },
              badge(
                status.milestones.toolsListedAt ? 'Observed' : 'Waiting',
                milestoneBadge(
                  Boolean(status.milestones.toolsListedAt),
                  status.milestones.toolsListedFresh === undefined
                    ? status.milestones.isHistorical
                    : !status.milestones.toolsListedFresh,
                ),
              ),
              status.milestones.toolsListedAt &&
              (status.milestones.toolsListedFresh === undefined
                ? status.milestones.isHistorical
                : !status.milestones.toolsListedFresh)
                ? badge('Historical', 'warn')
                : null,
            ),
            el('div', { className: 'status-meta' }, formatTimestamp(status.milestones.toolsListedAt)),
          ),
        )
      : null,
    el(
      'div',
      { className: 'wizard-footer' },
      el(
        'button',
        { type: 'button', className: 'btn', onClick: () => actions.updateWizard({ step: 4 }) },
        'Back',
      ),
      el(
        'button',
        {
          type: 'button',
          className: 'btn btn-primary',
          onClick: () => actions.updateWizard({ step: 6 }),
        },
        'Continue to Summary',
      ),
    ),
  )
}

function renderStep6Done(state: AppState, actions: AppActions): HTMLElement {
  const status = state.status
  const mcpUrl = status?.endpoint.url ? `${status.endpoint.url.replace(/\/+$/, '')}/mcp` : 'Not active'

  return el(
    'section',
    { className: 'panel' },
    el(
      'div',
      { className: 'panel-header' },
      el(
        'div',
        null,
        el('h2', { className: 'section-title' }, 'Step 6 — Setup Summary'),
        el('p', { className: 'section-subtitle' }, 'Your local connection configuration and terminal management commands.'),
      ),
    ),
    el(
      'dl',
      { className: 'kv-list' },
      el('dt', null, 'MCP Endpoint'),
      el('dd', { className: 'mono' }, mcpUrl),
      el('dt', null, 'Local Service'),
      el('dd', null, badge(status?.localService ?? 'unknown', status?.localService === 'running' ? 'info' : 'neutral')),
      el('dt', null, 'Tunnel'),
      el('dd', null, badge(status?.tunnel ?? 'unknown', status?.tunnel === 'ready' ? 'info' : 'neutral')),
      el('dt', null, 'Handshake'),
      el('dd', null, badge(status?.handshake ?? 'unknown', status?.handshake === 'tools-listed' ? 'info' : 'neutral')),
      el('dt', null, 'Security Mode'),
      el('dd', null, badge(status?.securityMode === 'full-access' ? 'Full Access' : status?.securityMode === 'sandboxed' ? 'Sandboxed' : 'Unknown', status?.securityMode === 'full-access' ? 'danger' : 'info')),
    ),
    el('h3', { className: 'section-title' }, 'CLI Equivalents'),
    codeRow('rcm status'),
    codeRow('rcm connect'),
    codeRow('rcm doctor'),
    el(
      'div',
      { className: 'wizard-footer' },
      el(
        'button',
        { type: 'button', className: 'btn', onClick: () => actions.updateWizard({ step: 5 }) },
        'Back',
      ),
      el(
        'div',
        { className: 'btn-row' },
        el(
          'button',
          { type: 'button', className: 'btn', onClick: () => actions.navigate('workspaces') },
          'View Workspaces',
        ),
        el(
          'button',
          { type: 'button', className: 'btn btn-primary', onClick: () => actions.navigate('connection') },
          'Go to Connection',
        ),
      ),
    ),
  )
}

export function renderWizardView(state: AppState, actions: AppActions): HTMLElement {
  const container = el('div', { className: 'main-inner' })

  container.appendChild(
    el(
      'div',
      { className: 'page-header' },
      el(
        'div',
        null,
        el('h1', { className: 'page-title' }, 'Guided Connection Setup'),
        el('p', { className: 'page-subtitle' }, 'Configure your tunnel, repository allowlist, and OAuth client pairing.'),
      ),
      el(
        'button',
        { type: 'button', className: 'btn btn-sm', onClick: () => actions.navigate('connection') },
        'Exit Wizard',
      ),
    ),
  )

  container.appendChild(renderStepper(state.wizard.step, actions))

  switch (state.wizard.step) {
    case 1:
      container.appendChild(renderStep1Environment(state, actions))
      break
    case 2:
      container.appendChild(renderStep2ConnectMethod(state, actions))
      break
    case 3:
      container.appendChild(renderStep3GitHubRepos(state, actions))
      break
    case 4:
      container.appendChild(renderStep4PrepareStart(state, actions))
      break
    case 5:
      container.appendChild(renderStep5PairClient(state, actions))
      break
    case 6:
      container.appendChild(renderStep6Done(state, actions))
      break
  }

  return container
}
