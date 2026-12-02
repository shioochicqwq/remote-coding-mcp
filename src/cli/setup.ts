import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { listManualClients, validManualRedirect } from '../auth/client-registry.js'
import { booleanFlag, numberFlag, parseFlags, stringFlag, unknownPositionals, type ParsedFlags } from './args.js'
import { LAYOUT_FLAGS, layoutFromFlags } from './flags.js'
import {
  SERVICE_USER,
  isMountPoint,
  isReleaseLayout,
  mergeEnvText,
  needsRoot,
  parseEnvText,
  type Layout,
} from './layout.js'
import { CLIENT_PRESETS, createClient, validateClientName, type CreateClientResult } from './client.js'
import {
  connectGemini,
  isGeminiClient,
  renderConnectSummary,
  waitForGeminiConnection,
  type ConnectGeminiResult,
} from './connect.js'
import { formatInstallHint, type DependencyKey } from './deps.js'
import { renderDoctorReport, runDoctor } from './doctor.js'
import { resolveEnabledRuntimeProviders, resolveProviderInstallPath } from './runtime.js'
import { evaluateRuntimeMatrix } from '../runtime/provider.js'
import {
  applyConfigureHttpsStep,
  renderEndpointVerification,
  runConfigureHttpsStep,
  verifyPublicEndpoint,
  type ConfigureHttpsPlan,
  type PublicEndpointVerification,
} from './https-setup.js'
import {
  LAUNCHD_LABEL,
  getLaunchdStatus,
  launchdBootstrap,
  launchdLogPaths,
  launchdPlistPath,
  renderLaunchdEnvironment,
  renderLaunchdPlist,
} from './launchd.js'
import {
  ensureServiceUser,
  lookupUser,
  nodeVersionOk,
  probeSandbox,
  detectToolchain,
  REQUIRED_BWRAP,
  REQUIRED_GIT,
  REQUIRED_NODE,
} from './probe.js'
import {
  SETUP_STEP_TITLES,
  formatEnvironmentLines,
  inspectEnvironment,
  printSetupBanner,
  printSetupStep,
  runConnectGithubStep,
  runSelectRuntimeStep,
  runtimeEnvOverrides,
  runtimeEnvRemoveKeys,
  type EnvironmentInspection,
  type SelectRuntimeStepResult,
} from './setup-steps.js'
import {
  CliError,
  type Check,
  type FileState,
  type Output,
  Prompter,
  confirmAction,
  createOutput,
  currentGid,
  currentUid,
  ensureDir,
  firstLine,
  isRoot,
  makeCheck,
  parseVersion,
  readFileSyncOrNull,
  renderChecks,
  run,
  statOrNull,
  versionAtLeast,
  which,
  writeManagedFile,
} from './util.js'
import {
  isLoopbackHostname,
  loadServerEnv,
  parsePort,
  resolveGithubToken,
  trustedRootExecutable,
  validateAllowedRepos,
  validatePort,
  validatePublicUrl,
  waitForHealth,
  type GithubToken,
} from './serverenv.js'

interface SetupValues {
  prefix?: string
  etc?: string
  varRoot?: string
  dataDir?: string
  port?: number
  publicUrl?: string
  repos?: string
  githubTokenFile?: string
  /** In-memory token collected interactively (written 0600, never logged). */
  githubTokenInline?: string
  githubTokenSource?: 'github-token-file-flag' | 'env-file' | 'environment' | 'gh' | 'prompt'
  clientName?: string
  clientRedirect?: string
  clientOut?: string
  installService: boolean
  /** true: full access, false: sandboxed, undefined: keep the existing mode / default. */
  fullAccess?: boolean
  allowPublicMacos?: boolean
  /** True when the user explicitly confirmed full-access during the interactive runtime step. */
  fullAccessConfirmed?: boolean
  runtimeSelection?: SelectRuntimeStepResult | null
  httpsStep?: ConfigureHttpsPlan
  connectGeminiNow?: boolean
  geminiRedirect?: string
  geminiClientId?: string
}

interface SetupResult {
  ok: boolean
  changed: boolean
  serviceInstalled: boolean
  serviceStarted: boolean
  fullAccess: boolean
  checks: Check[]
  doctor?: Awaited<ReturnType<typeof runDoctor>>
  client?: { client_id: string; redirect_uri: string; secret_file: string; client_secret: string }
  paths: Record<string, string>
}

const SETUP_FLAGS = {
  ...LAYOUT_FLAGS,
  port: 'number',
  'public-url': 'string',
  repos: 'string',
  'github-token-file': 'string',
  'client-name': 'string',
  'client-redirect': 'string',
  'client-out': 'string',
  'no-service': 'boolean',
  'non-interactive': 'boolean',
  'no-wait': 'boolean',
  'full-access': 'boolean',
  'allow-public-macos': 'boolean',
  'experimental-windows': 'boolean',
  sandboxed: 'boolean',
  yes: 'boolean',
  json: 'boolean',
  help: 'boolean',
} as const

export function setupHelp(): string {
  return [
    'Usage: rcm setup [options]',
    '',
    'Interactive wizard by default. Every value can be supplied as a flag:',
    '',
    '  --prefix DIR               install prefix (Linux default /opt/remote-coding-mcp)',
    '  --etc DIR                  configuration root (Linux default /etc/remote-coding-mcp)',
    '  --var DIR                  state root (Linux default /var/lib/remote-coding-mcp-isolated)',
    '  --data DIR                 control-plane DATA_DIR (default <var>/control)',
    '  --port N                   loopback port, >= 1024 (default 3101)',
    '  --public-url URL           canonical HTTPS origin clients connect to',
    '  --repos LIST               exact owner/repo entries, comma separated, or *',
    '  --github-token-file FILE   read the GitHub token from FILE (never echoed)',
    '  --client-name NAME         create an OAuth client in the same run',
    '  --client-redirect URI      exact redirect URI for that client',
    '  --client-out FILE          absolute secret output path (default <etc>/client-secrets)',
    '  --non-interactive          never prompt; requires --port, --public-url and --repos',
    '  --no-service               prepare files only; do not create a user or install a service',
    '  --no-wait                  skip Step 6 live Gemini connection confirmation wait',
    '  --full-access              DANGEROUS: run workspace commands without a sandbox',
    '                             (writes EXEC_BACKEND=local and ALLOW_UNSANDBOXED_EXEC=1;',
    '                             requires confirmation or --yes)',
    '  --sandboxed                re-enable the sandbox (requires no incompatible enabled runtimes)',
    '  --yes                      accept confirmations',
    '  --json                     print one JSON object (progress goes to stderr)',
    '',
    'Termux: setup requires explicit --full-access, runs as the current user, and prepares a foreground service (rcm serve).',
    'Windows: --experimental-windows --full-access prepares a non-elevated OAuth foreground service (rcm serve).',
    'macOS: the LaunchAgent requires --full-access; loopback by default. --allow-public-macos explicitly permits a fixed HTTPS origin for trusted remote clients.',
    'It runs as the logged-in, non-root user; credentials and workspace jobs are not isolated.',
    'Defaults are under ~/Library/Application Support/remote-coding-mcp.',
    '',
    'The GitHub token is read from --github-token-file, then <etc>/github-token, then',
    'GITHUB_TOKEN, then "gh auth token". It is written 0600 and never printed.',
  ].join('\n')
}

function ownerForRoot(): { uid?: number; gid?: number } {
  return isRoot() ? { uid: 0, gid: 0 } : {}
}

function ownerForService(uid: number, gid: number): { uid?: number; gid?: number } {
  return isRoot() ? { uid, gid } : {}
}

