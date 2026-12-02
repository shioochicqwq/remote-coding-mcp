import { booleanFlag, parseFlags, unknownPositionals } from './args.js'
import { connectGemini, renderConnectSummary, waitForGeminiConnection } from './connect.js'
import { LAYOUT_FLAGS, layoutFromFlags } from './flags.js'
import {
  applyConfigureHttpsStep,
  renderEndpointVerification,
  runConfigureHttpsStep,
  verifyPublicEndpoint,
} from './https-setup.js'
import { mergeEnvText, type Layout } from './layout.js'
import {
  discoverGithubCredentials,
  runSelectRuntimeStep,
  runtimeEnvOverrides,
  verifyGithubToken,
  type GithubAuthMethod,
} from './setup-steps.js'
import {
  isFullAccess,
  isLoopbackHostname,
  isServiceRunning,
  loadServerEnv,
  systemctlShow,
  trustedRootExecutable,
  validateAllowedRepos,
  waitForHealth,
} from './serverenv.js'
import {
  CliError,
  Prompter,
  createOutput,
  firstLine,
  isRoot,
  readFileSyncOrNull,
  run,
  which,
  writeManagedFile,
  type Output,
  type PromptChoice,
} from './util.js'

export type ConfigSection = 'github' | 'repos' | 'endpoint' | 'runtime' | 'gemini' | 'advanced'

export function configHelp(): string {
  return [
    'Usage: rcm config [section] [options]',
    '',
    'Lightweight interactive configuration editor. Updates only the selected setting',
    'without resetting unrelated configuration.',
    '',
    'Sections (optional; omit to open the interactive menu):',
    '  github      Update GitHub credentials',
    '  repos       Update allowed repositories (ALLOWED_REPOS)',
    '  endpoint    Update public HTTPS endpoint and reverse proxy configuration',
    '  runtime     Switch or configure coding runtimes',
    '  gemini      View, register, or rotate the Gemini OAuth connection',
    '  advanced    Show pointers for model broker and low-level environment settings',
  ].join('\n')
}

export interface ApplyConfigResult {
  section: ConfigSection
  changed: boolean
  needsRestart: boolean
  restarted: boolean
}

export interface ApplyConfigOptions {
  layout: Layout
  prompter: Pick<Prompter, 'ask' | 'askSecret' | 'askYesNo' | 'choose'> & {
    multiSelect?: Prompter['multiSelect']
  }
  output: Output
  isDarwin?: boolean
  verifyGithubTokenFn?: typeof verifyGithubToken
  verifyPublicEndpointFn?: typeof verifyPublicEndpoint
  runFn?: typeof run
  whichFn?: (cmd: string) => string | null
  caddyfilePath?: string
  waitForConnection?: boolean
}

function requireSupportedSection(section: ConfigSection, isDarwin: boolean): void {
  if (isDarwin && section !== 'advanced' && section !== 'gemini') {
    throw new CliError(
      `rcm config ${section} does not apply changes to the macOS LaunchAgent. No settings were changed.`,
      'Run "rcm setup" to reconfigure the LaunchAgent.',
    )
  }
}

function ownerForRoot(): { uid?: number; gid?: number } {
  return isRoot() ? { uid: 0, gid: 0 } : {}
}

async function updateEnvKeysPreservingRest(
  layout: Layout,
  updates: Record<string, string>,
  removeKeys: readonly string[] = [],
): Promise<string[]> {
  const existingText = readFileSyncOrNull(layout.envFile)
  const merged = mergeEnvText(existingText, updates, removeKeys)
  if (merged.changedKeys.length > 0 || existingText === null) {
    await writeManagedFile(layout.envFile, merged.text, { mode: 0o600, ...ownerForRoot() })
  }
  return merged.changedKeys
}

