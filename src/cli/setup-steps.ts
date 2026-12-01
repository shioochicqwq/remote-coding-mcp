import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { detectDistro, formatInstallHint, type DependencyKey, type DistroInfo } from './deps.js'
import { getLaunchdStatus, LAUNCHD_LABEL } from './launchd.js'
import { SERVICE_USER, type Layout } from './layout.js'
import {
  detectToolchain,
  lookupUser,
  nodeVersionOk,
  probeSandbox,
  REQUIRED_BWRAP,
  REQUIRED_GIT,
  type SandboxProbe,
  type Toolchain,
} from './probe.js'
import { PROVIDER_PATH_ENV_KEY, resolveEnabledRuntimeProviders, resolveProviderInstallPath } from './runtime.js'
import {
  detectSudoUser,
  fetchHealth,
  isServiceRunning,
  loadServerEnv,
  probeGhCliAuth,
  readExplicitGithubToken,
  systemctlShow,
  validateAllowedRepos,
  type GhAuthProbe,
  type ServerEnv,
} from './serverenv.js'
import {
  CliError,
  httpRequest,
  isExecutableFile,
  isRoot,
  parseVersion,
  readFileSyncOrNull,
  run,
  versionAtLeast,
  which,
  type Output,
  type PromptChoice,
  type Prompter,
} from './util.js'
import {
  evaluateRuntimeMatrix,
  type RuntimeProbe,
  type RuntimeProviderId,
  type RuntimeToolMode,
} from '../runtime/provider.js'
export { detectSudoUser, probeGhCliAuth, type GhAuthProbe } from './serverenv.js'

export const SETUP_STEP_TITLES = [
  'Check environment',
  'Connect GitHub',
  'Select coding runtime',
  'Configure HTTPS endpoint',
  'Connect Gemini',
] as const

export function printSetupBanner(output: Output): void {
  output.line('Remote Coding MCP — Setup')
  output.line('')
}

export function printSetupStep(step: number, total: number, title: string, output: Output): void {
  output.line(`[${step}/${total}] ${title}`)
}

// ---------------------------------------------------------------------------
// Step 1: Check environment & loopback port resolution
// ---------------------------------------------------------------------------

export interface PortResolution {
  preferredPort: number
  port: number
  conflict: boolean
  inUseByRcm: boolean
  suggestedPort: number | null
}

/** Test whether 127.0.0.1:<port> can be bound right now. */
export function isLoopbackPortAvailable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.unref()
    server.once('error', () => {
      resolve(false)
    })
    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
      server.close(() => resolve(true))
    })
  })
}

async function defaultIsOwnedByRcm(port: number): Promise<boolean> {
  const probe = await fetchHealth(port, 1200)
  return probe.status === 200 && probe.health?.service === 'remote-coding-mcp'
}

/**
 * Verify whether `preferredPort` is available on 127.0.0.1.
 * If already in use by Remote Coding MCP itself, reuse it (idempotent).
 * If occupied by another service, suggest the next available loopback port
 * without ever stopping the other process.
 */
export async function resolveLoopbackPort(
  preferredPort: number,
  options: {
    checkPortAvailable?: (port: number) => Promise<boolean>
    isOwnedByRcm?: (port: number) => Promise<boolean>
    maxAttempts?: number
  } = {},
): Promise<PortResolution> {
  const checkAvailable = options.checkPortAvailable ?? isLoopbackPortAvailable
  const isOwned = options.isOwnedByRcm ?? defaultIsOwnedByRcm
  const maxAttempts = options.maxAttempts ?? 50

  if (await checkAvailable(preferredPort)) {
    return {
      preferredPort,
      port: preferredPort,
      conflict: false,
      inUseByRcm: false,
      suggestedPort: null,
    }
  }

  if (await isOwned(preferredPort)) {
    return {
      preferredPort,
      port: preferredPort,
      conflict: false,
      inUseByRcm: true,
      suggestedPort: null,
    }
  }

  for (let offset = 1; offset <= maxAttempts; offset += 1) {
    const candidate = preferredPort + offset
    if (candidate > 65535) break
    if (await checkAvailable(candidate)) {
      return {
        preferredPort,
        port: candidate,
        conflict: true,
        inUseByRcm: false,
        suggestedPort: candidate,
      }
    }
  }

  return {
    preferredPort,
    port: preferredPort,
    conflict: true,
    inUseByRcm: false,
    suggestedPort: null,
  }
}