function validateSetupValues(values: SetupValues, nonInteractive: boolean): {
  port: number
  publicUrl: string
  repos: string[]
} {
  if (nonInteractive) {
    const missing: string[] = []
    if (values.port === undefined) missing.push('--port')
    if (!values.publicUrl) missing.push('--public-url')
    if (!values.repos) missing.push('--repos')
    if (missing.length > 0) {
      throw new CliError(`--non-interactive requires ${missing.join(', ')}.`, 'Pass every value explicitly; rcm never guesses an authorization surface.')
    }
  }
  const port = validatePort(values.port)
  const publicUrl = validatePublicUrl(values.publicUrl ?? '')
  const repos = validateAllowedRepos(values.repos ?? '')
  return { port, publicUrl, repos }
}

async function collectInteractive(
  values: SetupValues,
  layout: Layout,
  priorEnv: Record<string, string>,
  existingFullAccess: boolean,
  explicitSandboxedFlag: boolean,
  isDarwin: boolean,
  output: Output,
): Promise<EnvironmentInspection> {
  if (!process.stdin.isTTY) {
    throw new CliError(
      'stdin is not a TTY.',
      'Pass --non-interactive together with --port, --public-url and --repos (and optionally --prefix/--etc/--var).',
    )
  }
  const prompter = new Prompter()
  try {
    printSetupBanner(output)

    // [1/5] Check environment
    printSetupStep(1, SETUP_STEP_TITLES.length, SETUP_STEP_TITLES[0], output)
    const initialFullAccess = values.fullAccess ?? existingFullAccess
    const preferredPort = values.port ?? 3101
    const inspection = await inspectEnvironment(layout, {
      preferredPort,
      installService: values.installService,
      fullAccess: initialFullAccess,
      isDarwin,
    })
    for (const line of formatEnvironmentLines(inspection)) {
      output.line(`  ${line}`)
    }
    output.line('')

    // Resolve loopback port (suggest next free port on conflict without stopping other services)
    if (inspection.portResolution.conflict) {
      const suggested = inspection.portResolution.suggestedPort ?? preferredPort + 1
      let chosenPort: number | null = null
      while (chosenPort === null) {
        const portText = await prompter.ask(
          `Loopback port ${preferredPort} is in use. Enter port to use (>= 1024)`,
          String(suggested),
        )
        try {
          chosenPort = validatePort(Number(portText))
        } catch (error) {
          output.warn(error instanceof CliError ? error.message : String(error))
        }
      }
      values.port = chosenPort
      output.line(`  ✓ Using loopback port ${chosenPort}`)
      output.line('')
    } else {
      values.port = inspection.portResolution.port
    }

    // [2/5] Connect GitHub
    printSetupStep(2, SETUP_STEP_TITLES.length, SETUP_STEP_TITLES[1], output)
    const githubResult = await runConnectGithubStep({
      layout,
      prompter,
      output,
      existingRepos: values.repos,
      explicitTokenFile: values.githubTokenFile,
    })
    values.githubTokenInline = githubResult.token
    values.githubTokenSource = githubResult.source
    values.repos = githubResult.repos.join(',')
    output.line('')

    // [3/5] Select coding runtime
    printSetupStep(3, SETUP_STEP_TITLES.length, SETUP_STEP_TITLES[2], output)
    const runtimeSelection = await runSelectRuntimeStep({
      prompter,
      output,
      deploymentProfile: 'isolated',
      execBackend: initialFullAccess ? 'local' : 'sandbox',
      fullAccess: initialFullAccess,
      existingEnvValues: priorEnv,
      explicitSandboxedFlag,
      protectHome: values.installService && process.platform === 'linux',
      useCurrentUser: isDarwin || process.platform === 'android',
    })
    values.runtimeSelection = runtimeSelection
    if (runtimeSelection.switchedToFullAccess) {
      values.fullAccess = true
      values.fullAccessConfirmed = true
    }
    output.line('')

    // [4/5] Configure HTTPS endpoint
    printSetupStep(4, SETUP_STEP_TITLES.length, SETUP_STEP_TITLES[3], output)
    const httpsStep = await runConfigureHttpsStep({
      layout,
      port: values.port ?? 3101,
      prompter,
      output,
      existingPublicUrl: values.publicUrl,
      isDarwin,
      allowPublicMacos: values.allowPublicMacos,
    })
    values.httpsStep = httpsStep
    values.publicUrl = httpsStep.publicUrl
    output.line('')

    // [5/6] Connect Gemini
    printSetupStep(5, SETUP_STEP_TITLES.length, SETUP_STEP_TITLES[4], output)
    if (values.clientName) {
      if (!values.clientRedirect) {
        values.clientRedirect = await prompter.ask('OAuth callback URL', CLIENT_PRESETS.gemini.redirectUri)
      }
    } else {
      const registered = statOrNull(layout.clientsDir) ? await listManualClients(layout.clientsDir) : []
      const candidates = registered.filter((client) => isGeminiClient({ clientName: client.clientName, redirectUri: client.redirectUris[0]! }))
      if (candidates.length > 1) {
        output.warn('Multiple Gemini OAuth clients are registered. Select one after setup with "rcm connect --client-id ID".')
      } else {
        const existing = candidates[0]
        values.connectGeminiNow = await prompter.askYesNo(
          existing ? 'Reuse the registered Gemini OAuth client now?' : 'Register a Gemini OAuth client now?',
          true,
        )
        if (values.connectGeminiNow && existing) {
          values.geminiClientId = existing.clientId
          const defaultCallback = existing.redirectUris[0] ?? CLIENT_PRESETS.gemini.redirectUri
          const entered = await prompter.ask('OAuth callback URL', defaultCallback)
          if (entered && entered !== defaultCallback) {
            output.warn(`Existing Gemini client uses ${defaultCallback}; keeping it unchanged (use "rcm connect --rotate --redirect-uri ..." to change).`)
          }
          output.line(`  ✓ Will reuse Gemini OAuth client (${existing.clientId}, callback ${defaultCallback})`)
        } else if (values.connectGeminiNow) {
          let redirect: string | null = null
          while (!redirect) {
            const candidate = await prompter.ask('OAuth callback URL', CLIENT_PRESETS.gemini.redirectUri)
            if (validManualRedirect(candidate)) {
              redirect = candidate
            } else {
              output.warn('Invalid Gemini callback URL. Use the exact HTTPS or explicit-port HTTP loopback callback shown by Gemini.')
            }
          }
          values.geminiRedirect = redirect
          output.line(`  ✓ Will configure Gemini OAuth client (${redirect})`)
        } else {
          output.line('  Skipped for now; you can connect Gemini anytime with "rcm connect".')
        }
      }
    }
    output.line('')

    return inspection
  } finally {
    prompter.close()
  }
}