async function maybeRestartService(
  layout: Layout,
  port: number,
  prompter: Pick<Prompter, 'askYesNo'>,
  output: Output,
  runFn: typeof run,
  whichFn: (cmd: string) => string | null,
): Promise<boolean> {
  if (!isRoot()) {
    output.line('Run "sudo rcm restart" to apply the updated configuration.')
    return false
  }
  const systemctl = runFn !== run
    ? whichFn('systemctl')
    : whichFn === which ? trustedRootExecutable(['/usr/bin/systemctl', '/bin/systemctl']) : null
  if (!systemctl) {
    output.line('Restart the service manually to apply the updated configuration.')
    return false
  }
  const childEnv = { PATH: '/usr/sbin:/usr/bin:/sbin:/bin' }
  const show = await systemctlShow(layout.unitName, { systemctl, runFn, env: childEnv })
  if (!show.ok || !isServiceRunning(show.fields)) {
    output.line('Start or restart the service with "sudo rcm restart" to apply changes.')
    return false
  }
  const shouldRestart = await prompter.askYesNo(`Restart ${layout.unitName}.service now to apply changes?`, true)
  if (!shouldRestart) {
    output.line('Changes saved. Run "sudo rcm restart" when ready to apply them.')
    return false
  }
  const res = await runFn(systemctl, ['restart', `${layout.unitName}.service`], { timeoutMs: 60_000, env: childEnv })
  if (res.code !== 0) {
    output.warn(`Restart failed: ${firstLine(res.stderr) || `exit ${res.code}`}`)
    output.line('Your updated configuration was saved; inspect "rcm logs --lines 50" and "rcm doctor".')
    return false
  }
  const health = await waitForHealth(port, { timeoutMs: 30_000 })
  if (!health.ok) {
    output.warn(`Service restarted but did not become healthy: ${health.lastError ?? 'no health response'}`)
    output.line('Inspect "rcm logs --lines 50" and "rcm doctor".')
    return false
  }
  output.line(`✓ Restarted ${layout.unitName}.service (health OK)`)
  return true
}