export interface EnvironmentInspection {
  distro: DistroInfo
  toolchain: Toolchain
  existingEnv: ServerEnv
  serviceRunning: boolean
  sandboxProbe: SandboxProbe | null
  portResolution: PortResolution
  missingDeps: DependencyKey[]
  fullAccess: boolean
  isDarwin: boolean
}

export async function inspectEnvironment(
  layout: Layout,
  options: {
    preferredPort: number
    installService: boolean
    fullAccess: boolean
    isDarwin?: boolean
  },
): Promise<EnvironmentInspection> {
  const isDarwin = options.isDarwin ?? process.platform === 'darwin'
  const distro = detectDistro()
  const existingEnv = loadServerEnv(layout)
  const existingUser = isDarwin ? null : lookupUser(SERVICE_USER)

  const [toolchain, portResolution, sandboxProbe, serviceRunning] = await Promise.all([
    detectToolchain(),
    resolveLoopbackPort(options.preferredPort),
    isDarwin || options.fullAccess
      ? Promise.resolve(null)
      : probeSandbox({ runAsUser: existingUser && isRoot() ? SERVICE_USER : undefined }),
    (async () => {
      if (isDarwin) {
        try {
          return (await getLaunchdStatus(LAUNCHD_LABEL)).running
        } catch {
          return false
        }
      }
      const shown = await systemctlShow(layout.unitName)
      return shown.ok && isServiceRunning(shown.fields)
    })(),
  ])

  const missingDeps: DependencyKey[] = []
  const nodeVersion = parseVersion(process.version)
  if (!nodeVersionOk(nodeVersion)) missingDeps.push('node')
  if (!toolchain.git.path) missingDeps.push('git')
  if (!toolchain.rg.path) missingDeps.push('rg')
  if (!isDarwin && !options.fullAccess) {
    const bwrapOk =
      toolchain.bwrap.path !== null &&
      toolchain.bwrap.versionNumbers !== null &&
      versionAtLeast(toolchain.bwrap.versionNumbers, REQUIRED_BWRAP)
    if (!bwrapOk) missingDeps.push('bwrap')
  }

  return {
    distro,
    toolchain,
    existingEnv,
    serviceRunning,
    sandboxProbe,
    portResolution,
    missingDeps,
    fullAccess: options.fullAccess,
    isDarwin,
  }
}

export function formatEnvironmentLines(inspection: EnvironmentInspection): string[] {
  const lines: string[] = []
  lines.push(`✓ ${inspection.distro.label} detected`)

  if (inspection.missingDeps.length === 0) {
    const gitWarn =
      inspection.toolchain.git.versionNumbers !== null &&
      !versionAtLeast(inspection.toolchain.git.versionNumbers, REQUIRED_GIT)
    if (gitWarn) {
      lines.push(`! Required dependencies available (Git ${inspection.toolchain.git.version ?? 'unknown'} is below recommended >= ${REQUIRED_GIT.join('.')})`)
    } else {
      lines.push('✓ Required dependencies available')
    }
  } else {
    lines.push(`✗ Missing required dependencies: ${inspection.missingDeps.join(', ')}`)
    const hint = formatInstallHint(inspection.missingDeps)
    if (hint) lines.push(`  ${hint}`)
  }

  if (inspection.isDarwin) {
    lines.push('! macOS user LaunchAgent mode (no bubblewrap sandbox)')
  } else if (inspection.fullAccess) {
    lines.push('! Full-access mode selected (bubblewrap sandbox disabled)')
  } else if (inspection.sandboxProbe?.ok) {
    lines.push('✓ Native sandbox available')
  } else {
    lines.push(`✗ Native sandbox unavailable: ${inspection.sandboxProbe?.detail ?? 'probe failed'}`)
    if (inspection.sandboxProbe?.hint) lines.push(`  ${inspection.sandboxProbe.hint}`)
  }

  if (inspection.portResolution.inUseByRcm) {
    lines.push(`✓ Loopback port ${inspection.portResolution.port} in use by existing Remote Coding MCP (reusing)`)
  } else if (inspection.portResolution.conflict) {
    if (inspection.portResolution.suggestedPort !== null) {
      lines.push(`! Loopback port ${inspection.portResolution.preferredPort} is in use; suggesting port ${inspection.portResolution.suggestedPort}`)
    } else {
      lines.push(`✗ Loopback port ${inspection.portResolution.preferredPort} is in use and no nearby free port was found`)
    }
  } else {
    lines.push(`✓ Loopback port ${inspection.portResolution.port} available`)
  }

  if (inspection.existingEnv.envFileExists) {
    lines.push(`✓ Existing configuration found (${inspection.serviceRunning ? 'service running' : 'service stopped'})`)
  }

  return lines
}