function toolchainChecks(
  tools: Awaited<ReturnType<typeof detectToolchain>>,
  installService: boolean,
  fullAccess: boolean,
): Check[] {
  const checks: Check[] = []
  const nodeVersion = parseVersion(process.version)
  checks.push(
    makeCheck(
      'node',
      'Node.js runtime',
      nodeVersionOk(nodeVersion) ? 'PASS' : 'FAIL',
      `${process.version} at ${process.execPath} (require >= ${REQUIRED_NODE.join('.')})`,
      nodeVersionOk(nodeVersion) ? undefined : `Install Node >= 20.19 before installing. ${formatInstallHint('node')}`,
    ),
  )
  if (tools.git.path) {
    const ok = tools.git.versionNumbers !== null && versionAtLeast(tools.git.versionNumbers, REQUIRED_GIT)
    checks.push(
      makeCheck(
        'git',
        'Git',
        ok ? 'PASS' : 'WARN',
        `${tools.git.version ?? 'unknown'} at ${tools.git.path} (recommended >= ${REQUIRED_GIT.join('.')})`,
        ok ? undefined : `Upgrade Git; the workspace Git broker and sandbox git need >= 2.40. ${formatInstallHint('git')}`,
      ),
    )
  } else {
    checks.push(makeCheck('git', 'Git', 'FAIL', 'Git is not installed', `Install git; the sandbox and workspace Git broker require it. ${formatInstallHint('git')}`))
  }
  if (tools.rg.path) {
    checks.push(makeCheck('ripgrep', 'ripgrep', 'PASS', `${tools.rg.version ?? 'unknown'} at ${tools.rg.path}`))
  } else {
    checks.push(makeCheck('ripgrep', 'ripgrep', 'FAIL', 'ripgrep is not installed', `Install ripgrep; the grep tool depends on it. ${formatInstallHint('rg')}`))
  }
  if (process.platform !== 'darwin' && process.platform !== 'android' && tools.bwrap.path) {
    const ok = tools.bwrap.versionNumbers !== null && versionAtLeast(tools.bwrap.versionNumbers, REQUIRED_BWRAP)
    checks.push(
      makeCheck(
        'bubblewrap',
        'bubblewrap',
        ok ? 'PASS' : fullAccess ? 'WARN' : 'FAIL',
        `${tools.bwrap.version ?? 'unknown'} at ${tools.bwrap.path} (require >= ${REQUIRED_BWRAP.join('.')} for the sandbox)`,
        ok ? undefined : `Upgrade bubblewrap to >= 0.12; the sandboxed launcher passes --disable-userns. ${formatInstallHint('bwrap')}`,
      ),
    )
  } else if (process.platform !== 'darwin' && process.platform !== 'android') {
    checks.push(
      makeCheck(
        'bubblewrap',
        'bubblewrap',
        fullAccess ? 'WARN' : 'FAIL',
        'bubblewrap is not installed',
        fullAccess
          ? 'Not required in full-access mode, but sandboxed mode would be unavailable.'
          : `Install bubblewrap >= 0.12; the sandbox cannot run without it. ${formatInstallHint('bwrap')}`,
      ),
    )
  }
  if (process.platform === 'darwin') {
    const launchctl = which('launchctl')
    checks.push(
      makeCheck(
        'launchd',
        'launchd',
        launchctl ? 'PASS' : installService ? 'FAIL' : 'WARN',
        launchctl ? `launchctl at ${launchctl}` : 'launchctl is not available',
        launchctl ? undefined : 'launchctl is required to manage the macOS LaunchAgent.',
      ),
    )
  } else if (process.platform === 'android') {
    checks.push(makeCheck('foreground', 'foreground service', 'PASS', 'No systemd; start with rcm serve.'))
  } else {
    const systemd = tools.systemctl
    checks.push(
      makeCheck(
        'systemd',
        'systemd',
        systemd ? 'PASS' : installService ? 'FAIL' : 'WARN',
        systemd ? `systemctl at ${systemd}` : 'systemctl is not available',
        systemd ? undefined : 'A systemd host is required to run the service; --no-service can still prepare files.',
      ),
    )
  }
  const failures = checks.filter((check) => check.status === 'FAIL')
  return checks.concat(
    failures.length === 0
      ? []
      : [
          makeCheck(
            'fail-closed',
            'fail-closed install',
            'FAIL',
            `refusing to continue with ${failures.length} failed prerequisite${failures.length === 1 ? '' : 's'}`,
            'rcm never falls back to unsandboxed execution; fix the failures and re-run.',
          ),
        ],
  )
}

function renderUnit(template: string, layout: Layout, mode: 'service' | 'no-service'): string {
  let text = template
  text = text.replaceAll('/opt/remote-coding-mcp', layout.prefix)
  text = text.replaceAll('/etc/remote-coding-mcp', layout.etc)
  text = text.replaceAll('/var/lib/remote-coding-mcp-isolated', layout.varRoot)
  const readWritePaths = [...new Set([layout.varRoot, layout.dataDir, layout.workspaceDir])].join(' ')
  text = replaceUnitLine(text, 'WorkingDirectory', layout.currentLink)
  text = replaceUnitLine(text, 'ExecStart', `${layout.currentLink}/bin/node ${layout.currentLink}/dist/src/index.js --isolated`)
  text = replaceUnitLine(text, 'EnvironmentFile', layout.envFile)
  text = replaceUnitLine(text, 'User', SERVICE_USER)
  text = replaceUnitLine(text, 'Group', SERVICE_USER)
  text = replaceUnitLine(text, 'ReadWritePaths', readWritePaths)
  if (isMountPoint(layout.varRoot)) {
    text = replaceUnitLine(text, 'RequiresMountsFor', layout.varRoot)
    text = replaceUnitLine(text, 'AssertPathIsMountPoint', layout.varRoot)
  } else {
    text = replaceUnitLine(text, 'RequiresMountsFor', null)
    text = replaceUnitLine(text, 'AssertPathIsMountPoint', null)
  }
  if (mode === 'no-service' && !text.includes('[Service]')) {
    throw new CliError('The systemd unit template is missing its [Service] section.')
  }
  if (!text.includes(`EnvironmentFile=${layout.envFile}`)) {
    throw new CliError('Failed to render EnvironmentFile into the systemd unit.')
  }
  if (!text.includes(`ExecStart=${layout.currentLink}/bin/node`)) {
    throw new CliError('Failed to render ExecStart into the systemd unit.')
  }
  return text
}

function replaceUnitLine(text: string, key: string, value: string | null): string {
  const lines = text.split('\n')
  const output: string[] = []
  let found = false
  for (const line of lines) {
    if (line.startsWith(`${key}=`)) {
      found = true
      if (value !== null) output.push(`${key}=${value}`)
      continue
    }
    output.push(line)
  }
  if (!found && value !== null) output.push(`${key}=${value}`)
  return output.join('\n')
}

/** Put `rcm` on PATH via a symlink that survives release updates. */
function ensureCliLink(layout: Layout, output: Output): FileState {
  const binDir = process.env.RCM_BIN_DIR ?? '/usr/local/bin'
  const linkPath = path.join(binDir, 'rcm')
  const target = path.join(layout.currentLink, 'bin', 'rcm.mjs')
  try {
    const existing = lstatOrNullInternal(linkPath)
    if (existing) {
      if (!existing.isSymbolicLink()) {
        output.warn(`${linkPath} exists and is not a symlink; leaving it untouched (use ${target} directly).`)
        return 'unchanged'
      }
      let current: string | null = null
      try {
        current = fs.readlinkSync(linkPath)
      } catch {
        current = null
      }
      if (current === target) return 'unchanged'
    } else if (!fs.existsSync(binDir)) {
      fs.mkdirSync(binDir, { recursive: true, mode: 0o755 })
    }
    fs.rmSync(linkPath, { force: true })
    fs.symlinkSync(target, linkPath)
    output.note(`linked ${linkPath} -> ${target}`)
    return existing ? 'updated' : 'created'
  } catch (error) {
    // Convenience only: a read-only /usr/local must not fail a working install.
    output.warn(`could not create ${linkPath}: ${error instanceof Error ? error.message : String(error)}`)
    output.warn(`invoke the CLI with ${target} directly`)
    return 'unchanged'
  }
}

function lstatOrNullInternal(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target)
  } catch {
    return null
  }
}

function ensureUnitDir(layout: Layout): void {
  const stat = statOrNull(layout.unitDir)
  if (stat) {
    if (!stat.isDirectory()) throw new CliError(`${layout.unitDir} is not a directory.`)
    return
  }
  fs.mkdirSync(layout.unitDir, { recursive: true, mode: 0o755 })
}