export async function applyConfigSection(
  section: ConfigSection,
  options: ApplyConfigOptions,
): Promise<ApplyConfigResult> {
  const { layout, prompter, output } = options
  const isDarwin = options.isDarwin ?? process.platform === 'darwin'
  requireSupportedSection(section, isDarwin)
  const runFn = options.runFn ?? run
  const whichFn = options.whichFn ?? which
  const env = loadServerEnv(layout)

  if (!env.envFileExists && section !== 'advanced') {
    throw new CliError(
      `Configuration file ${layout.envFile} does not exist yet.`,
      'Run "rcm setup" first to initialize the installation.',
    )
  }

  if (section === 'github') {
    const verify = options.verifyGithubTokenFn ?? verifyGithubToken
    const discovery = await discoverGithubCredentials(layout, { runFn })
    const choices: PromptChoice<GithubAuthMethod>[] = []
    if (discovery.stored) {
      choices.push({ value: 'existing', label: 'Keep existing token', detail: discovery.stored.path })
    }
    if (discovery.envToken) {
      choices.push({ value: 'environment', label: 'Import GITHUB_TOKEN from environment' })
    }
    if (discovery.ghSudoUser?.loggedIn) {
      choices.push({
        value: 'gh-sudo',
        label: `Import from GitHub CLI (user: ${discovery.sudoUser})`,
        detail: 'requires confirmation',
      })
    }
    if (discovery.ghCurrent.loggedIn) {
      choices.push({ value: 'gh-current', label: 'Import from GitHub CLI', detail: 'gh auth token' })
    }
    choices.push({ value: 'manual-token', label: 'Enter a new GitHub token', detail: 'hidden input' })

    const picked = await prompter.choose<GithubAuthMethod>(
      'Update GitHub authentication:',
      choices,
      'manual-token',
    )

    if (picked === 'existing' && discovery.stored) {
      const check = await verify(discovery.stored.token)
      if (check.status === 'valid') {
        output.line(`✓ Existing GitHub token is valid${check.login ? ` (@${check.login})` : ''}`)
      } else if (check.status === 'invalid') {
        output.warn(check.reason ?? 'Existing GitHub token was rejected by GitHub API.')
      } else {
        output.line(`! Kept existing token (could not reach api.github.com: ${check.reason ?? 'offline'})`)
      }
      return { section, changed: false, needsRestart: false, restarted: false }
    }

    let candidate: string | null = null
    if (picked === 'environment' && discovery.envToken) {
      candidate = discovery.envToken
    } else if (picked === 'gh-sudo' && discovery.ghSudoUser?.token) {
      const ok = await prompter.askYesNo(
        `Import GitHub CLI token from sudo user "${discovery.sudoUser}" into ${layout.githubTokenFile}?`,
        false,
      )
      if (!ok) {
        output.line('Cancelled; existing GitHub credentials were left untouched.')
        return { section, changed: false, needsRestart: false, restarted: false }
      }
      candidate = discovery.ghSudoUser.token
    } else if (picked === 'gh-current' && discovery.ghCurrent.token) {
      candidate = discovery.ghCurrent.token
    } else {
      const entered = await prompter.askSecret('New GitHub Personal Access Token (input hidden)')
      if (!entered || /\s/.test(entered)) {
        output.warn('Invalid or empty token; existing GitHub credentials were preserved.')
        return { section, changed: false, needsRestart: false, restarted: false }
      }
      candidate = entered
    }

    const check = await verify(candidate)
    if (check.status === 'invalid') {
      output.warn(`${check.reason ?? 'Token rejected by GitHub API.'} Existing credentials were preserved.`)
      return { section, changed: false, needsRestart: false, restarted: false }
    }
    await writeManagedFile(layout.githubTokenFile, `${candidate}\n`, { mode: 0o600, ...ownerForRoot() })
    output.line(
      check.status === 'valid'
        ? `✓ Updated GitHub credentials${check.login ? ` (@${check.login})` : ''}`
        : `✓ Saved GitHub credentials (offline; API verification skipped)`,
    )
    const restarted = await maybeRestartService(layout, env.port, prompter, output, runFn, whichFn)
    return { section, changed: true, needsRestart: !restarted, restarted }
  }

  if (section === 'repos') {
    const raw = await prompter.ask(
      'Allowed repositories (exact owner/repo, comma separated)',
      env.allowedRepos || undefined,
    )
    const repos = validateAllowedRepos(raw)
    const changedKeys = await updateEnvKeysPreservingRest(layout, { ALLOWED_REPOS: repos.join(',') })
    if (changedKeys.length === 0) {
      output.line(`✓ Allowed repositories unchanged (${repos.join(', ')})`)
      return { section, changed: false, needsRestart: false, restarted: false }
    }
    output.line(`✓ Updated allowed repositories: ${repos.join(', ')}`)
    const restarted = await maybeRestartService(layout, env.port, prompter, output, runFn, whichFn)
    return { section, changed: true, needsRestart: !restarted, restarted }
  }

  if (section === 'endpoint') {
    const plan = await runConfigureHttpsStep({
      layout,
      port: env.port,
      prompter,
      output,
      existingPublicUrl: env.publicBaseUrl || undefined,
      isDarwin,
      caddyfilePath: options.caddyfilePath,
      runFn: options.runFn,
      whichFn: options.whichFn,
    })
    const manual = plan.action.kind !== 'caddy-auto'
    if (manual && env.publicBaseUrl !== plan.publicUrl && !await prompter.askYesNo(
      `Save ${plan.publicUrl} as the endpoint without automatically applying a proxy configuration?`,
      false,
    )) {
      output.line('Cancelled; the existing endpoint was left untouched.')
      return { section, changed: false, needsRestart: false, restarted: false }
    }
    const httpsStep = await applyConfigureHttpsStep(plan, { output })
    if (httpsStep.status === 'failed') {
      throw new CliError(httpsStep.error, 'PUBLIC_BASE_URL was not changed. Correct the Caddy configuration and run "rcm config endpoint" again.')
    }
    const changedKeys = await updateEnvKeysPreservingRest(layout, { PUBLIC_BASE_URL: httpsStep.publicUrl })
    if (changedKeys.length > 0) {
      output.line(`✓ Saved endpoint origin: ${httpsStep.publicUrl}${manual ? ' (proxy configuration is manual)' : ''}`)
    }
    const changed = changedKeys.length > 0 || httpsStep.applied
    const restarted = changedKeys.length > 0
      ? await maybeRestartService(layout, env.port, prompter, output, runFn, whichFn)
      : false

    if (!isLoopbackHostname(new URL(httpsStep.publicUrl).hostname)) {
      const verification = await (options.verifyPublicEndpointFn ?? verifyPublicEndpoint)(httpsStep.publicUrl)
      output.line('')
      output.line(verification.ok ? `✓ ${verification.summary}` : `! ${verification.summary}`)
      renderEndpointVerification(verification, output, '  ')
    }
    return { section, changed, needsRestart: changedKeys.length > 0 && !restarted, restarted }
  }

  if (section === 'runtime') {
    const fullAccess = isFullAccess(env)
    const deploymentProfile = (env.profile || 'isolated') as 'development' | 'preview' | 'isolated'
    const execBackend = (env.execBackend || (fullAccess ? 'local' : 'sandbox')) as 'local' | 'podman' | 'sandbox'
    const selection = await runSelectRuntimeStep({
      prompter,
      output,
      deploymentProfile,
      execBackend,
      fullAccess,
      existingEnvValues: env.values,
    })

    const updates = runtimeEnvOverrides(selection, env.values)
    const priorProvider = (env.values.RUNTIME_PROVIDER ?? 'native').trim().toLowerCase()
    const removeKeys = selection.provider === 'native' && priorProvider !== 'native' ? ['RUNTIME_INSTALL_PATH'] : []
    if (selection.switchedToFullAccess) {
      updates.EXEC_BACKEND = 'local'
      updates.ALLOW_UNSANDBOXED_EXEC = '1'
    }

    const changedKeys = await updateEnvKeysPreservingRest(layout, updates, removeKeys)
    if (changedKeys.length === 0) {
      output.line('✓ Coding runtime configuration unchanged.')
      return { section, changed: false, needsRestart: false, restarted: false }
    }
    output.line(`✓ Updated runtime configuration (${changedKeys.join(', ')})`)
    const restarted = await maybeRestartService(layout, env.port, prompter, output, runFn, whichFn)
    return { section, changed: true, needsRestart: !restarted, restarted }
  }

  if (section === 'gemini') {
    const result = await connectGemini({
      layout,
      output,
      prompter,
    })
    renderConnectSummary(result, output)
    if (options.waitForConnection && result.serviceHealthy && result.status !== 'existing-secret-missing') {
      await waitForGeminiConnection({
        port: env.port,
        clientId: result.clientId,
        dataDir: env.dataDir,
        output,
      })
    }
    return {
      section,
      changed: result.status === 'created' || result.status === 'rotated',
      needsRestart: false,
      restarted: false,
    }
  }

  // advanced
  output.line('Advanced settings:')
  output.line(`  Environment file:  ${layout.envFile}`)
  output.line('  Model broker:      rcm model setup | status | test')
  output.line('  Multi-runtime:     rcm runtime detect | status | use | enable | disable')
  output.line('  Reverse proxy:     rcm proxy init caddy | cloudflared | tailscale')
  output.line('  OAuth clients:     rcm client create | export | list | revoke')
  output.line('  Full diagnostics:  rcm doctor')
  return { section, changed: false, needsRestart: false, restarted: false }
}