// ---------------------------------------------------------------------------
// Step 2: Connect GitHub (sudo-aware gh detection, hidden token input, API check)
// ---------------------------------------------------------------------------

export interface GithubDiscovery {
  explicitFile: { path: string; token: string } | null
  stored: { path: string; token: string } | null
  envToken: string | null
  ghAvailable: boolean
  ghCurrent: GhAuthProbe
  ghSudoUser: GhAuthProbe | null
  sudoUser: string | null
}

export interface GithubVerificationResult {
  status: 'valid' | 'invalid' | 'unreachable'
  login?: string
  reason?: string
}

export async function discoverGithubCredentials(
  layout: Layout,
  options: {
    explicitFile?: string
    env?: NodeJS.ProcessEnv
    isRootFn?: () => boolean
    runFn?: typeof run
    ghPath?: string | null
    runuserPath?: string | null
  } = {},
): Promise<GithubDiscovery> {
  const env = options.env ?? process.env
  const isRootFn = options.isRootFn ?? isRoot
  const sudoUser = detectSudoUser(env, isRootFn)

  if (options.explicitFile !== undefined) {
    return {
      explicitFile: readExplicitGithubToken(options.explicitFile),
      stored: null,
      envToken: null,
      ghAvailable: false,
      ghCurrent: { available: false, loggedIn: false, token: null, asUser: null },
      ghSudoUser: null,
      sudoUser,
    }
  }

  let stored: { path: string; token: string } | null = null
  const storedRaw = readFileSyncOrNull(layout.githubTokenFile)
  if (storedRaw !== null) {
    const token = storedRaw.trim()
    if (token && !/\s/.test(token)) {
      stored = { path: layout.githubTokenFile, token }
    }
  }

  const envTokenRaw = env.GITHUB_TOKEN?.trim()
  const envToken = envTokenRaw && !/\s/.test(envTokenRaw) ? envTokenRaw : null

  const probeOptions = { env, runFn: options.runFn, ghPath: options.ghPath, isRootFn, runuserPath: options.runuserPath }
  const ghCurrent = await probeGhCliAuth(probeOptions)
  const ghSudoUser = sudoUser ? await probeGhCliAuth({ ...probeOptions, asUser: sudoUser }) : null

  return {
    explicitFile: null,
    stored,
    envToken,
    ghAvailable: ghCurrent.available || (ghSudoUser?.available ?? false),
    ghCurrent,
    ghSudoUser,
    sudoUser,
  }
}