/** Validate the same default, explicit, and path-implied providers the server enables. */
export function validateSandboxedRuntimeConfig(values: Record<string, string>): void {
  const ids = ['native', 'pi', 'dsh', 'codex']
  const defaultProvider = (values.RUNTIME_PROVIDER ?? 'native').trim().toLowerCase()
  const defaultMode = (values.RUNTIME_TOOL_MODE ?? (defaultProvider === 'native' ? 'compatible' : 'native')).trim().toLowerCase()
  const explicitProviders = (values.ENABLED_RUNTIME_PROVIDERS ?? '').split(',').map((id) => id.trim().toLowerCase()).filter(Boolean)
  const hint = 'Keep full access, or deliberately migrate external workspaces and change the runtime configuration before re-running setup. No providers were disabled.'
  if (!ids.includes(defaultProvider) || explicitProviders.some((id) => !ids.includes(id))) {
    throw new CliError('Cannot configure sandboxed mode: invalid runtime provider configuration.', hint)
  }
  if (defaultMode !== 'native' && defaultMode !== 'compatible') {
    throw new CliError('Cannot configure sandboxed mode: invalid RUNTIME_TOOL_MODE.', hint)
  }
  const incompatible = resolveEnabledRuntimeProviders(values).flatMap((id) => {
    const matrix = evaluateRuntimeMatrix({
      runtimeProvider: id,
      runtimeToolMode: id === defaultProvider ? defaultMode : 'native',
      runtimeInstallPath: resolveProviderInstallPath(id, values),
      deploymentProfile: 'isolated',
      execBackend: 'sandbox',
      allowUnsandboxedExec: false,
    })
    return matrix.allowed ? [] : [`${id}: ${matrix.reason ?? 'not supported in sandboxed mode'}`]
  })
  if (incompatible.length > 0) {
    throw new CliError(`Cannot configure sandboxed mode with the existing runtime settings (${incompatible.join('; ')}).`, hint)
  }
}

function desiredEnv(
  layout: Layout,
  values: { port: number; publicUrl: string; repos: string[] },
  fullAccess: boolean,
  runtimeSelection?: SelectRuntimeStepResult | null,
  priorEnv?: Record<string, string>,
): Record<string, string> {
  const base: Record<string, string> = {
    DEPLOYMENT_PROFILE: 'isolated',
    EXEC_BACKEND: fullAccess ? 'local' : 'sandbox',
    ...(fullAccess ? { ALLOW_UNSANDBOXED_EXEC: '1' } : {}),
    AUTH_MODE: 'oauth21',
    HOST: '127.0.0.1',
    PORT: String(values.port),
    PUBLIC_BASE_URL: values.publicUrl,
    OAUTH_CLIENT_REGISTRY: layout.clientsDir,
    ALLOWED_REPOS: values.repos.join(','),
    DATA_DIR: layout.dataDir,
    WORKSPACE_DIR: layout.workspaceDir,
  }
  Object.assign(base, runtimeEnvOverrides(runtimeSelection ?? null, priorEnv))
  return base
}

function connectionLines(
  layout: Layout,
  port: number,
  publicUrl: string,
  client: CreateClientResult | null,
  fullAccess: boolean,
): string[] {
  const lines = [
    `MCP endpoint:  ${publicUrl.replace(/\/+$/, '')}/mcp`,
    `Local health:  http://127.0.0.1:${port}/healthz`,
    `Isolation:     ${fullAccess ? 'none (full access)' : 'bubblewrap sandbox'}`,
    `OAuth clients: ${layout.clientsDir} (manage with "rcm client create|list|revoke")`,
  ]
  if (client) {
    lines.push(`Client ID:     ${client.clientId}`)
    lines.push(`Client secret: ${client.secret}`)
    lines.push(`Secret file:   ${client.secretFile} (mode 0600, shown once)`)
  } else {
    lines.push('Create a client: rcm client create "<name>" "<exact-redirect-uri>"')
  }
  lines.push('Then point the MCP client\'s manual/advanced OAuth settings at the MCP endpoint.')
  return lines
}

export async function runSetup(argv: readonly string[]): Promise<number> {
  let parsed: ParsedFlags
  try {
    parsed = parseFlags(argv, SETUP_FLAGS)
  } catch (error) {
    return setupFailure(error, createOutput(argv.includes('--json')), argv.includes('--json'))
  }
  const json = booleanFlag(parsed.flags, 'json')
  const output = createOutput(json)
  if (booleanFlag(parsed.flags, 'help')) {
    console.log(setupHelp())
    return 0
  }
  try {
    if (process.platform === 'win32') return await (await import('./windows-setup.js')).runWindowsSetup(parsed, output)
    if (booleanFlag(parsed.flags, 'experimental-windows')) throw new CliError('--experimental-windows is only for native Windows.')
    const result = await setupInner(parsed, output)
    if (json) {
      output.jsonOut({
        ok: result.ok,
        changed: result.changed,
        service: { installed: result.serviceInstalled, started: result.serviceStarted },
        full_access: result.fullAccess,
        paths: result.paths,
        checks: result.checks,
        doctor: result.doctor,
        client: result.client,
      })
    }
    if (result.client) {
      // Secret already printed (or included in JSON) exactly once.
    }
    return result.ok ? 0 : 1
  } catch (error) {
    return setupFailure(error, output, json)
  }
}

function setupFailure(error: unknown, output: Output, json: boolean): number {
  const message = error instanceof CliError ? error.message : error instanceof Error ? error.message : String(error)
  const hint = error instanceof CliError ? error.hint : undefined
  if (json) output.jsonOut({ ok: false, error: message, hint: hint ?? null })
  else {
    output.error(message)
    if (hint) output.line(`hint: ${hint}`)
  }
  return error instanceof CliError ? error.exitCode : 1
}

export function validateLaunchAgentSetup(fullAccess: boolean | undefined, publicUrl?: string, allowPublicMacos = false): void {
  if (fullAccess === false) throw new CliError('--sandboxed (bubblewrap) is only available on Linux.')
  if (fullAccess !== true) {
    throw new CliError(
      'Installing the macOS LaunchAgent requires explicit --full-access.',
      'There is no sandbox: jobs run as the logged-in user. Use only on a trusted single-operator machine, or use rcm dev.',
    )
  }
  if (publicUrl !== undefined && !isLoopbackHostname(new URL(validatePublicUrl(publicUrl)).hostname) && !allowPublicMacos) {
    throw new CliError('The macOS LaunchAgent requires a loopback --public-url by default.', 'To explicitly accept unsandboxed remote access, use --full-access --allow-public-macos with a fixed HTTPS origin and trusted clients.')
  }
}

/** Change the backend's OAuth/MCP origin, or restore the exact pre-change configuration. */
export async function activateSetupOrigin(options: {
  envFile: string
  previousOrigin: string
  nextOrigin: string
  owner?: { uid?: number; gid?: number }
  restartAndCheck: () => Promise<void>
}): Promise<void> {
  const { envFile, previousOrigin, nextOrigin, owner, restartAndCheck } = options
  const priorText = readFileSyncOrNull(envFile)
  if (priorText === null || parseEnvText(priorText).PUBLIC_BASE_URL !== previousOrigin) {
    throw new CliError('The endpoint configuration changed since setup read it. No origin changes were made.')
  }
  const writeOptions = { mode: 0o600, ...owner }
  const nextText = mergeEnvText(priorText, { PUBLIC_BASE_URL: nextOrigin }).text
  const stamp = new Date().toISOString().replace(/[:.]/g, '')
  const backup = `${envFile}.${stamp}.${crypto.randomBytes(4).toString('hex')}.before-endpoint-change.bak`
  await fs.promises.writeFile(backup, priorText, { mode: 0o600, flag: 'wx' })
  await writeManagedFile(envFile, nextText, writeOptions)
  try {
    await restartAndCheck()
  } catch (error) {
    const failure = error instanceof Error ? error.message : String(error)
    try {
      if (readFileSyncOrNull(envFile) !== nextText) throw new CliError('The environment file was changed concurrently.')
      await writeManagedFile(envFile, priorText, writeOptions)
      await restartAndCheck()
    } catch (rollbackError) {
      const detail = rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
      throw new CliError(`Could not activate the new origin: ${failure}. Rollback could not be confirmed: ${detail}. Backup: ${backup}`)
    }
    throw new CliError(`Could not activate the new origin: ${failure}. Restored the previous configuration and confirmed local health. Backup: ${backup}`)
  }
}