function parseConfigSection(raw: string | undefined): ConfigSection | null {
  if (!raw) return null
  const normalized = raw.trim().toLowerCase()
  const map: Record<string, ConfigSection> = {
    github: 'github',
    repos: 'repos',
    repositories: 'repos',
    endpoint: 'endpoint',
    network: 'endpoint',
    https: 'endpoint',
    runtime: 'runtime',
    runtimes: 'runtime',
    gemini: 'gemini',
    advanced: 'advanced',
  }
  const found = map[normalized]
  if (!found) {
    throw new CliError(
      `Unknown config section "${raw}".`,
      'Valid sections: github, repos, endpoint, runtime, gemini, advanced.',
    )
  }
  return found
}

export async function runConfig(argv: readonly string[]): Promise<number> {
  const parsed = parseFlags(argv, { ...LAYOUT_FLAGS, help: 'boolean' })
  if (booleanFlag(parsed.flags, 'help')) {
    console.log(configHelp())
    return 0
  }
  if (parsed.positional.length > 1) unknownPositionals('config', parsed.positional.slice(1))

  const explicitSection = parseConfigSection(parsed.positional[0])
  const isDarwin = process.platform === 'darwin'
  if (explicitSection) requireSupportedSection(explicitSection, isDarwin)
  const output = createOutput(false)
  const layout = layoutFromFlags(parsed.flags)

  if (explicitSection === 'advanced') {
    await applyConfigSection('advanced', {
      layout,
      prompter: new Prompter(),
      output,
    })
    return 0
  }

  if (!process.stdin.isTTY) {
    throw new CliError(
      'rcm config requires an interactive TTY.',
      'Use non-interactive commands such as "rcm runtime", "rcm connect", "rcm proxy init", or "rcm setup --non-interactive".',
    )
  }

  const prompter = new Prompter()
  try {
    let section: ConfigSection | null = explicitSection
    if (!section) {
      const linuxSettings: PromptChoice<ConfigSection>[] = [
        { value: 'github', label: 'GitHub access', detail: 'update token or GitHub CLI credentials' },
        { value: 'repos', label: 'Allowed repositories', detail: 'update ALLOWED_REPOS policy' },
        { value: 'endpoint', label: 'Network endpoint', detail: 'HTTPS origin & Caddy / Cloudflare setup' },
        { value: 'runtime', label: 'Coding runtimes', detail: 'Native / Pi / Codex / DSH' },
      ]
      const menu: PromptChoice<ConfigSection>[] = [
        ...(isDarwin ? [] : linuxSettings),
        { value: 'gemini', label: 'Gemini connection', detail: 'view, register, or rotate Gemini OAuth client' },
        { value: 'advanced', label: 'Advanced settings', detail: 'model broker, env file, low-level tools' },
      ]
      section = await prompter.choose<ConfigSection>('What would you like to configure?', menu, isDarwin ? 'advanced' : 'endpoint')
    }

    await applyConfigSection(section, {
      layout,
      prompter,
      output,
    })
    return 0
  } finally {
    prompter.close()
  }
}