/** Lightweight GitHub API /user probe to confirm token validity without ever logging the token. */
export async function verifyGithubToken(
  token: string,
  options: {
    apiBaseUrl?: string
    httpRequestFn?: typeof httpRequest
  } = {},
): Promise<GithubVerificationResult> {
  const apiBase = (options.apiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '')
  const req = options.httpRequestFn ?? httpRequest
  try {
    const res = await req(`${apiBase}/user`, {
      method: 'GET',
      timeoutMs: 8_000,
      maxBytes: 64 * 1024,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'remote-coding-mcp-cli',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    })
    if (res.status === 200) {
      let login: string | undefined
      try {
        const parsed = JSON.parse(res.body) as { login?: unknown }
        if (typeof parsed.login === 'string' && parsed.login.trim()) {
          login = parsed.login.trim()
        }
      } catch {
        // ignore JSON parse issues on 200
      }
      return { status: 'valid', login }
    }
    if (res.status === 401 || res.status === 403) {
      return { status: 'invalid', reason: `GitHub API rejected the token (HTTP ${res.status}).` }
    }
    return { status: 'unreachable', reason: `GitHub API returned HTTP ${res.status}.` }
  } catch (error) {
    return {
      status: 'unreachable',
      reason: error instanceof Error ? error.message : String(error),
    }
  }
}

export type GithubAuthMethod = 'explicit-file' | 'existing' | 'environment' | 'gh-current' | 'gh-sudo' | 'manual-token'

export interface ConnectGithubStepResult {
  token: string
  source: 'github-token-file-flag' | 'env-file' | 'environment' | 'gh' | 'prompt'
  repos: string[]
  verification: GithubVerificationResult
}

