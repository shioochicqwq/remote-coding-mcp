import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { detectDistro, detectPackageManager, formatInstallHint, type DependencyKey, type DistroInfo, type PackageManagerId } from './deps.js'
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
import type { MultiSelectOption } from './prompts.js'
import {
  checkServiceUserAccess,
  PROVIDER_PATH_ENV_KEY,
  resolveEnabledRuntimeProviders,
  resolveProviderInstallPath,
  RUNTIME_INSTALL_GUIDANCE,
  type ServiceUserAccessCheck,
} from './runtime.js'
import {
  detectSudoUser,
  fetchHealth,
  isServiceRunning,
  loadServerEnv,
  probeGhCliAuth,
  readExplicitGithubToken,
  systemctlShow,
  trustedRootExecutable,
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
  runInteractive,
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
  'Install & dependency check',
  'GitHub authentication & repository access',
  'Select coding runtimes',
  'Configure HTTPS & verify endpoint',
  'Connect Gemini',
  'Confirm live connection',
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
  packageManager: PackageManagerId
  arch: string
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
  const packageManager = detectPackageManager()
  const arch = process.arch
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
      if (process.platform === 'android') return false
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
    packageManager,
    arch,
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
  lines.push(`✓ ${inspection.distro.label} (${inspection.arch}, pkg: ${inspection.packageManager}) detected`)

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

  if (inspection.distro.family === 'termux') {
    lines.push('! Termux foreground service (explicit full access; no kernel sandbox)')
  } else if (inspection.isDarwin) {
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

export type GithubAuthMethod = 'explicit-file' | 'existing' | 'environment' | 'gh' | 'gh-current' | 'gh-sudo' | 'manual-token'

export interface AccessibleReposResult {
  ok: boolean
  repos: string[]
  reason?: string
}

/** Fetch accessible owner/repo names via GitHub API (never logs token). */
export async function fetchAccessibleGithubRepos(
  token: string,
  options: {
    apiBaseUrl?: string
    httpRequestFn?: typeof httpRequest
    perPage?: number
  } = {},
): Promise<AccessibleReposResult> {
  const apiBase = (options.apiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '')
  const req = options.httpRequestFn ?? httpRequest
  const perPage = Math.min(100, Math.max(1, options.perPage ?? 50))
  try {
    const res = await req(`${apiBase}/user/repos?per_page=${perPage}&sort=updated&affiliation=owner,collaborator,organization_member`, {
      method: 'GET',
      timeoutMs: 8_000,
      maxBytes: 512 * 1024,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'remote-coding-mcp-cli',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    })
    if (res.status !== 200) {
      return { ok: false, repos: [], reason: `GitHub API returned HTTP ${res.status}.` }
    }
    const parsed = JSON.parse(res.body) as unknown
    if (!Array.isArray(parsed)) return { ok: false, repos: [], reason: 'Unexpected GitHub API response.' }
    const repos: string[] = []
    for (const item of parsed) {
      if (item && typeof item === 'object' && typeof (item as { full_name?: unknown }).full_name === 'string') {
        const name = ((item as { full_name: string }).full_name).trim()
        if (name && !repos.includes(name)) repos.push(name)
      }
    }
    return { ok: true, repos }
  } catch (error) {
    return { ok: false, repos: [], reason: error instanceof Error ? error.message : String(error) }
  }
}

/** Run `gh auth login` interactively as the current non-root user or the original sudo user. */
export async function runGhAuthLoginAsUser(options: {
  sudoUser: string | null
  isRootFn?: () => boolean
  lookupUserFn?: typeof lookupUser
  ghPath?: string | null
  runuserPath?: string | null
  env?: NodeJS.ProcessEnv
  runFn?: typeof runInteractive
}): Promise<{ ok: boolean; reason?: string }> {
  const root = (options.isRootFn ?? isRoot)()
  const env = options.env ?? process.env
  const sudoUser = detectSudoUser({ SUDO_USER: options.sudoUser ?? undefined }, () => root)
  const account = sudoUser ? (options.lookupUserFn ?? lookupUser)(sudoUser) : null
  if (root && (!account || account.uid <= 0)) {
    return {
      ok: false,
      reason: 'Refusing to run "gh auth login" as root without a non-root SUDO_USER. Use a Personal Access Token or run "gh auth login" as your normal user.',
    }
  }
  const systemPath = '/usr/local/bin:/usr/bin:/bin'
  const gh = options.ghPath !== undefined
    ? options.ghPath
    : root
      ? trustedRootExecutable(['/usr/bin/gh', '/bin/gh', '/usr/local/bin/gh'])
      : which('gh', { env }) ?? which('/usr/bin/gh') ?? which('/usr/local/bin/gh')
  if (!gh) {
    return { ok: false, reason: 'GitHub CLI (gh) executable not found.' }
  }

  // Do not pass tokens, prompt/loader settings, or arbitrary environment variables to gh/runuser.
  const childEnv: NodeJS.ProcessEnv = { PATH: root ? systemPath : (env.PATH ?? systemPath) }
  for (const key of ['TERM', 'COLORTERM', 'NO_COLOR', 'LANG', 'LC_ALL', 'LC_CTYPE']) {
    if (env[key] !== undefined) childEnv[key] = env[key]
  }
  let command = gh
  let args = ['auth', 'login']
  if (sudoUser) {
    const runuser = options.runuserPath !== undefined
      ? options.runuserPath
      : trustedRootExecutable(['/usr/sbin/runuser', '/sbin/runuser'])
    if (!runuser) {
      return { ok: false, reason: 'runuser is not available to execute "gh auth login" as the login user.' }
    }
    command = runuser
    // Let runuser set the account's HOME, and isolate the unprivileged process from the root TTY.
    args = ['--pty', '-u', sudoUser, '--', gh, 'auth', 'login']
  } else {
    for (const key of ['HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR', 'GH_CONFIG_DIR', 'GH_HOST', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'SystemRoot', 'DISPLAY', 'WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS']) {
      if (env[key]) childEnv[key] = env[key]
    }
  }

  const res = await (options.runFn ?? runInteractive)(command, args, { timeoutMs: 300_000, env: childEnv })
  if (res.timedOut) return { ok: false, reason: 'gh auth login timed out; retry or log in from your normal user account.' }
  if (res.code !== 0) {
    return { ok: false, reason: res.stderr.trim() || `gh auth login exited with code ${res.code}` }
  }
  return { ok: true }
}

export interface ConnectGithubStepResult {
  token: string
  source: 'github-token-file-flag' | 'env-file' | 'environment' | 'gh' | 'prompt'
  repos: string[]
  verification: GithubVerificationResult
}

export async function runConnectGithubStep(options: {
  layout: Layout
  prompter: Pick<Prompter, 'ask' | 'askSecret' | 'askYesNo' | 'choose'> & Partial<Pick<Prompter, 'close' | 'multiSelect'>>
  output: Output
  existingRepos?: string
  explicitTokenFile?: string
  verifyToken?: typeof verifyGithubToken
  fetchRepos?: typeof fetchAccessibleGithubRepos
  probeGhFn?: typeof probeGhCliAuth
  runGhLoginFn?: typeof runGhAuthLoginAsUser
  installGhFn?: () => Promise<{ ok: boolean; reason?: string }>
  discovery?: GithubDiscovery
  isRootFn?: () => boolean
}): Promise<ConnectGithubStepResult> {
  const { layout, prompter, output } = options
  const verify = options.verifyToken ?? verifyGithubToken
  const fetchRepos = options.fetchRepos ?? fetchAccessibleGithubRepos
  const probeGh = options.probeGhFn ?? probeGhCliAuth
  const runGhLogin = options.runGhLoginFn ?? runGhAuthLoginAsUser
  const root = (options.isRootFn ?? isRoot)()
  let discovery = options.discovery ?? (await discoverGithubCredentials(layout, { explicitFile: options.explicitTokenFile }))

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
      const ghTargetProbe = discovery.sudoUser ? discovery.ghSudoUser : discovery.ghCurrent
      const ghDetail = !discovery.ghAvailable
        ? 'not installed'
        : ghTargetProbe?.loggedIn
          ? discovery.sudoUser
            ? `logged in as ${discovery.sudoUser}`
            : 'logged in'
          : 'not logged in'
      choices.push({
        value: 'gh',
        label: 'GitHub CLI (recommended)',
        detail: ghDetail,
      })
      choices.push({
        value: 'manual-token',
        label: 'Personal Access Token',
        detail: 'hidden input',
      })

      const defaultChoice: GithubAuthMethod = discovery.stored
        ? 'existing'
        : discovery.envToken
          ? 'environment'
          : 'gh'
      const picked = await prompter.choose<GithubAuthMethod>(
        'How would you like to authenticate with GitHub?',
        choices,
        defaultChoice,
      )

      let candidate: string | null = null
      let candidateSource: ConnectGithubStepResult['source'] = 'prompt'

      if (picked === 'existing' && discovery.stored) {
        candidate = discovery.stored.token
        candidateSource = 'env-file'
      } else if (picked === 'environment' && discovery.envToken) {
        candidate = discovery.envToken
        candidateSource = 'environment'
      } else if (picked === 'gh' || picked === 'gh-sudo' || picked === 'gh-current') {
        // Always operate on SUDO_USER when running under sudo — never root.
        const targetUser = discovery.sudoUser
        let activeProbe = targetUser ? discovery.ghSudoUser : discovery.ghCurrent

        if (!discovery.ghAvailable) {
          output.line(`! GitHub CLI (gh) is not installed. ${formatInstallHint('gh')}`)
          if (options.installGhFn) {
            const wantInstall = await prompter.askYesNo('Install GitHub CLI (gh) now?', true)
            if (wantInstall) {
              const inst = await options.installGhFn()
              if (inst.ok) {
                output.line('✓ GitHub CLI (gh) installed')
                activeProbe = await probeGh({ asUser: targetUser })
                discovery = {
                  ...discovery,
                  ghAvailable: activeProbe.available,
                  ...(targetUser ? { ghSudoUser: activeProbe } : { ghCurrent: activeProbe }),
                }
              } else {
                output.warn(`GitHub CLI installation failed: ${inst.reason ?? 'unknown error'}`)
                continue
              }
            } else {
              continue
            }
          } else {
            output.line('Install gh using the command above, or choose Personal Access Token.')
            continue
          }
        }

        if (activeProbe?.loggedIn && activeProbe.token) {
          const confirmPrompt = targetUser
            ? `Reuse existing GitHub CLI login from user "${targetUser}" into ${layout.githubTokenFile} (mode 0600)?`
            : 'Reuse existing GitHub CLI login?'
          const confirmed = await prompter.askYesNo(confirmPrompt, targetUser ? false : true)
          if (!confirmed) {
            output.line(targetUser ? 'Skipped importing sudo user credentials.' : 'Skipped reusing existing GitHub CLI login.')
            continue
          }
          candidate = activeProbe.token
          candidateSource = 'gh'
        } else {
          if (root && !targetUser) {
            output.warn('Running "gh auth login" as root is not supported; choose Personal Access Token or run "gh auth login" as a normal user.')
            continue
          }
          output.line(
            targetUser
              ? `! GitHub CLI is not logged in for user "${targetUser}".`
              : '! GitHub CLI is not logged in.',
          )
          const runLogin = await prompter.askYesNo(
            targetUser ? `Run "gh auth login" as user "${targetUser}" now?` : 'Run "gh auth login" now?',
            true,
          )
          if (!runLogin) {
            output.line('You can run "gh auth login" manually or choose Personal Access Token.')
            continue
          }
          // Stop readline before handing the terminal to gh so it cannot consume input or keep it raw.
          prompter.close?.()
          const loginRes = await runGhLogin({ sudoUser: targetUser, isRootFn: options.isRootFn })
          if (!loginRes.ok) {
            output.warn(`GitHub CLI login failed: ${loginRes.reason ?? 'unknown error'}`)
            continue
          }
          const refreshed = await probeGh({ asUser: targetUser })
          if (!refreshed.loggedIn || !refreshed.token) {
            output.warn('GitHub CLI login finished, but no auth token could be read. Please retry or use a Personal Access Token.')
            continue
          }
          candidate = refreshed.token
          candidateSource = 'gh'
        }
      } else {
        output.line('Create a GitHub Personal Access Token at: https://github.com/settings/tokens')
        output.line('  Required scopes: "repo" (Classic) or Contents + Pull requests: Read & Write (Fine-grained)')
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

  // Allowed repositories: interactive multi-select from accessible repos, manual owner/repo, or '*'
  let repos: string[] | null = null
  const existingRepoSet = new Set(
    (options.existingRepos ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s && s !== '*'),
  )

  if (prompter.multiSelect) {
    const fetched = await fetchRepos(token)
    while (!repos) {
      type RepoSelectionMode = 'keep' | 'select-repos' | 'manual' | 'all'
      const modeChoices: PromptChoice<RepoSelectionMode>[] = []
      if (options.existingRepos?.trim()) {
        modeChoices.push({ value: 'keep', label: 'Keep the current repository scope', detail: options.existingRepos })
      }
      if (fetched.ok && fetched.repos.length > 0) {
        modeChoices.push({
          value: 'select-repos',
          label: `Select from accessible repositories (${fetched.repos.length} found)`,
          detail: 'Space to toggle',
        })
      }
      modeChoices.push({
        value: 'manual',
        label: 'Enter repositories manually (owner/repo)',
        detail: 'comma separated',
      })
      modeChoices.push({
        value: 'all',
        label: 'All accessible repositories (*)',
        detail: 'wildcard policy',
      })

      const defaultMode: RepoSelectionMode =
        options.existingRepos?.trim()
          ? 'keep'
          : fetched.ok && fetched.repos.length > 0
            ? 'select-repos'
            : 'manual'

      const mode = await prompter.choose<RepoSelectionMode>(
        'Which repositories should Remote Coding MCP be allowed to access?',
        modeChoices,
        defaultMode,
      )

      if (mode === 'keep') {
        try {
          repos = validateAllowedRepos(options.existingRepos ?? '')
        } catch (error) {
          output.warn(error instanceof CliError ? error.message : String(error))
        }
      } else if (mode === 'all') {
        repos = ['*']
      } else if (mode === 'select-repos') {
        // GitHub discovery is bounded, so not seeing an existing entry is not a reason to remove it.
        const discovered = new Set(fetched.repos)
        const repoOptions: MultiSelectOption<string>[] = [...new Set([...existingRepoSet, ...discovered])].map((name) => ({
          value: name,
          label: name,
          detail: discovered.has(name) ? undefined : 'already allowed; not in the fetched results',
          checked: existingRepoSet.has(name),
        }))
        const pickedRepos = await prompter.multiSelect('Select allowed repositories:', repoOptions, {
          minSelected: 1,
        })
        try {
          repos = validateAllowedRepos(pickedRepos.join(','))
        } catch (error) {
          output.warn(error instanceof CliError ? error.message : String(error))
        }
      } else {
        const rawRepos = await prompter.ask(
          'Allowed repositories (exact owner/repo, comma separated, or *)',
          options.existingRepos || undefined,
        )
        try {
          repos = validateAllowedRepos(rawRepos)
        } catch (error) {
          output.warn(error instanceof CliError ? error.message : String(error))
          if (error instanceof CliError && error.hint) output.line(`  ${error.hint}`)
        }
      }
    }
  } else {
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
  serviceUserAccess?: ServiceUserAccessCheck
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
  installPaths?: Partial<Record<RuntimeProviderId, string>>
  enabledProviders: RuntimeProviderId[]
  fullAccess: boolean
  switchedToFullAccess: boolean
  /** Checklist selection is authoritative; a single-choice caller only switches the default. */
  replaceEnabledProviders?: boolean
}

export async function runSelectRuntimeStep(options: {
  prompter: Pick<Prompter, 'ask' | 'askYesNo' | 'choose'> & {
    multiSelect?: Prompter['multiSelect']
  }
  output: Output
  deploymentProfile: 'development' | 'preview' | 'isolated'
  execBackend: 'local' | 'podman' | 'sandbox'
  fullAccess: boolean
  existingEnvValues?: Record<string, string>
  explicitSandboxedFlag?: boolean
  probes?: readonly RuntimeProbe[]
  inspectPath?: typeof inspectRuntimeInstallPath
  checkServiceUserAccessFn?: typeof checkServiceUserAccess
  protectHome?: boolean
  useCurrentUser?: boolean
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

  // Probe with the identity and mount restrictions used by the intended service.
  const shouldCheckPerms = options.checkServiceUserAccessFn !== undefined || options.probes === undefined
  const checkAccess = (id: Exclude<RuntimeProviderId, 'native'>, target: string) =>
    (options.checkServiceUserAccessFn ?? checkServiceUserAccess)(target, {
      protectHome: options.protectHome ?? process.platform === 'linux',
      useCurrentUser: options.useCurrentUser ?? process.platform === 'darwin',
      executable: id !== 'pi' && !/\.[cm]?js$/.test(target),
    })
  const existingEnabled = new Set(resolveEnabledRuntimeProviders(existingValues))
  const hasPriorRuntimeConfig = Object.keys(existingValues).length > 0
  if (shouldCheckPerms) {
    for (const choice of evaluated) {
      if (choice.id !== 'native' && choice.probe.available && choice.installPath) {
        choice.serviceUserAccess = await checkAccess(choice.id, choice.installPath)
      }
    }
  }

  const resolveAccessiblePath = async (choice: RuntimeChoice & { id: Exclude<RuntimeProviderId, 'native'> }): Promise<string | null> => {
    if (choice.probe.available && choice.installPath && choice.serviceUserAccess?.accessible !== false) return choice.installPath
    output.line(`Provide a service-accessible ${choice.label} installation. ${RUNTIME_INSTALL_GUIDANCE[choice.id]}`)
    // Returning to the checklist, rather than silently skipping, prevents an accidental disable on reruns.
    const manualPath = await prompter.ask(`Absolute path to ${choice.label} SDK/binary (leave empty to return to runtime selection)`, '')
    if (!manualPath) return null
    if (!path.isAbsolute(manualPath) || !inspectPath(choice.id, manualPath)) {
      output.warn(`${choice.label} installation not found at "${manualPath}".`)
      return null
    }
    if (shouldCheckPerms) {
      const access = await checkAccess(choice.id, manualPath)
      if (!access.accessible) {
        output.warn(`${choice.label} permission check failed: ${access.reason}`)
        return null
      }
    }
    return manualPath
  }

  // Multi-select wizard flow when prompter.multiSelect is available.
  if (prompter.multiSelect) {
    const uninstalled = evaluated.filter((c) => c.id !== 'native' && !c.probe.available)
    if (uninstalled.length > 0) {
      output.line('  Optional harnesses not currently installed:')
      for (const u of uninstalled) {
        if (u.id !== 'native') {
          output.line(`    - ${u.label}: ${RUNTIME_INSTALL_GUIDANCE[u.id]}`)
        }
      }
    }
    for (const c of evaluated) {
      if (c.serviceUserAccess && !c.serviceUserAccess.accessible) {
        output.warn(`${c.label} permission warning: ${c.serviceUserAccess.reason}`)
      }
    }

    while (true) {
      const multiOptions: MultiSelectOption<RuntimeProviderId>[] = evaluated.map((c) => {
        if (c.id === 'native') {
          return {
            value: 'native',
            label: c.label.padEnd(8),
            detail: 'Built-in',
            checked: true,
            locked: true,
            lockedReason: 'always enabled',
          }
        }
        const permOk = c.serviceUserAccess?.accessible ?? true
        const statusDetail = !c.probe.available
          ? 'Not installed'
          : !permOk
            ? `Detected (service user lacks access)`
            : c.probe.version
              ? `Detected v${c.probe.version}`
              : 'Detected'
        return {
          value: c.id,
          label: c.label.padEnd(8),
          detail: statusDetail,
          // Preserve explicitly enabled entries on reruns; do not silently enable new discoveries.
          checked: hasPriorRuntimeConfig ? existingEnabled.has(c.id) : c.probe.available && permOk,
        }
      })

      const pickedIds = await prompter.multiSelect<RuntimeProviderId>(
        'Select coding runtimes to enable:',
        multiOptions,
        { minSelected: 1 },
      )
      const uniqueIds: RuntimeProviderId[] = [...new Set<RuntimeProviderId>(['native', ...pickedIds])]
      const externalIds = uniqueIds.filter((id): id is Exclude<RuntimeProviderId, 'native'> => id !== 'native')

      if (externalIds.length === 0) {
        output.line('✓ Coding runtime: Native (built-in)')
        return {
          provider: 'native',
          mode: 'compatible',
          installPath: null,
          enabledProviders: ['native'],
          replaceEnabledProviders: true,
          fullAccess: options.fullAccess,
          switchedToFullAccess: false,
        }
      }

      // Explicit sandbox consent check when external harnesses require disabling bubblewrap sandbox.
      let switchedToFullAccess = false
      const needsConsent = externalIds.some((id) => {
        const c = evaluated.find((e) => e.id === id)!
        return !c.compatibleInCurrentMode && c.requiresFullAccess
      })
      if (needsConsent) {
        const names = externalIds.map((id) => RUNTIME_LABELS[id]).join(', ')
        output.warn(`External harness${externalIds.length > 1 ? 'es' : ''} (${names}) cannot run inside the bubblewrap sandbox.`)
        output.line('  Enabling them requires switching to full-access mode (EXEC_BACKEND=local, ALLOW_UNSANDBOXED_EXEC=1).')
        if (options.explicitSandboxedFlag) {
          output.warn('Staying in sandboxed mode (--sandboxed was specified). Only Native can be enabled.')
          continue
        }
        const confirmed = await prompter.askYesNo(
          `Switch to full-access mode (disables bubblewrap sandbox) to enable ${names}?`,
          false,
        )
        if (!confirmed) {
          output.line('Keeping sandboxed mode; re-select runtimes or keep Native only.')
          continue
        }
        switchedToFullAccess = true
      }

      const currentFullAccess = options.fullAccess || switchedToFullAccess
      const currentExecBackend = switchedToFullAccess ? 'local' : options.execBackend

      // Resolve install paths for each selected external harness.
      const resolvedPaths: Partial<Record<RuntimeProviderId, string>> = {}
      const enabledExternals: Exclude<RuntimeProviderId, 'native'>[] = []
      let retrySelection = false

      for (const id of externalIds) {
        const choice = evaluated.find((c) => c.id === id)!
        const resolvedPath = await resolveAccessiblePath({ ...choice, id })
        if (!resolvedPath) {
          retrySelection = true
          break
        }
        const matrix = evaluateRuntimeMatrix({
          runtimeProvider: id,
          runtimeToolMode: 'native',
          runtimeInstallPath: resolvedPath,
          deploymentProfile: options.deploymentProfile,
          execBackend: currentExecBackend,
          allowUnsandboxedExec: currentFullAccess,
        })
        if (!matrix.allowed) {
          output.warn(matrix.reason ?? `${choice.label} is not allowed in the current configuration.`)
          retrySelection = true
          break
        }
        resolvedPaths[id] = resolvedPath
        enabledExternals.push(id)
      }

      if (retrySelection) continue

      const enabledProviders: RuntimeProviderId[] = ['native', ...enabledExternals]
      if (enabledProviders.length === 1) {
        output.line('✓ Coding runtime: Native (built-in)')
        return {
          provider: 'native',
          mode: 'compatible',
          installPath: null,
          enabledProviders: ['native'],
          replaceEnabledProviders: true,
          fullAccess: options.fullAccess,
          switchedToFullAccess: false,
        }
      }

      // Prompt separately for default runtime when multiple runtimes are enabled.
      const defaultChoices: PromptChoice<RuntimeProviderId>[] = enabledProviders.map((id) => ({
        value: id,
        label: RUNTIME_LABELS[id],
        detail: id === 'native' ? 'Built-in' : resolvedPaths[id],
      }))
      const preferredDefault: RuntimeProviderId = enabledProviders.includes(existingProvider)
        ? existingProvider
        : 'native'
      const defaultRuntime = await prompter.choose<RuntimeProviderId>(
        'Default runtime:',
        defaultChoices,
        preferredDefault,
      )

      const defaultPath = defaultRuntime === 'native' ? null : (resolvedPaths[defaultRuntime] ?? null)
      output.line(`✓ Enabled coding runtimes: ${enabledProviders.map((id) => RUNTIME_LABELS[id]).join(', ')} (default: ${RUNTIME_LABELS[defaultRuntime]})`)
      return {
        provider: defaultRuntime,
        mode: defaultRuntime === 'native' ? 'compatible' : 'native',
        installPath: defaultPath,
        installPaths: resolvedPaths,
        enabledProviders,
        replaceEnabledProviders: true,
        fullAccess: currentFullAccess,
        switchedToFullAccess,
      }
    }
  }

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

    const resolvedPath = await resolveAccessiblePath({ ...picked, id: picked.id })
    if (!resolvedPath) continue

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

function selectedRuntimeProviders(selection: SelectRuntimeStepResult): Set<RuntimeProviderId> {
  return new Set(['native', selection.provider, ...selection.enabledProviders])
}

/** Remove paths that would implicitly re-enable an unchecked provider. */
export function runtimeEnvRemoveKeys(selection: SelectRuntimeStepResult | null): string[] {
  if (!selection) return []
  const enabled = selectedRuntimeProviders(selection)
  return [
    ...(selection.provider === 'native' ? ['RUNTIME_INSTALL_PATH'] : []),
    ...(selection.replaceEnabledProviders
      ? (['pi', 'codex', 'dsh'] as const).filter((id) => !enabled.has(id)).map((id) => PROVIDER_PATH_ENV_KEY[id]!)
      : []),
  ]
}

/** Apply the wizard checklist, or switch only the default for single-choice callers. */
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
  const selected = selectedRuntimeProviders(selection)
  const targetEnabled = selection.replaceEnabledProviders ? selected : new Set(['native' as const, ...enabled, ...selected])
  if (targetEnabled.size > 1 || enabled.some((id) => id !== 'native') || priorEnv.ENABLED_RUNTIME_PROVIDERS !== undefined) {
    overrides.ENABLED_RUNTIME_PROVIDERS = [...targetEnabled].join(',')
  }
  const oldDefault = enabled.find((id) => id === previousDefault)
  if (oldDefault && oldDefault !== 'native' && oldDefault !== selection.provider && targetEnabled.has(oldDefault)) {
    const key = PROVIDER_PATH_ENV_KEY[oldDefault]!
    // Save a legacy path before changing the default it was associated with.
    if (!priorEnv[key]?.trim() && priorEnv.RUNTIME_INSTALL_PATH?.trim()) overrides[key] = priorEnv.RUNTIME_INSTALL_PATH.trim()
  }
  if (selection.installPaths) {
    for (const [id, p] of Object.entries(selection.installPaths)) {
      const key = PROVIDER_PATH_ENV_KEY[id as RuntimeProviderId]
      if (key && p) overrides[key] = p
    }
  }
  if (selection.installPath) {
    overrides.RUNTIME_INSTALL_PATH = selection.installPath
    const key = PROVIDER_PATH_ENV_KEY[selection.provider]
    if (key) overrides[key] = selection.installPath
  }
  return overrides
}