async function setupInner(parsed: ParsedFlags, output: Output): Promise<SetupResult> {
  const flags = parsed.flags
  if (parsed.positional.length > 0) unknownPositionals('setup', parsed.positional)
  const nonInteractive = booleanFlag(flags, 'non-interactive')
  const isDarwin = process.platform === 'darwin'
  const isTermux = process.platform === 'android'
  const values: SetupValues = {
    prefix: stringFlag(flags, 'prefix'),
    etc: stringFlag(flags, 'etc'),
    varRoot: stringFlag(flags, 'var'),
    dataDir: stringFlag(flags, 'data'),
    port: numberFlag(flags, 'port'),
    publicUrl: stringFlag(flags, 'public-url'),
    repos: stringFlag(flags, 'repos'),
    githubTokenFile: stringFlag(flags, 'github-token-file'),
    clientName: stringFlag(flags, 'client-name'),
    clientRedirect: stringFlag(flags, 'client-redirect'),
    clientOut: stringFlag(flags, 'client-out'),
    installService: !isTermux && !booleanFlag(flags, 'no-service'),
    allowPublicMacos: booleanFlag(flags, 'allow-public-macos'),
    fullAccess: booleanFlag(flags, 'full-access') ? true : booleanFlag(flags, 'sandboxed') ? false : undefined,
  }
  if (booleanFlag(flags, 'full-access') && booleanFlag(flags, 'sandboxed')) {
    throw new CliError('--full-access and --sandboxed are mutually exclusive.')
  }
  if (isTermux && (values.fullAccess !== true || isRoot())) {
    throw new CliError('Native Termux setup must run without root and with explicit --full-access.', 'No kernel sandbox is available; use only trusted clients and repositories. Run rcm setup --full-access to accept this mode.')
  }
  if (values.allowPublicMacos && (!isDarwin || !values.installService || values.fullAccess !== true)) {
    throw new CliError('--allow-public-macos requires native macOS LaunchAgent setup with --full-access.')
  }
  if (isDarwin && values.installService) {
    validateLaunchAgentSetup(values.fullAccess)
    if (isRoot()) throw new CliError('Run macOS LaunchAgent setup as the logged-in user, not with sudo.')
  }
  const layout = layoutFromFlags({
    prefix: values.prefix,
    etc: values.etc,
    var: values.varRoot,
    data: values.dataDir,
    ...(stringFlag(flags, 'unit-dir') !== undefined ? { 'unit-dir': stringFlag(flags, 'unit-dir') } : {}),
    ...(stringFlag(flags, 'unit-name') !== undefined ? { 'unit-name': stringFlag(flags, 'unit-name') } : {}),
  })
  const explicitSandboxed = booleanFlag(flags, 'sandboxed')
  const prior = parseEnvText(readFileSyncOrNull(layout.envFile))
  if (explicitSandboxed) validateSandboxedRuntimeConfig(prior)

  let interactiveInspection: EnvironmentInspection | null = null
  if (!nonInteractive) {
    // Seed the wizard with the current installation so re-running setup does not
    // silently change the port, public URL, repository policy or isolation mode.
    if (values.port === undefined) {
      const priorPort = parsePort(prior.PORT)
      if (priorPort !== null) values.port = priorPort
    }
    if (!values.publicUrl && prior.PUBLIC_BASE_URL) values.publicUrl = prior.PUBLIC_BASE_URL
    if (!values.repos && prior.ALLOWED_REPOS) values.repos = prior.ALLOWED_REPOS
    const priorFullAccess = prior.EXEC_BACKEND === 'local' && prior.ALLOW_UNSANDBOXED_EXEC === '1'
    interactiveInspection = await collectInteractive(values, layout, prior, priorFullAccess, explicitSandboxed, isDarwin, output)
  }
  const { port, publicUrl, repos } = validateSetupValues(values, nonInteractive)
  const installService = values.installService && (process.platform === 'linux' || isDarwin)
  if (values.installService && !installService) {
    throw new CliError(
      'Service installation is supported on Linux (systemd) and macOS (launchd).',
      'Run "rcm setup --no-service" to prepare files only, or use "rcm dev" / Docker Compose.',
    )
  }
  const existingEnvText = readFileSyncOrNull(layout.envFile)
  const existingEnvValues = parseEnvText(existingEnvText)
  const existingFullAccess =
    existingEnvValues.EXEC_BACKEND === 'local' && existingEnvValues.ALLOW_UNSANDBOXED_EXEC === '1'
  if (isDarwin && installService) validateLaunchAgentSetup(values.fullAccess, publicUrl, values.allowPublicMacos)
  const fullAccess = values.fullAccess ?? existingFullAccess
  const desired = desiredEnv(layout, { port, publicUrl, repos }, fullAccess, values.runtimeSelection, existingEnvValues)
  if (values.allowPublicMacos) desired.ALLOW_PUBLIC_MACOS = '1'
  const removeKeys = [
    ...(isDarwin && !values.allowPublicMacos ? ['ALLOW_PUBLIC_MACOS'] : []),
    ...(fullAccess ? [] : ['ALLOW_UNSANDBOXED_EXEC']),
    ...runtimeEnvRemoveKeys(values.runtimeSelection ?? null),
  ]
  const merged = mergeEnvText(existingEnvText, desired, removeKeys)
  if (!fullAccess) validateSandboxedRuntimeConfig(parseEnvText(merged.text))

  if (values.clientName) {
    validateClientName(values.clientName)
    if (!values.clientRedirect) throw new CliError('--client-name requires --client-redirect.')
    if (!validManualRedirect(values.clientRedirect)) {
      throw new CliError('--client-redirect must be an exact HTTPS callback or an explicit-port HTTP loopback callback, without userinfo, fragment or callback parameters.')
    }
    if (values.clientOut && !path.isAbsolute(values.clientOut)) throw new CliError('--client-out must be an absolute path.')
  }
  if (needsRoot(layout, isDarwin ? false : installService) && !isRoot()) {
    const systemPaths = [layout.prefix, layout.etc, layout.varRoot, ...(installService ? [layout.unitDir] : [])].filter((entry) =>
      ['/etc', '/opt', '/var', '/usr', '/srv', '/root', '/boot', '/snap'].some((root) => entry === root || entry.startsWith(`${root}/`)),
    )
    if (isDarwin) {
      throw new CliError('Use user-owned setup paths on macOS.', 'Omit path overrides to use ~/Library/Application Support/remote-coding-mcp; do not run setup with sudo.')
    }
    throw new CliError(
      `rcm setup needs root to write ${[...new Set(systemPaths)].join(', ')}${installService ? ' and to manage systemd' : ''}.`,
      `Re-run with sudo, for example: sudo ${path.join(layout.root, 'bin', 'rcm.mjs')} setup ${nonInteractive ? '--non-interactive ' : ''}--prefix ${layout.prefix} --etc ${layout.etc} --var ${layout.varRoot}`,
    )
  }
  const tools = interactiveInspection ? interactiveInspection.toolchain : await detectToolchain()
  const checks = toolchainChecks(tools, installService, fullAccess)
  const existingUser = isDarwin || isTermux ? null : lookupUser(SERVICE_USER)
  if (isDarwin || isTermux || fullAccess) {
    checks.push(
      makeCheck(
        'sandbox',
        'execution isolation',
        'WARN',
        isDarwin || isTermux
          ? 'No supported kernel sandbox: jobs run as the logged-in user and can access that account’s files, credentials and network.'
          : 'full access: the bubblewrap sandbox is disabled, commands run as the service user on the host network',
        'Use only on a trusted, single-operator host.',
      ),
    )
  } else {
    const probe = interactiveInspection?.sandboxProbe ?? (await probeSandbox({ runAsUser: existingUser && isRoot() ? SERVICE_USER : undefined }))
    checks.push(
      makeCheck(
        'sandbox',
        'bubblewrap sandbox probe',
        probe.ok ? 'PASS' : installService ? 'FAIL' : 'WARN',
        probe.detail,
        probe.ok ? undefined : probe.hint,
      ),
    )
  }
  const credential: GithubToken = values.githubTokenInline
    ? {
        token: values.githubTokenInline,
        source: values.githubTokenSource === 'prompt' ? 'environment' : (values.githubTokenSource ?? 'environment'),
        file: values.githubTokenSource === 'env-file' ? layout.githubTokenFile : null,
      }
    : await resolveGithubToken(layout, values.githubTokenFile)
  if (!credential.token) {
    checks.push(
      makeCheck(
        'github',
        'GitHub credential',
        installService || isTermux ? 'FAIL' : 'WARN',
        'no GitHub credential found',
        `Provide --github-token-file, place a token in ${layout.githubTokenFile}, set GITHUB_TOKEN, or run "gh auth login".`,
      ),
    )
  } else {
    const sourceLabel =
      values.githubTokenSource === 'prompt'
        ? 'interactive input'
        : credential.source === 'env-file'
          ? layout.githubTokenFile
          : credential.source === 'github-token-file-flag'
            ? 'the supplied token file'
            : credential.source === 'gh'
              ? 'gh auth token'
              : 'GITHUB_TOKEN'
    checks.push(
      makeCheck(
        'github',
        'GitHub credential',
        'PASS',
        `credential loaded from ${sourceLabel} (not printed)`,
      ),
    )
  }
  if (installService && process.platform === 'linux' && !isReleaseLayout(layout)) {
    checks.push(
      makeCheck(
        'release',
        'release layout',
        'FAIL',
        `${layout.root} is not an installed release under ${layout.releasesDir}`,
        'Install a release first (scripts/install.sh or curl | bash), then run its bin/rcm.mjs setup.',
      ),
    )
  }
  const failed = checks.filter((check) => check.status === 'FAIL')
  if ((installService || isTermux) && failed.length > 0) {
    renderChecks(checks, output)
    const missingDeps: DependencyKey[] = []
    for (const check of failed) {
      if (check.id === 'node') missingDeps.push('node')
      else if (check.id === 'git') missingDeps.push('git')
      else if (check.id === 'ripgrep') missingDeps.push('rg')
      else if (check.id === 'bubblewrap') missingDeps.push('bwrap')
    }
    const installHint = missingDeps.length > 0 ? ` ${formatInstallHint(missingDeps)}` : ''
    throw new CliError(
      `Refusing to install: ${failed.map((check) => check.title).join(', ')} failed.`,
      `Fix the failed preflight checks and re-run setup.${installHint}`,
    )
  }
  if (!installService) {
    for (const check of checks.filter((entry) => entry.status === 'FAIL')) {
      output.warn(`${check.title}: ${check.detail} (--no-service: not fatal, but the service will not start correctly)`)
    }
  }
  if (values.allowPublicMacos && !isLoopbackHostname(new URL(publicUrl).hostname)) {
    output.warn('PUBLIC MACOS FULL ACCESS: any authorized MCP client can execute commands with your login user permissions. Use a dedicated trusted machine/account and a scoped GitHub credential.')
  }
  if (fullAccess) {
    output.warn('FULL ACCESS: there is no sandbox for workspace commands.')
    if (isDarwin || isTermux) {
      output.warn('Jobs run as the logged-in user and can access its files, credentials, OAuth registry and network. Only connect trusted clients; do not use this as a multi-tenant service.')
    } else {
      output.warn(
        `Commands run as the service user "${SERVICE_USER}" on the host network with the workspace volume writable; ` +
          'OAuth, workspace ownership and the Git broker stay enforced, but kernel-level isolation is gone.',
      )
    }
    if (values.fullAccess === true && !values.fullAccessConfirmed && !booleanFlag(flags, 'yes')) {
      if (!process.stdin.isTTY) {
        throw new CliError(
          'Enabling --full-access requires explicit confirmation.',
          isDarwin || isTermux
            ? 'Re-run with --yes only if you accept that jobs have the logged-in user’s permissions.'
            : 'Re-run with --yes to accept the loss of sandbox isolation (or pass --sandboxed to stay sandboxed).',
        )
      }
      const confirmed = await confirmAction('Enable full access without the bubblewrap sandbox?', false)
      if (!confirmed) throw new CliError('Full access was not confirmed; no changes were made.')
    } else if (values.fullAccess === undefined) {
      output.warn(isDarwin ? 'Keeping the existing full-access configuration.' : 'Keeping the existing full-access mode; pass --sandboxed to re-enable the sandbox.')
    }
  }
  if (!nonInteractive && !booleanFlag(flags, 'yes')) {
    output.line('About to configure:')
    output.line(`  prefix:        ${layout.prefix}`)
    output.line(`  config:        ${layout.etc}`)
    output.line(`  state:         ${layout.varRoot} (data ${layout.dataDir}, workspaces ${layout.workspaceDir})`)
    output.line(`  listen:        127.0.0.1:${port}`)
    output.line(`  public URL:    ${publicUrl}`)
    output.line(`  repositories:  ${repos.join(',')}`)
    output.line(`  isolation:     ${fullAccess ? 'NONE (full access)' : 'bubblewrap sandbox'}`)
    output.line(`  GitHub token:  ${credential.token ? 'available (not printed)' : 'MISSING'}`)
    output.line(isTermux ? '  service:       foreground (rcm serve)' : `  ${isDarwin ? 'LaunchAgent:  ' : 'systemd unit: '} ${installService ? 'install and start' : 'skip (--no-service)'}`)
    output.line(`  OAuth client:  ${values.clientName ? values.clientName : values.connectGeminiNow ? 'Gemini (reuse or register)' : 'not created'}`)
    if (!(await confirmAction('Proceed with these settings?', false))) {
      output.line('Aborted.')
      throw new CliError('Setup cancelled.', 'Re-run when ready; no changes were made.')
    }
  }
  if (values.httpsStep) {
    const endpoint = await applyConfigureHttpsStep(values.httpsStep, { output })
    if (endpoint.status === 'failed') throw new CliError(endpoint.error)
  }
  const serviceUser = installService && !isDarwin
    ? await ensureServiceUser(SERVICE_USER)
    : (() => {
        const found = !isDarwin && !isTermux ? lookupUser(SERVICE_USER) : null
        return found ? { ...found, created: false } : { name: SERVICE_USER, uid: currentUid(), gid: currentGid(), created: false }
      })()
  const rootOwner = ownerForRoot()
  const serviceOwner = ownerForService(serviceUser.uid, serviceUser.gid)
  const registryOwner = isRoot() ? { uid: 0, gid: serviceUser.gid } : {}
  const changed: string[] = []
  const record = (label: string, state: FileState) => {
    if (state !== 'unchanged') changed.push(`${label}:${state}`)
  }
  record('prefix', await ensureDir(layout.prefix, { mode: 0o755, ...rootOwner }))
  record('releases', await ensureDir(layout.releasesDir, { mode: 0o755, ...rootOwner }))
  record('etc', await ensureDir(layout.etc, { mode: 0o700, ...rootOwner }))
  record('clients', await ensureDir(layout.clientsDir, { mode: isDarwin || isTermux ? 0o700 : 0o2750, ...registryOwner }))
  record('client-secrets', await ensureDir(layout.clientSecretsDir, { mode: 0o700, ...rootOwner }))
  record('var', await ensureDir(layout.varRoot, { mode: 0o700, ...serviceOwner }))
  record('data', await ensureDir(layout.dataDir, { mode: 0o700, ...serviceOwner }))
  record('workspaces', await ensureDir(layout.workspaceDir, { mode: 0o700, ...serviceOwner }))
  const existingPassword = readFileSyncOrNull(layout.ownerPasswordFile)
  if (existingPassword === null || existingPassword.trim() === '') {
    const password = crypto.randomBytes(32).toString('hex')
    record('owner-password', await writeManagedFile(layout.ownerPasswordFile, `${password}\n`, { mode: 0o600, ...rootOwner }))
  } else {
    record('owner-password', await writeManagedFile(layout.ownerPasswordFile, existingPassword, { mode: 0o600, ...rootOwner }))
  }
  if (credential.token) {
    record('github-token', await writeManagedFile(layout.githubTokenFile, `${credential.token}\n`, { mode: 0o600, ...rootOwner }))
  }
  record('env', await writeManagedFile(layout.envFile, merged.text, { mode: 0o600, ...rootOwner }))
  if (merged.changedKeys.length > 0) {
    output.note(`updated isolated.env keys: ${merged.changedKeys.join(', ')} (EXEC_BACKEND=${fullAccess ? 'local' : 'sandbox'})`)
  }
  let needsRestart = changed.length > 0
  let installedPlistPath: string | null = null
  if (installService && isDarwin) {
    const entryScript = path.join(layout.root, 'dist', 'src', 'index.js')
    if (!fs.existsSync(entryScript)) {
      throw new CliError(`Build output is missing dist/src/index.js under ${layout.root}.`, 'Run "npm run build" and re-run "rcm setup".')
    }
    const credsDir = path.join(layout.etc, 'credentials')
    record('credentials-dir', await ensureDir(credsDir, { mode: 0o700 }))
    const ownerPw = readFileSyncOrNull(layout.ownerPasswordFile)
    if (ownerPw) {
      record('cred-owner-password', await writeManagedFile(path.join(credsDir, 'oauth-owner-password'), ownerPw, { mode: 0o600 }))
    }
    const ghTok = readFileSyncOrNull(layout.githubTokenFile)
    if (ghTok) {
      record('cred-github-token', await writeManagedFile(path.join(credsDir, 'github-token'), ghTok, { mode: 0o600 }))
    }
    const { stdoutLog, stderrLog } = launchdLogPaths(layout.dataDir)
    record('launchd-logs-dir', await ensureDir(path.dirname(stdoutLog), { mode: 0o700 }))
    const plistPath = launchdPlistPath()
    fs.mkdirSync(path.dirname(plistPath), { recursive: true, mode: 0o700 })
    const plistContent = renderLaunchdPlist({
      label: LAUNCHD_LABEL,
      nodePath: process.execPath,
      entryScript,
      workingDirectory: layout.root,
      env: renderLaunchdEnvironment(parseEnvText(merged.text), credsDir, process.env.PATH),
      stdoutLog,
      stderrLog,
    })
    record('launchd-plist', await writeManagedFile(plistPath, plistContent, { mode: 0o600 }))
    installedPlistPath = plistPath
    if (changed.length > 0 || !(await getLaunchdStatus(LAUNCHD_LABEL)).running) {
      output.note(`loading LaunchAgent ${LAUNCHD_LABEL} (${plistPath})`)
      await launchdBootstrap(plistPath, LAUNCHD_LABEL)
    }
  } else if (installService) {
    if (!fs.existsSync(path.join(layout.root, 'dist', 'src', 'index.js'))) {
      throw new CliError(`Release is missing dist/src/index.js under ${layout.root}.`, 'Reinstall the release.')
    }
    const releaseNode = path.join(layout.root, 'bin', 'node')
    if (!fs.existsSync(releaseNode)) {
      const source = fs.realpathSync(process.execPath)
      fs.mkdirSync(path.dirname(releaseNode), { recursive: true, mode: 0o755 })
      fs.copyFileSync(source, releaseNode)
      fs.chmodSync(releaseNode, 0o755)
      output.note(`installed the Node runtime into ${releaseNode}`)
      needsRestart = true
    }
    const nodeProbe = await run(releaseNode, ['--version'], { timeoutMs: 15_000 })
    const releaseNodeVersion = parseVersion(nodeProbe.stdout)
    if (nodeProbe.code !== 0 || !nodeVersionOk(releaseNodeVersion)) {
      throw new CliError(`The release runtime ${releaseNode} is not Node >= 20.19 (${releaseNodeVersion ? releaseNodeVersion.join('.') : 'unknown'}).`)
    }
    const templatePath = path.join(layout.root, 'deploy', 'remote-coding-mcp-isolated.service')
    const template = readFileSyncOrNull(templatePath)
    if (template === null) throw new CliError(`The systemd unit template is missing at ${templatePath}.`)
    ensureUnitDir(layout)
    const unitText = renderUnit(template, layout, 'service')
    record('unit', await writeManagedFile(layout.unitFile, unitText, { mode: 0o644, ...rootOwner }))
    if (changed.some((entry) => entry.startsWith('unit:'))) needsRestart = true
    const systemctl = which('systemctl')
    if (!systemctl) throw new CliError('systemctl is not available; cannot install the service.')
    const reload = await run(systemctl, ['daemon-reload'], { timeoutMs: 30_000 })
    if (reload.code !== 0) throw new CliError(`systemctl daemon-reload failed: ${firstLine(reload.stderr)}`)
    const enable = await run(systemctl, ['enable', `${layout.unitName}.service`], { timeoutMs: 30_000 })
    if (enable.code !== 0) throw new CliError(`systemctl enable failed: ${firstLine(enable.stderr)}`)
    const activeCheck = await run(systemctl, ['is-active', '--quiet', `${layout.unitName}.service`], { timeoutMs: 15_000 })
    if (activeCheck.code !== 0) needsRestart = true
    if (needsRestart) {
      output.note(`starting ${layout.unitName}.service`)
      const restart = await run(systemctl, ['restart', `${layout.unitName}.service`], { timeoutMs: 60_000 })
      if (restart.code !== 0) throw new CliError(`systemctl restart failed: ${firstLine(restart.stderr) || `exit ${restart.code}`}`)
    }
    record('cli-link', ensureCliLink(layout, output))
  }
  const env = loadServerEnv(layout)
  let serviceStarted = false
  if (installService) {
    const health = await waitForHealth(port, { timeoutMs: 45_000 })
    if (!health.ok) {
      if (isDarwin) {
        throw new CliError(
          `The LaunchAgent did not become healthy: ${health.lastError ?? 'no health response'}`,
          'Inspect the local logs with "rcm logs --lines 100".',
        )
      }
      const journal = await run(which('journalctl') ?? 'journalctl', ['-u', `${layout.unitName}.service`, '-n', '20', '--no-pager'], {
        timeoutMs: 15_000,
      })
      throw new CliError(
        `The service did not become healthy: ${health.lastError ?? 'no health response'}`,
        `Inspect the journal with "rcm logs --lines 100".${journal.stdout.trim() ? `\n${journal.stdout.trim().split('\n').slice(-6).join('\n')}` : ''}`,
      )
    }
    serviceStarted = true
    const expectedExec = fullAccess ? 'local' : 'sandbox'
    if (health.health?.execBackend !== expectedExec) {
      throw new CliError(
        `The service reports exec_backend=${health.health?.execBackend ?? 'unknown'} but ${expectedExec} was selected.`,
        'Check isolated.env; setup refuses to leave the service in an unexpected isolation mode.',
      )
    }
    if (health.health?.version && health.health.version !== layout.version) {
      output.warn(
        `healthz reports version ${health.health.version} but package.json says ${layout.version}; the release was built with a different SERVICE_VERSION.`,
      )
    }
  }
  let client: CreateClientResult | null = null
  let geminiConnect: ConnectGeminiResult | null = null
  if (values.clientName && values.clientRedirect) {
    client = await createClient({
      layout,
      name: values.clientName,
      redirectUri: values.clientRedirect,
      outFile: values.clientOut,
      output,
    })
  } else if (values.connectGeminiNow) {
    geminiConnect = await connectGemini({
      layout,
      output,
      redirectUri: values.geminiRedirect,
      clientId: values.geminiClientId,
      outFile: values.clientOut,
    })
  }

  let endpointVerification: PublicEndpointVerification | null = null
  let activePublicUrl = publicUrl
  if (serviceStarted && !isLoopbackHostname(new URL(activePublicUrl).hostname)) {
    endpointVerification = await verifyPublicEndpoint(activePublicUrl)
    if (!endpointVerification.ok && !nonInteractive && !output.json && process.stdin.isTTY) {
      const retryPrompter = new Prompter()
      try {
        while (endpointVerification && !endpointVerification.ok) {
          output.line('')
          output.warn(`Public HTTPS verification did not pass yet: ${endpointVerification.summary}`)
          renderEndpointVerification(endpointVerification, output, '  ')
          const action = await retryPrompter.choose<'retry' | 'edit' | 'continue'>(
            'How would you like to proceed with HTTPS verification?',
            [
              { value: 'retry', label: 'Retry verification', detail: 're-check DNS, TLS, /healthz, OAuth, /mcp' },
              { value: 'edit', label: 'Edit HTTPS / domain configuration', detail: 'update domain or proxy in place' },
              { value: 'continue', label: 'Continue without passing verification', detail: 'you can re-check later with "rcm doctor"' },
            ],
            'retry',
          )
          if (action === 'continue') break
          if (action === 'edit') {
            const newPlan = await runConfigureHttpsStep({
              layout,
              port: env.port,
              prompter: retryPrompter,
              output,
              existingPublicUrl: activePublicUrl,
              isDarwin,
            })
            const applied = await applyConfigureHttpsStep(newPlan, {
              output,
              activateOrigin: async (nextOrigin) => {
                if (nextOrigin === activePublicUrl) return
                if (isDarwin) throw new CliError('Re-run setup to change the macOS LaunchAgent origin.')
                const systemctl = trustedRootExecutable(['/usr/bin/systemctl', '/bin/systemctl'])
                if (!systemctl) throw new CliError('A trusted systemctl is required to change the running service origin.')
                await activateSetupOrigin({
                  envFile: layout.envFile,
                  previousOrigin: activePublicUrl,
                  nextOrigin,
                  owner: rootOwner,
                  restartAndCheck: async () => {
                    serviceStarted = false
                    const restart = await run(systemctl, ['restart', `${layout.unitName}.service`], {
                      timeoutMs: 60_000,
                      env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin' },
                    })
                    if (restart.timedOut || restart.code !== 0) {
                      throw new CliError(`systemctl restart failed: ${restart.timedOut ? 'timed out' : firstLine(restart.stderr) || `exit ${restart.code}`}`)
                    }
                    const health = await waitForHealth(env.port, { timeoutMs: 30_000, expectedVersion: layout.version })
                    if (!health.ok || health.health?.execBackend !== (fullAccess ? 'local' : 'sandbox')) {
                      throw new CliError(`The service did not become healthy in the expected isolation mode: ${health.lastError ?? 'unexpected health response'}.`)
                    }
                    serviceStarted = true
                  },
                })
              },
            })
            if (applied.status === 'failed') {
              output.warn(applied.error)
              if (!serviceStarted) break
              continue
            }
            if (applied.publicUrl !== activePublicUrl || applied.applied || applied.snippetPath) changed.push('endpoint:updated')
            activePublicUrl = applied.publicUrl
          }
          endpointVerification = isLoopbackHostname(new URL(activePublicUrl).hostname)
            ? null
            : await verifyPublicEndpoint(activePublicUrl)
        }
      } finally {
        retryPrompter.close()
      }
    }
  }

  const doctor = await runDoctor(layout, { serviceUser: SERVICE_USER })
  if (!output.json) renderDoctorReport(doctor, output)
  const result: SetupResult = {
    ok: installService ? serviceStarted && doctor.ok : true,
    changed: changed.length > 0 || client !== null || (geminiConnect !== null && geminiConnect.status !== 'reused'),
    serviceInstalled: installService,
    serviceStarted,
    fullAccess,
    checks,
    doctor,
    ...(client
      ? {
          client: {
            client_id: client.clientId,
            redirect_uri: client.redirectUri,
            secret_file: client.secretFile,
            client_secret: client.secret,
          },
        }
      : {}),
    paths: {
      prefix: layout.prefix,
      etc: layout.etc,
      var: layout.varRoot,
      data: layout.dataDir,
      workspaces: layout.workspaceDir,
      clients: layout.clientsDir,
      env_file: layout.envFile,
      unit_file: installedPlistPath ?? layout.unitFile,
      current: layout.currentLink,
    },
  }
  if (!output.json) {
    const mcpUrl = `${activePublicUrl.replace(/\/+$/, '')}/mcp`
    const firstRepo = repos[0] === '*' ? 'owner/repo' : repos[0]
    output.line('')
    output.line(installService ? 'Setup summary:' : 'Setup summary (files only; --no-service):')
    if (serviceStarted) {
      output.line(`  ✓ Service running locally (http://127.0.0.1:${env.port}/healthz)`)
    } else {
      output.line(`  ! Service not started (${installService ? 'check rcm logs' : '--no-service'})`)
    }
    if (endpointVerification) {
      if (endpointVerification.ok) {
        output.line(`  ✓ Public HTTPS endpoint verified (${activePublicUrl})`)
      } else {
        output.line(`  ! Public HTTPS endpoint not verified yet (${endpointVerification.summary})`)
        renderEndpointVerification(endpointVerification, output, '    ')
      }
    } else if (isLoopbackHostname(new URL(activePublicUrl).hostname)) {
      output.line(`  ! Endpoint is loopback (${activePublicUrl}); public HTTPS not configured`)
    } else {
      output.line(`  ! Public HTTPS endpoint configured (${activePublicUrl}), not yet verified`)
    }
    if (geminiConnect) {
      output.line('')
      renderConnectSummary(
        { ...geminiConnect, mcpUrl, serviceHealthy: serviceStarted },
        output,
        { interactive: !nonInteractive && process.stdin.isTTY && process.stdout.isTTY },
      )
      // [6/6] Real-time connection confirmation
      if (!nonInteractive && !booleanFlag(flags, 'no-wait') && serviceStarted && geminiConnect.status !== 'existing-secret-missing' && process.stdin.isTTY) {
        output.line('')
        printSetupStep(6, SETUP_STEP_TITLES.length, SETUP_STEP_TITLES[5], output)
        await waitForGeminiConnection({
          port: env.port,
          clientId: geminiConnect.clientId,
          dataDir: env.dataDir,
          output,
        })
      }
    } else if (client) {
      output.line(`  ✓ OAuth client "${client.clientName}" registered (waiting for client connection)`)
      output.line('')
      output.line(`MCP URL:         ${mcpUrl}`)
      output.line(`Client ID:       ${client.clientId}`)
      output.line(`Client secret:   ${client.secret}`)
      output.line(`Secret file:     ${client.secretFile} (mode 0600, shown once)`)
    } else {
      output.line('  ! No Gemini client registered yet — run "rcm connect"')
      output.line('')
      for (const line of connectionLines(layout, env.port, activePublicUrl, client, fullAccess)) output.line(line)
    }

    output.line('')
    output.line('Try this first prompt in Gemini after connecting:')
    output.line(`  "List my allowed repositories and open a workspace for ${firstRepo}."`)
    output.line('')
    if (installService) {
      output.line('Useful commands:')
      output.line('  rcm status               (check service, endpoint and Gemini registration)')
      output.line('  rcm connect              (view or rotate Gemini App connection details)')
      output.line('  rcm doctor               (read-only full diagnostic check)')
    } else {
      if (isTermux) {
        output.line('Run rcm serve to start the configured OAuth service in the foreground.')
      } else if (isDarwin) {
        output.line('The LaunchAgent was not installed. Re-run without --no-service and with --full-access to install it.')
      } else {
        output.line('The systemd unit, service user and release runtime were not installed.')
        output.line('Re-run without --no-service from an installed release to start the service.')
      }
    }
  }
  return result
}