export async function runConnectGithubStep(options: {
  layout: Layout
  prompter: Pick<Prompter, 'ask' | 'askSecret' | 'askYesNo' | 'choose'>
  output: Output
  existingRepos?: string
  explicitTokenFile?: string
  verifyToken?: typeof verifyGithubToken
  discovery?: GithubDiscovery
}): Promise<ConnectGithubStepResult> {
  const { layout, prompter, output } = options
  const verify = options.verifyToken ?? verifyGithubToken
  const discovery = options.discovery ?? (await discoverGithubCredentials(layout, { explicitFile: options.explicitTokenFile }))

  let token: string | null = null
  let source: ConnectGithubStepResult['source'] = 'prompt'
  let verification: GithubVerificationResult = { status: 'unreachable' }

  if (discovery.explicitFile) {
    token = discovery.explicitFile.token
    source = 'github-token-file-flag'
    verification = await verify(token)
    if (verification.status === 'valid') {
      output.line(`✓ GitHub token loaded from ${discovery.explicitFile.path}${verification.login ? ` (@${verification.login})` : ''}`)
    } else if (verification.status === 'invalid') {
      throw new CliError(
        `GitHub token in ${discovery.explicitFile.path} is invalid: ${verification.reason ?? 'unauthorized'}`,
        'Generate a valid Personal Access Token with repository access and update the token file.',
      )
    } else {
      output.line(`✓ GitHub token loaded from ${discovery.explicitFile.path} (API verification skipped: ${verification.reason ?? 'offline'})`)
    }
  } else {
    while (!token) {
      const choices: PromptChoice<GithubAuthMethod>[] = []
      if (discovery.stored) {
        choices.push({
          value: 'existing',
          label: 'Use existing credentials',
          detail: discovery.stored.path,
        })
      }
      if (discovery.envToken) {
        choices.push({
          value: 'environment',
          label: 'Use GITHUB_TOKEN from environment',
        })
      }
      if (discovery.ghSudoUser?.loggedIn) {
        choices.push({
          value: 'gh-sudo',
          label: `Import from GitHub CLI (user: ${discovery.sudoUser})`,
          detail: 'requires confirmation',
        })
      }
      if (discovery.ghCurrent.loggedIn) {
        choices.push({
          value: 'gh-current',
          label: 'Use GitHub CLI credentials',
          detail: 'gh auth token',
        })
      }
      choices.push({
        value: 'manual-token',
        label: 'Enter a GitHub token',
        detail: 'hidden input',
      })

      const defaultChoice = choices[0]!.value
      const picked = choices.length === 1
        ? choices[0]!.value
        : await prompter.choose<GithubAuthMethod>('How should Remote Coding MCP authenticate with GitHub?', choices, defaultChoice)

      let candidate: string | null = null
      let candidateSource: ConnectGithubStepResult['source'] = 'prompt'

      if (picked === 'existing' && discovery.stored) {
        candidate = discovery.stored.token
        candidateSource = 'env-file'
      } else if (picked === 'environment' && discovery.envToken) {
        candidate = discovery.envToken
        candidateSource = 'environment'
      } else if (picked === 'gh-sudo' && discovery.ghSudoUser?.token) {
        const confirmed = await prompter.askYesNo(
          `Import GitHub CLI token from sudo user "${discovery.sudoUser}" into ${layout.githubTokenFile} (mode 0600)?`,
          false,
        )
        if (!confirmed) {
          output.line('Skipped importing sudo user credentials.')
          continue
        }
        candidate = discovery.ghSudoUser.token
        candidateSource = 'gh'
      } else if (picked === 'gh-current' && discovery.ghCurrent.token) {
        candidate = discovery.ghCurrent.token
        candidateSource = 'gh'
      } else {
        if (!discovery.ghAvailable) {
          output.line('Tip: create a Fine-grained or Classic Personal Access Token at https://github.com/settings/tokens')
        }
        const entered = await prompter.askSecret('GitHub Personal Access Token (input hidden)')
        if (!entered) {
          output.warn('Token cannot be empty.')
          continue
        }
        if (/\s/.test(entered)) {
          output.warn('Token must not contain whitespace.')
          continue
        }
        candidate = entered
        candidateSource = 'prompt'
      }

      if (!candidate) continue
      const check = await verify(candidate)
      if (check.status === 'invalid') {
        output.warn(check.reason ?? 'GitHub token is invalid.')
        output.line('Please choose another credential or enter a valid token.')
        continue
      }
      token = candidate
      source = candidateSource
      verification = check
      if (check.status === 'valid') {
        output.line(`✓ GitHub authentication verified${check.login ? ` (@${check.login})` : ''}`)
      } else {
        output.line(`! GitHub token saved (could not reach api.github.com to verify: ${check.reason ?? 'network unavailable'})`)
      }
    }
  }

  // Allowed repositories: reuse existing on re-run, otherwise require explicit owner/repo (no '*' default).
  let repos: string[] | null = null
  while (!repos) {
    const rawRepos = await prompter.ask(
      'Allowed repositories (exact owner/repo, comma separated)',
      options.existingRepos || undefined,
    )
    try {
      repos = validateAllowedRepos(rawRepos)
    } catch (error) {
      output.warn(error instanceof CliError ? error.message : String(error))
      if (error instanceof CliError && error.hint) output.line(`  ${error.hint}`)
    }
  }
  output.line(`✓ Repository scope: ${repos.join(', ')}`)

  return { token, source, repos, verification }
}

// ---------------------------------------------------------------------------
// Step 3: Select coding runtime (filesystem discovery + strict isolation matrix)
// ---------------------------------------------------------------------------

export interface RuntimeChoice {
  id: RuntimeProviderId
  label: string
  statusText: string
  probe: RuntimeProbe
  compatibleInCurrentMode: boolean
  requiresFullAccess: boolean
  incompatibilityReason: string | null
  installPath: string | null
}

const RUNTIME_LABELS: Record<RuntimeProviderId, string> = {
  native: 'Native',
  pi: 'Pi',
  codex: 'Codex',
  dsh: 'DSH',
}

const RUNTIME_ORDER: readonly RuntimeProviderId[] = ['native', 'pi', 'codex', 'dsh']
const PI_PACKAGES = ['@earendil-works/pi-coding-agent', '@mariozechner/pi-coding-agent']

function isRegularFile(target: string): boolean {
  return fs.statSync(target, { throwIfNoEntry: false })?.isFile() ?? false
}

/** Inspect filesystem shape only: never import a Pi entry or launch Codex or DSH. */
export function inspectRuntimeInstallPath(id: Exclude<RuntimeProviderId, 'native'>, target: string): boolean {
  if (!path.isAbsolute(target) || target.trim() !== target || /[\r\n\0]/.test(target)) return false
  try {
    if (id === 'pi') {
      if (isRegularFile(target)) return true
      return isRegularFile(path.join(target, 'package.json')) ||
        PI_PACKAGES.some((pkg) => isRegularFile(path.join(target, 'node_modules', pkg, 'package.json')))
    }
    return isRegularFile(target) && (/\.[cm]?js$/.test(target) || isExecutableFile(target))
  } catch {
    return false
  }
}

function discoverRuntimeInstallPath(id: Exclude<RuntimeProviderId, 'native'>, values: Record<string, string>): string | null {
  const configured = resolveProviderInstallPath(id, values) || (id === 'dsh' ? process.env.DSH_INSTALL_PATH?.trim() : '')
  if (configured) return inspectRuntimeInstallPath(id, configured) ? configured : null
  if (id === 'dsh') return null // `dsh` itself is not the coding bridge launcher.
  const fromPath = which(id, { env: process.env })
  if (id === 'codex') {
    return fromPath && inspectRuntimeInstallPath(id, fromPath) ? fromPath : null
  }

  if (fromPath && path.isAbsolute(fromPath)) {
    try {
      let current = path.dirname(fs.realpathSync(fromPath))
      for (let depth = 0; depth < 4; depth += 1, current = path.dirname(current)) {
        if (isRegularFile(path.join(current, 'package.json'))) return current
      }
    } catch {
      // Fall back to standard global package locations.
    }
  }
  for (const root of ['/usr/local/lib/node_modules', '/usr/lib/node_modules']) {
    for (const pkg of PI_PACKAGES) {
      const candidate = path.join(root, pkg)
      if (inspectRuntimeInstallPath(id, candidate)) return candidate
    }
  }
  return null
}

function unverifiedRuntimeProbe(id: Exclude<RuntimeProviderId, 'native'>, installPath: string | null): RuntimeProbe {
  return {
    id,
    available: installPath !== null,
    status: installPath ? 'experimental' : 'unavailable',
    version: null,
    installPath,
    supportedModes: ['native'],
    isolationModes: ['development', 'full-access'],
    warnings: [],
  }
}

export function evaluateRuntimeChoices(options: {
  probes: readonly RuntimeProbe[]
  deploymentProfile: 'development' | 'preview' | 'isolated'
  execBackend: 'local' | 'podman' | 'sandbox'
  fullAccess: boolean
}): RuntimeChoice[] {
  const byId = new Map<RuntimeProviderId, RuntimeProbe>()
  for (const probe of options.probes) byId.set(probe.id, probe)

  return RUNTIME_ORDER.map((id) => {
    const probe: RuntimeProbe = byId.get(id) ?? {
      id,
      available: id === 'native',
      status: id === 'native' ? 'ready' : 'unavailable',
      version: null,
      installPath: null,
      supportedModes: id === 'native' ? ['compatible', 'native'] : ['native'],
      isolationModes: id === 'native' ? ['sandbox', 'full-access', 'development'] : ['development', 'full-access'],
      warnings: [],
    }
    const mode: RuntimeToolMode = id === 'native' ? 'compatible' : 'native'
    const installPath = probe.installPath ?? null

    // Evaluate against current isolation mode (passing a synthetic path when not installed
    // solely to check whether isolation mode itself blocks the harness).
    const matrix = evaluateRuntimeMatrix({
      runtimeProvider: id,
      runtimeToolMode: mode,
      runtimeInstallPath: installPath || '/probe/placeholder',
      deploymentProfile: options.deploymentProfile,
      execBackend: options.execBackend,
      allowUnsandboxedExec: options.fullAccess,
    })

    const matrixFullAccess = evaluateRuntimeMatrix({
      runtimeProvider: id,
      runtimeToolMode: mode,
      runtimeInstallPath: installPath || '/probe/placeholder',
      deploymentProfile: options.deploymentProfile,
      execBackend: 'local',
      allowUnsandboxedExec: true,
    })

    const compatibleInCurrentMode = probe.available && matrix.allowed
    const requiresFullAccess = id !== 'native' && !matrix.allowed && matrixFullAccess.allowed

    let statusText: string
    if (id === 'native') {
      statusText = 'Built-in · Recommended'
    } else if (!probe.available) {
      statusText = 'Not installed'
    } else if (!matrix.allowed) {
      statusText = 'Unavailable in current sandbox mode'
    } else {
      statusText = probe.version ? `Detected v${probe.version}` : 'Path found (not verified)'
    }

    return {
      id,
      label: RUNTIME_LABELS[id],
      statusText,
      probe,
      compatibleInCurrentMode,
      requiresFullAccess,
      incompatibilityReason: matrix.allowed ? null : (matrix.reason ?? 'Incompatible with current isolation mode.'),
      installPath,
    }
  })
}

export interface SelectRuntimeStepResult {
  provider: RuntimeProviderId
  mode: RuntimeToolMode
  installPath: string | null
  enabledProviders: RuntimeProviderId[]
  fullAccess: boolean
  switchedToFullAccess: boolean
}

export async function runSelectRuntimeStep(options: {
  prompter: Pick<Prompter, 'ask' | 'askYesNo' | 'choose'>
  output: Output
  deploymentProfile: 'development' | 'preview' | 'isolated'
  execBackend: 'local' | 'podman' | 'sandbox'
  fullAccess: boolean
  existingEnvValues?: Record<string, string>
  explicitSandboxedFlag?: boolean
  probes?: readonly RuntimeProbe[]
  inspectPath?: typeof inspectRuntimeInstallPath
}): Promise<SelectRuntimeStepResult> {
  const { prompter, output } = options
  const existingValues = options.existingEnvValues ?? {}
  const existingProviderRaw = (existingValues.RUNTIME_PROVIDER || 'native').trim().toLowerCase()
  const existingProvider: RuntimeProviderId =
    existingProviderRaw === 'pi' || existingProviderRaw === 'codex' || existingProviderRaw === 'dsh'
      ? existingProviderRaw
      : 'native'

  const probes = options.probes ?? (['pi', 'codex', 'dsh'] as const).map((id) =>
    unverifiedRuntimeProbe(id, discoverRuntimeInstallPath(id, existingValues)),
  )
  const inspectPath = options.inspectPath ?? inspectRuntimeInstallPath
  const evaluated = evaluateRuntimeChoices({
    probes,
    deploymentProfile: options.deploymentProfile,
    execBackend: options.execBackend,
    fullAccess: options.fullAccess,
  })

  while (true) {
    const promptChoices: PromptChoice<RuntimeProviderId>[] = evaluated.map((c) => ({
      value: c.id,
      label: c.label.padEnd(8),
      detail: c.statusText,
    }))

    const defaultId: RuntimeProviderId = evaluated.find((c) => c.id === existingProvider && c.compatibleInCurrentMode)
      ? existingProvider
      : 'native'

    const pickedId = await prompter.choose<RuntimeProviderId>(
      'Select coding runtime (tools & execution layer; Gemini remains the model):',
      promptChoices,
      defaultId,
    )
    const picked = evaluated.find((c) => c.id === pickedId)!

    if (picked.id === 'native') {
      output.line('✓ Coding runtime: Native (built-in)')
      return {
        provider: 'native',
        mode: 'compatible',
        installPath: null,
        enabledProviders: ['native'],
        fullAccess: options.fullAccess,
        switchedToFullAccess: false,
      }
    }

    // Candidate-local consent: a return to the chooser discards it, no matter why.
    let switchedToFullAccess = false
    // External harness: check isolation first — NEVER silently downgrade to full-access.
    if (!picked.compatibleInCurrentMode && picked.requiresFullAccess) {
      output.warn(`${picked.label} cannot run in bubblewrap sandbox mode.`)
      if (picked.incompatibilityReason) {
        output.line(`  Reason: ${picked.incompatibilityReason}`)
      }
      if (options.explicitSandboxedFlag) {
        output.warn('Staying in sandboxed mode (--sandboxed was specified). Choose Native instead.')
        continue
      }
      const confirmFullAccess = await prompter.askYesNo(
        `Switch to full-access mode (disables bubblewrap sandbox) to use ${picked.label}?`,
        false,
      )
      if (!confirmFullAccess) {
        output.line('Keeping sandboxed mode; choose Native or another compatible runtime.')
        continue
      }
      switchedToFullAccess = true
    }
    const currentFullAccess = options.fullAccess || switchedToFullAccess
    const currentExecBackend = switchedToFullAccess ? 'local' : options.execBackend

    // Resolve install path if not auto-detected.
    let resolvedPath = picked.installPath
    if (!picked.probe.available || !resolvedPath) {
      output.line(`${picked.label} was not automatically detected.`)
      const manualPath = await prompter.ask(`Absolute path to ${picked.label} SDK/binary (leave empty to pick another runtime)`, '')
      if (!manualPath) continue
      if (!path.isAbsolute(manualPath)) {
        output.warn(`Path must be absolute, got "${manualPath}".`)
        continue
      }
      if (!inspectPath(picked.id, manualPath)) {
        output.warn(`${picked.label} installation not found at "${manualPath}".`)
        continue
      }
      resolvedPath = manualPath
    }

    // Final matrix check before accepting
    const finalMatrix = evaluateRuntimeMatrix({
      runtimeProvider: picked.id,
      runtimeToolMode: 'native',
      runtimeInstallPath: resolvedPath,
      deploymentProfile: options.deploymentProfile,
      execBackend: currentExecBackend,
      allowUnsandboxedExec: currentFullAccess,
    })
    if (!finalMatrix.allowed) {
      output.warn(finalMatrix.reason ?? `${picked.label} is not allowed in the current configuration.`)
      continue
    }

    output.line(`✓ Coding runtime selected: ${picked.label} (${resolvedPath})`)
    output.line('  Setup checks installation paths only; the service verifies runtime readiness when it starts.')
    return {
      provider: picked.id,
      mode: 'native',
      installPath: resolvedPath,
      enabledProviders: ['native', picked.id],
      fullAccess: currentFullAccess,
      switchedToFullAccess,
    }
  }
}

/** Change the default without dropping providers that existing workspaces may use. */
export function runtimeEnvOverrides(
  selection: SelectRuntimeStepResult | null,
  priorEnv: Record<string, string> = {},
): Record<string, string> {
  if (!selection) return {}
  const previousDefault = (priorEnv.RUNTIME_PROVIDER ?? 'native').trim().toLowerCase()
  const enabled = resolveEnabledRuntimeProviders(priorEnv)
  const overrides: Record<string, string> = {}
  if (selection.provider !== 'native' || previousDefault !== 'native' || priorEnv.RUNTIME_TOOL_MODE !== undefined) {
    overrides.RUNTIME_PROVIDER = selection.provider
    overrides.RUNTIME_TOOL_MODE = selection.mode
  }
  if (selection.provider !== 'native' || enabled.some((id) => id !== 'native')) {
    overrides.ENABLED_RUNTIME_PROVIDERS = [...new Set(['native', ...enabled, ...selection.enabledProviders])].join(',')
  }
  const oldDefault = enabled.find((id) => id === previousDefault)
  if (oldDefault && oldDefault !== 'native' && oldDefault !== selection.provider) {
    const key = PROVIDER_PATH_ENV_KEY[oldDefault]!
    // Save a legacy path before changing the default it was associated with.
    if (!priorEnv[key]?.trim() && priorEnv.RUNTIME_INSTALL_PATH?.trim()) overrides[key] = priorEnv.RUNTIME_INSTALL_PATH.trim()
  }
  if (selection.installPath) {
    overrides.RUNTIME_INSTALL_PATH = selection.installPath
    const key = PROVIDER_PATH_ENV_KEY[selection.provider]
    if (key) overrides[key] = selection.installPath
  }
  return overrides
}
