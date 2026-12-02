import { assertWindowsPrivatePaths, assertWindowsPrivateFile } from '../platform/windows-acl.js'
import fs from 'node:fs'
import path from 'node:path'
import { isMountPoint, type Layout, installedVersion } from './layout.js'
import { formatInstallHint, type DependencyKey } from './deps.js'
import { getLaunchdStatus } from './launchd.js'
import {
  CliError,
  type Check,
  isRoot,
  type Output,
  type CheckStatus,
  currentGid,
  currentUid,
  describeHttpError,
  formatBytes,
  httpRequest,
  makeCheck,
  octal,
  renderChecks,
  run,
  statOrNull,
  versionAtLeast,
  which,
} from './util.js'
import {
  REQUIRED_BWRAP,
  REQUIRED_GIT,
  detectToolchain,
  inspectUserNamespaces,
  lookupUser,
  nodeVersionOk,
  probeSandbox,
} from './probe.js'
import { evaluateRuntimeMatrix, type RuntimeProviderId, type RuntimeToolMode } from '../runtime/provider.js'
import { probeRuntimeProvider } from '../runtime/registry.js'
import { assertModelBrokerSocketPath } from '../net/model-broker.js'
import { resolveEnabledRuntimeProviders, resolveProviderInstallPath } from './runtime.js'
import { inspectRuntimeInstallPath } from './setup-steps.js'
import { inspectKeyFile, inspectSystemdUnit, MODEL_BROKER_UNIT, modelKeyPaths } from './model.js'
import {
  dshBridgeEnv,
  fetchHealth,
  isFullAccess,
  isLoopbackHostname,
  loadServerEnv,
  parsePort,
  resolveGithubToken,
  systemctlShow,
  validateAllowedRepos,
  validatePublicUrl,
  type HealthInfo,
} from './serverenv.js'

export interface DoctorReport {
  ok: boolean
  version: string
  checks: Check[]
}

export interface DoctorOptions {
  serviceUser?: string
}

const CLIENTS_FILE = /^rcm_[a-f0-9]{24}\.json$/

function mergeStatus(current: CheckStatus, next: CheckStatus): CheckStatus {
  if (current === 'FAIL' || next === 'FAIL') return 'FAIL'
  if (current === 'WARN' || next === 'WARN') return 'WARN'
  return 'PASS'
}

export async function runDoctor(layout: Layout, options: DoctorOptions = {}): Promise<DoctorReport> {
  const env = loadServerEnv(layout)
  const checks: Check[] = []
  if (process.platform === 'win32') {
    const tools = await detectToolchain()
    const health = await fetchHealth(env.port)
    checks.push(checkRuntime(layout, tools, true))
    checks.push(makeCheck('sandbox', 'execution isolation', 'WARN', 'Native Windows is full access, not a sandbox. Use WSL2 for isolated deployment.'))
    const configured = env.values.ALLOW_WINDOWS_OAUTH === '1' && env.profile === 'isolated' && env.authMode === 'oauth21' && isFullAccess(env) && env.dataDir === layout.dataDir && env.workspaceDir === layout.workspaceDir && env.clientsDir === layout.clientsDir
    checks.push(makeCheck('config', 'native Windows OAuth profile', configured ? 'PASS' : 'FAIL', configured ? 'Explicit single-user profile configured' : 'Run rcm setup --experimental-windows --full-access.'))
    try {
      assertWindowsPrivatePaths([layout.etc, layout.varRoot, layout.dataDir, layout.workspaceDir, layout.clientsDir, layout.clientSecretsDir])
      for (const file of [layout.envFile, layout.githubTokenFile, layout.ownerPasswordFile]) assertWindowsPrivateFile(file)
      checks.push(makeCheck('permissions', 'Windows ACLs', 'PASS', 'Configuration and credential roots pass native owner/SYSTEM ACL checks.'))
    } catch {
      checks.push(makeCheck('permissions', 'Windows ACLs', 'FAIL', 'Native ACL verification failed or configuration is missing. Run as a non-elevated user; do not bypass the ACL checks.'))
    }
    checks.push(makeCheck('foreground', 'foreground service', health.health?.ok && health.health.service === 'remote-coding-mcp' ? 'PASS' : 'WARN', health.health?.ok && health.health.service === 'remote-coding-mcp' ? 'Local RCM HTTP service responds' : 'Start with rcm serve; no system service is installed.'))
    checks.push(await checkOauthEndpoints(env))
    checks.push(await checkPublicUrl(env, layout))
    return { ok: !checks.some(check => check.status === 'FAIL'), version: installedVersion(layout) ?? layout.version, checks }
  }
  const tools = await detectToolchain()
  const isDarwin = process.platform === 'darwin'
  const isTermux = process.platform === 'android'
  const userOwned = isDarwin || isTermux
  const serviceUser = userOwned ? 'the current user' : (options.serviceUser ?? 'remote-coding-mcp')
  const passwd = userOwned ? { name: serviceUser, uid: currentUid(), gid: currentGid() } : lookupUser(serviceUser)
  const fullAccess = isFullAccess(env)
  const localHealth = await fetchHealth(env.port)

  checks.push(checkRuntime(layout, tools, userOwned))
  checks.push(await checkRuntimeProvider(env, fullAccess, { localHealth }))
  checks.push(await checkModelBroker(layout, env))
  checks.push(userOwned
    ? makeCheck('sandbox', 'execution isolation', 'WARN', 'No supported kernel sandbox: jobs and the server share the current account, including its credentials and network.')
    : await checkSandbox(serviceUser, passwd !== null && isRoot(), fullAccess))
  checks.push(checkConfiguration(layout, env, isDarwin))
  checks.push(checkPermissions(layout, env, serviceUser, passwd, userOwned))
  checks.push(isTermux ? makeCheck('foreground', 'foreground service', localHealth.health?.ok ? 'PASS' : 'WARN', localHealth.health?.ok ? 'Local HTTP service responds' : 'Start with rcm serve; systemd is not used.') : isDarwin ? await checkLaunchd() : await checkSystemd(layout))
  checks.push(await checkPort(env, localHealth))
  checks.push(checkStorage(layout, env, serviceUser, passwd, userOwned))
  checks.push(await checkGithub(layout, userOwned))
  checks.push(checkOauthRegistry(env, serviceUser, userOwned))
  checks.push(await checkOauthEndpoints(env))
  checks.push(await checkPublicUrl(env, layout))

  return {
    ok: !checks.some((check) => check.status === 'FAIL'),
    version: installedVersion(layout) ?? layout.version,
    checks,
  }
}

function checkRuntime(layout: Layout, tools: Awaited<ReturnType<typeof detectToolchain>>, isDarwin: boolean): Check {
  const details: string[] = []
  const missingOrOutdated: DependencyKey[] = []
  const state: { status: CheckStatus } = { status: 'PASS' }
  const bump = (next: CheckStatus) => {
    state.status = mergeStatus(state.status, next)
  }
  if (tools.node.path && nodeVersionOk(tools.node.versionNumbers)) {
    details.push(`Node ${process.version}`)
  } else {
    bump('FAIL')
    missingOrOutdated.push('node')
    details.push(`Node ${process.version} is below the required >= 20.19`)
  }
  if (tools.git.path) {
    details.push(`Git ${tools.git.versionNumbers?.join('.') ?? 'unknown'}`)
    if (!tools.git.versionNumbers || !versionAtLeast(tools.git.versionNumbers, REQUIRED_GIT)) {
      bump('WARN')
      missingOrOutdated.push('git')
    }
  } else {
    bump('FAIL')
    missingOrOutdated.push('git')
    details.push('Git is not installed')
  }
  if (tools.rg.path) details.push(`ripgrep ${tools.rg.versionNumbers?.join('.') ?? 'unknown'}`)
  else {
    bump('FAIL')
    missingOrOutdated.push('rg')
    details.push('ripgrep is not installed')
  }
  if (!isDarwin && tools.bwrap.path) {
    details.push(`bubblewrap ${tools.bwrap.versionNumbers?.join('.') ?? 'unknown'}`)
    if (!tools.bwrap.versionNumbers || !versionAtLeast(tools.bwrap.versionNumbers, REQUIRED_BWRAP)) {
      bump('FAIL')
      missingOrOutdated.push('bwrap')
    }
  } else if (!isDarwin) {
    bump('FAIL')
    missingOrOutdated.push('bwrap')
    details.push('bubblewrap is not installed')
  }
  const releaseNode = path.join(layout.currentLink, 'bin', 'node')
  const releaseStat = isDarwin ? null : statOrNull(layout.currentLink)
  if (releaseStat) {
    if (fs.existsSync(releaseNode)) {
      details.push(`release runtime ${releaseNode}`)
    } else {
      bump('WARN')
      details.push('the installed release has no bin/node runtime')
    }
  } else if (!isDarwin) {
    bump('WARN')
    details.push('no installed release at isolated-current')
  }
  const depHint = missingOrOutdated.length > 0 ? ` ${formatInstallHint(missingOrOutdated)}` : ''
  const hint =
    state.status === 'FAIL'
      ? `Install Node >= 20.19, Git >= 2.40 and ripgrep${isDarwin ? '' : ', plus bubblewrap >= 0.12'}, then re-run rcm setup.${depHint}`
      : state.status === 'WARN'
        ? (isDarwin ? `Upgrade the recommended tooling.${depHint}` : `Upgrade Git/bubblewrap, or run "sudo rcm setup" to install the release runtime.${depHint}`)
        : undefined
  return makeCheck('runtime', 'runtime versions', state.status, details.join('; '), hint)
}

export async function checkRuntimeProvider(
  env: ReturnType<typeof loadServerEnv>,
  fullAccess: boolean,
  options: {
    isRootFn?: () => boolean
    probeProvider?: typeof probeRuntimeProvider
    localHealth?: Awaited<ReturnType<typeof fetchHealth>>
  } = {},
): Promise<Check> {
  const root = (options.isRootFn ?? isRoot)()
  const probeProvider = options.probeProvider ?? probeRuntimeProvider
  const defaultProvider = (env.values.RUNTIME_PROVIDER || 'native').trim().toLowerCase() as RuntimeProviderId
  const defaultMode = (env.values.RUNTIME_TOOL_MODE || (defaultProvider === 'native' ? 'compatible' : 'native')).trim().toLowerCase() as RuntimeToolMode
  const execBackend = (env.execBackend || 'sandbox') as 'local' | 'podman' | 'sandbox'
  const deploymentProfile = (env.profile || 'isolated') as 'development' | 'preview' | 'isolated'
  const enabledProviders = resolveEnabledRuntimeProviders(env.values)

  const summaries: string[] = []
  const failures: string[] = []
  const warnings: string[] = []

  for (const provider of enabledProviders) {
    const mode: RuntimeToolMode = provider === defaultProvider ? defaultMode : (provider === 'native' ? 'compatible' : 'native')
    const installPath = resolveProviderInstallPath(provider, env.values)
    const matrix = evaluateRuntimeMatrix({
      runtimeProvider: provider,
      runtimeToolMode: mode,
      runtimeInstallPath: installPath,
      deploymentProfile,
      execBackend,
      allowUnsandboxedExec: fullAccess,
    })
    const tag = provider === defaultProvider ? `${provider}[default]` : provider
    const item = `${tag}(mode=${mode}, isolation=${matrix.effectiveIsolation}${installPath ? `, path=${installPath}` : ''}`
    if (!matrix.allowed) {
      summaries.push(`${item})`)
      failures.push(`${provider}: ${matrix.reason ?? 'disallowed by isolation matrix'}`)
      continue
    }
    if (root && provider !== 'native') {
      const health = options.localHealth?.health
      const reportedProviders = health?.raw.enabled_runtime_providers
      const reportedReady = options.localHealth?.status === 200 && health?.ok &&
        health.service === 'remote-coding-mcp' && health.profile === deploymentProfile && health.execBackend === execBackend &&
        Array.isArray(reportedProviders) && reportedProviders.includes(provider)
      if (!inspectRuntimeInstallPath(provider, installPath)) {
        failures.push(`${provider}: installation not found at "${installPath}"`)
      } else if (!reportedReady) {
        warnings.push(`${provider}: path found; active runtime probe skipped as root and readiness not confirmed by local service health`)
      }
      summaries.push(`${item}${reportedReady ? ', reported ready by local service' : ''})`)
      continue
    }
    const probe = provider === 'native'
      ? await probeRuntimeProvider('native')
      : await probeProvider(provider, {
          installPath: installPath || undefined,
          config: { execBackend, deploymentProfile, maxJobTimeoutMs: 120_000 },
          runtimePreset: env.values.RUNTIME_PRESET,
          dshBridgeEnv: dshBridgeEnv(env.values),
        })
    summaries.push(`${item}${probe.version ? `, v${probe.version}` : ''})`)
    if (!probe.available) {
      failures.push(`${provider}: ${probe.reason ?? 'unavailable'}`)
    } else if (probe.warnings.length > 0) {
      warnings.push(`${provider}: ${probe.warnings.join('; ')}`)
    }
  }

  const detail = `enabled=[${enabledProviders.join(', ')}]; ${summaries.join('; ')}`
  if (failures.length > 0) {
    return makeCheck(
      'runtime-provider',
      'coding runtime providers',
      'FAIL',
      `${detail}; issues: ${failures.join('; ')}`,
      'Run "rcm runtime status" to inspect enabled providers, fix paths/isolation, or disable broken harnesses with "rcm runtime disable <provider>".',
    )
  }
  if (warnings.length > 0) {
    return makeCheck('runtime-provider', 'coding runtime providers', 'WARN', `${detail}; warnings: ${warnings.join('; ')}`)
  }
  return makeCheck('runtime-provider', 'coding runtime providers', 'PASS', detail)
}

export async function checkModelBroker(layout: Layout, env: ReturnType<typeof loadServerEnv>): Promise<Check> {
  const socketPath = env.values.MODEL_BROKER_SOCKET?.trim()
  if (!socketPath) {
    return makeCheck('model-broker', 'model broker', 'PASS', 'not configured (optional; call_model disabled)')
  }
  const problems: string[] = []
  const warnings: string[] = []
  const details: string[] = [`socket=${socketPath}`]

  try {
    assertModelBrokerSocketPath(socketPath)
  } catch (error) {
    return makeCheck(
      'model-broker',
      'model broker',
      'FAIL',
      error instanceof Error ? error.message : String(error),
      'Set MODEL_BROKER_SOCKET to a valid absolute Unix socket path (<= 107 bytes) or run "sudo rcm model setup".',
    )
  }

  const sockStat = statOrNull(socketPath)
  if (!sockStat) {
    problems.push(`socket file is missing (${socketPath})`)
  } else if (!sockStat.isSocket()) {
    problems.push(`${socketPath} exists but is not a Unix socket`)
  } else {
    details.push(`mode=${octal(sockStat.mode)}`)
    try {
      fs.accessSync(socketPath, fs.constants.R_OK | fs.constants.W_OK)
      details.push('accessible')
    } catch {
      warnings.push(`current user cannot access ${socketPath} (check SocketGroup/permissions)`)
    }
  }

  const keys = modelKeyPaths(layout)
  for (const [label, target] of [
    ['deepseek key', keys.deepseek],
    ['cpa key', keys.cpa],
  ] as const) {
    const info = inspectKeyFile(target)
    if (!info.exists) {
      warnings.push(`${label} missing (${target})`)
    } else if (!info.modeOk) {
      problems.push(`${label} has mode ${info.mode} (expected 0600)`)
    }
  }

  if (which('systemctl')) {
    const [sockUnit, svcUnit] = await Promise.all([
      inspectSystemdUnit(`${MODEL_BROKER_UNIT}.socket`),
      inspectSystemdUnit(`${MODEL_BROKER_UNIT}.service`),
    ])
    if (!sockUnit.available || sockUnit.loadState === 'not-found') {
      warnings.push(`${MODEL_BROKER_UNIT}.socket is not installed`)
    } else if (sockUnit.activeState !== 'active') {
      problems.push(`${MODEL_BROKER_UNIT}.socket is ${sockUnit.activeState}/${sockUnit.subState}`)
    } else {
      details.push(`systemd socket=${sockUnit.activeState}/${sockUnit.subState}, service=${svcUnit.activeState}/${svcUnit.subState}`)
    }
  }

  if (problems.length > 0) {
    return makeCheck(
      'model-broker',
      'model broker',
      'FAIL',
      `${details.join(', ')}; ${problems.join('; ')}`,
      'Run "sudo rcm model setup" or check "rcm model status" and "systemctl status remote-coding-mcp-models.socket".',
    )
  }
  if (warnings.length > 0) {
    return makeCheck(
      'model-broker',
      'model broker',
      'WARN',
      `${details.join(', ')}; ${warnings.join('; ')}`,
      'Run "rcm model status" or "rcm model test" to verify broker health.',
    )
  }
  return makeCheck('model-broker', 'model broker', 'PASS', details.join(', '))
}

async function checkSandbox(serviceUser: string, runAsServiceUser: boolean, fullAccess: boolean): Promise<Check> {
  if (fullAccess) {
    return makeCheck(
      'sandbox',
      'bubblewrap sandbox probe',
      'WARN',
      'full access: the bubblewrap sandbox is disabled (EXEC_BACKEND=local, ALLOW_UNSANDBOXED_EXEC=1)',
      'Commands run as the service user on the host network. Use only on a trusted, single-operator host; run "rcm setup --sandboxed" to restore isolation.',
    )
  }
  const userns = inspectUserNamespaces()
  const probe = await probeSandbox({ runAsUser: runAsServiceUser ? serviceUser : undefined })
  const sysctl = userns.details.join(', ') || 'no user-namespace sysctls found'
  if (!probe.ok) {
    return makeCheck(
      'sandbox',
      'bubblewrap sandbox probe',
      'FAIL',
      `${probe.detail} (${sysctl})`,
      probe.hint ?? 'Fix bubblewrap/user namespaces; the service refuses to run unsandboxed.',
    )
  }
  return makeCheck(
    'sandbox',
    'bubblewrap sandbox probe',
    'PASS',
    `live probe passed as ${runAsServiceUser ? serviceUser : 'the current user'} (${sysctl})`,
  )
}

function checkConfiguration(layout: Layout, env: ReturnType<typeof loadServerEnv>, isDarwin: boolean): Check {
  const problems: string[] = []
  const warnings: string[] = []
  const details: string[] = []
  if (!env.envFileExists) problems.push(`${layout.envFile} is missing`)
  else if (!env.envFileReadable) problems.push(`${layout.envFile} is not readable (run as root)`)
  if (env.profile !== 'isolated') problems.push(`DEPLOYMENT_PROFILE=${env.profile || '(unset)'} (expected isolated)`)
  const fullAccess = isFullAccess(env)
  if ((isDarwin || process.platform === 'android') && !fullAccess) {
    problems.push('The user-owned service requires EXEC_BACKEND=local and explicit ALLOW_UNSANDBOXED_EXEC=1')
  } else if (env.execBackend === 'sandbox') {
    details.push('execution isolation: bubblewrap sandbox')
  } else if (fullAccess) {
    warnings.push(isDarwin ? 'isolation: none; jobs run as the logged-in user' : 'isolation: none (full access) - the bubblewrap sandbox is disabled; commands run as the service user on the host network')
  } else if (env.execBackend === 'local') {
    problems.push('EXEC_BACKEND=local without ALLOW_UNSANDBOXED_EXEC=1; the server refuses this ambiguous mode')
  } else {
    problems.push(`EXEC_BACKEND=${env.execBackend || '(unset)'} is not supported by the isolated profile`)
  }
  if (env.authMode !== 'oauth21') problems.push(`AUTH_MODE=${env.authMode || '(unset)'} (expected oauth21)`)
  if (!env.clientsDir) problems.push('OAUTH_CLIENT_REGISTRY is not configured')
  if (!env.publicBaseUrl) problems.push('PUBLIC_BASE_URL is not configured')
  else {
    try {
      const base = validatePublicUrl(env.publicBaseUrl)
      if (isDarwin && !isLoopbackHostname(new URL(base).hostname)) {
        if (env.values.ALLOW_PUBLIC_MACOS !== '1' || !fullAccess || env.authMode !== 'oauth21' || !env.values.OAUTH_CLIENT_REGISTRY) {
          problems.push('Public macOS requires explicit ALLOW_PUBLIC_MACOS=1, full access and a manual OAuth registry')
        } else warnings.push('Public macOS full-access service; trusted single operator only')
      }
    } catch (error) {
      problems.push(error instanceof CliError ? error.message : String(error))
    }
  }
  try {
    validateAllowedRepos(env.allowedRepos)
  } catch (error) {
    problems.push(error instanceof CliError ? error.message : String(error))
  }
  if (env.dataDir === env.workspaceDir) problems.push('DATA_DIR and WORKSPACE_DIR must differ')
  if (env.workspaceDir === '/') problems.push('WORKSPACE_DIR must not be /')
  const host = env.host
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) problems.push(`HOST=${host} must be loopback`)
  const port = parsePort(String(env.port))
  if (port === null) problems.push(`PORT=${env.port} is invalid`)
  const registryMode = env.values.OAUTH_CLIENT_REGISTRY ? 'manual OAuth client registry' : 'legacy owner-password OAuth'
  details.push(
    `profile=${env.profile || 'unset'} exec=${env.execBackend || 'unset'} auth=${env.authMode || 'unset'} host=${host} port=${env.port}`,
  )
  details.push(registryMode)
  if (problems.length > 0) {
    return makeCheck('configuration', 'service configuration', 'FAIL', problems.join('; '), 'Fix the values in the env file or re-run "sudo rcm setup"; sandboxed mode must never execute unsandboxed.')
  }
  if (warnings.length > 0) {
    return makeCheck(
      'configuration',
      'service configuration',
      'WARN',
      isDarwin ? warnings.join('; ') : `${warnings.join('; ')} (OAuth, workspace ownership and the Git broker remain enforced)`,
      isDarwin ? 'Only use this LaunchAgent locally with trusted clients.' : 'This opt-in mode is not isolated; re-run "sudo rcm setup --sandboxed" to restore the bubblewrap sandbox.',
    )
  }
  return makeCheck('configuration', 'service configuration', 'PASS', details.join('; '))
}

function checkPermissions(
  layout: Layout,
  env: ReturnType<typeof loadServerEnv>,
  serviceUser: string,
  passwd: ReturnType<typeof lookupUser>,
  isDarwin: boolean,
): Check {
  const problems: string[] = []
  const warnings: string[] = []
  const ownerUid = isDarwin ? currentUid() : 0
  const ownerLabel = isDarwin ? 'the current user' : 'root'
  const expect = (target: string, mode: number, label: string, required = true) => {
    const stat = statOrNull(target)
    if (!stat) {
      if (required) problems.push(`${label} is missing (${target})`)
      return
    }
    if ((stat.mode & 0o7777) !== mode) problems.push(`${label} has mode ${octal(stat.mode)} (expected ${octal(mode)})`)
    if (stat.uid !== ownerUid) problems.push(`${label} is owned by uid ${stat.uid} (expected ${ownerLabel})`)
    if (!isDarwin && stat.gid !== 0) problems.push(`${label} is owned by gid ${stat.gid} (expected root)`)
  }
  expect(layout.etc, 0o700, 'etc directory')
  expect(layout.envFile, 0o600, 'isolated.env')
  expect(layout.ownerPasswordFile, 0o600, 'owner password file')
  const tokenStat = statOrNull(layout.githubTokenFile)
  if (!tokenStat) warnings.push('github-token file is missing')
  else if ((tokenStat.mode & 0o7777) !== 0o600) problems.push(`github-token has mode ${octal(tokenStat.mode)} (expected 0600)`)
  else if (tokenStat.uid !== ownerUid) problems.push(`github-token is owned by uid ${tokenStat.uid} (expected ${ownerLabel})`)
  const registry = statOrNull(env.clientsDir)
  if (!registry) {
    problems.push(`OAuth client registry is missing (${env.clientsDir})`)
  } else {
    if (!registry.isDirectory()) problems.push('OAuth client registry is not a directory')
    if ((registry.mode & (isDarwin ? 0o077 : 0o027)) !== 0) problems.push(`OAuth client registry has unsafe mode ${octal(registry.mode)}`)
    if (registry.uid !== ownerUid) problems.push(`OAuth client registry is not owned by ${ownerLabel}`)
    if (!isDarwin && passwd && registry.gid !== passwd.gid) {
      problems.push(`OAuth client registry group ${registry.gid} does not match the service group ${passwd.gid}`)
    }
  }
  if (!passwd) warnings.push(`service user ${serviceUser} does not exist yet`)
  if (problems.length > 0) {
    return makeCheck('permissions', 'credential and registry permissions', 'FAIL', problems.join('; '), isDarwin ? 'Re-run "rcm setup --full-access" as your local user.' : 'Re-run "sudo rcm setup" to tighten modes and ownership.')
  }
  return makeCheck(
    'permissions',
    'credential and registry permissions',
    warnings.length > 0 ? 'WARN' : 'PASS',
    warnings.length > 0 ? warnings.join('; ') : isDarwin
      ? 'Configuration and registry are private to the logged-in account, shared by the service and jobs.'
      : 'etc 0700 root, env/password 0600 root, client registry write-protected for the service',
    warnings.length > 0 ? 'rcm setup creates the missing credential file; the service will not start without it.' : undefined,
  )
}

async function checkLaunchd(): Promise<Check> {
  const status = await getLaunchdStatus()
  if (!status.installed || !status.running) {
    return makeCheck('launchd', 'LaunchAgent state', 'FAIL', `${status.label} is ${status.state}`, 'Use rcm setup --full-access and rcm start from the logged-in macOS account.')
  }
  return makeCheck('launchd', 'LaunchAgent state', 'PASS', `${status.label} is running as the logged-in user (pid ${status.pid ?? 'unknown'})`)
}

async function checkSystemd(layout: Layout): Promise<Check> {
  if (!which('systemctl')) {
    return makeCheck('systemd', 'systemd unit state', 'WARN', 'systemctl is not available on this host', 'Use a systemd-based host or run the service manually for development.')
  }
  const show = await systemctlShow(layout.unitName)
  if (!show.ok) {
    return makeCheck('systemd', 'systemd unit state', 'FAIL', show.error ?? 'cannot query systemd', 'Install the unit with "sudo rcm setup".')
  }
  if (show.fields.LoadState === 'not-found') {
    return makeCheck('systemd', 'systemd unit state', 'FAIL', `unit ${layout.unitName}.service is not installed`, 'Run "sudo rcm setup" to install the unit.')
  }
  const active = show.fields.ActiveState ?? 'unknown'
  const sub = show.fields.SubState ?? 'unknown'
  const enabled = show.fields.UnitFileState ?? 'unknown'
  if (active === 'active' && sub === 'running') {
    return makeCheck(
      'systemd',
      'systemd unit state',
      'PASS',
      `${layout.unitName}.service is ${enabled} and ${active}/${sub} (pid ${show.fields.MainPID || 'unknown'})`,
    )
  }
  return makeCheck(
    'systemd',
    'systemd unit state',
    'FAIL',
    `${layout.unitName}.service is ${enabled}, ${active}/${sub}`,
    `Inspect "rcm logs --lines 100"; start with "sudo rcm start".`,
  )
}

async function checkPort(env: ReturnType<typeof loadServerEnv>, health: Awaited<ReturnType<typeof fetchHealth>>): Promise<Check> {
  const port = parsePort(String(env.port))
  if (port === null) return makeCheck('port', 'listen address and port', 'FAIL', `PORT=${env.port} is invalid`, 'Fix PORT in the env file.')
  const listeners = await listListeners(port)
  const listenerDetail = listeners.length > 0 ? ` (${listeners.length} socket${listeners.length === 1 ? '' : 's'} listening)` : ''
  if (health.status === 200 && health.health?.service === 'remote-coding-mcp') {
    return makeCheck(
      'port',
      'listen address and port',
      'PASS',
      `${env.host}:${port} is served by remote-coding-mcp${listenerDetail}`,
    )
  }
  if (health.status !== null || listeners.length > 0) {
    const who = health.status === 200 && health.health?.service !== 'remote-coding-mcp' ? 'another service' : 'a process'
    return makeCheck(
      'port',
      'listen address and port',
      'FAIL',
      `${env.host}:${port} is held by ${who} that is not this MCP service`,
      'Stop the conflicting process or change PORT/DATA_DIR and re-run rcm setup.',
    )
  }
  return makeCheck(
    'port',
    'listen address and port',
    'FAIL',
    `nothing is listening on ${env.host}:${port}`,
    'Start the service with "sudo rcm start" (and check "rcm logs").',
  )
}

async function listListeners(port: number): Promise<string[]> {
  const ss = which('ss')
  if (!ss) return []
  const result = await run(ss, ['-Hltn', `sport = :${port}`], { timeoutMs: 5000 })
  if (result.code !== 0) return []
  return result.stdout.split('\n').map((line) => line.trim()).filter(Boolean)
}

function checkStorage(
  layout: Layout,
  env: ReturnType<typeof loadServerEnv>,
  serviceUser: string,
  passwd: ReturnType<typeof lookupUser>,
  isDarwin: boolean,
): Check {
  const problems: string[] = []
  const warnings: string[] = []
  const details: string[] = []
  const inspect = (target: string, label: string) => {
    const stat = statOrNull(target)
    if (!stat) {
      problems.push(`${label} is missing (${target})`)
      return
    }
    if (!stat.isDirectory()) {
      problems.push(`${label} is not a directory (${target})`)
      return
    }
    if ((stat.mode & 0o7777) !== 0o700) problems.push(`${label} has mode ${octal(stat.mode)} (expected 0700)`)
    if (passwd && stat.uid !== passwd.uid) problems.push(`${label} is owned by uid ${stat.uid} (expected ${passwd.uid} ${serviceUser})`)
    else if (!passwd && typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
      problems.push(`${label} is not owned by the current user (service user ${serviceUser} is missing)`)
    }
    try {
      const fsStat = fs.statfsSync(target)
      const total = Number(fsStat.bsize) * Number(fsStat.blocks)
      const free = Number(fsStat.bsize) * Number(fsStat.bavail)
      details.push(`${label} ${formatBytes(free)} free of ${formatBytes(total)}`)
      if (total > 0 && free / total < 0.1) warnings.push(`${label} is ${Math.round((free / total) * 100)}% free`)
      if (free < 1024 * 1024 * 1024) warnings.push(`${label} has less than 1 GiB free`)
    } catch {
      warnings.push(`cannot read filesystem capacity for ${label}`)
    }
  }
  inspect(env.dataDir, 'data directory')
  inspect(env.workspaceDir, 'workspace directory')
  if (env.dataDir === env.workspaceDir) problems.push('data and workspace directories must differ')
  if (!isDarwin) {
    const separateFs = isMountPoint(env.workspaceDir) || isMountPoint(layout.varRoot)
    if (!separateFs) warnings.push('workspace storage is not a separate filesystem; a bounded volume is recommended')
    else details.push('workspace storage is a separate mount point')
  }
  if (problems.length > 0) {
    return makeCheck('storage', 'storage mount, capacity and ownership', 'FAIL', problems.join('; '), isDarwin ? 'Use directories owned by the logged-in user, then re-run rcm setup --full-access.' : 'Re-run "sudo rcm setup" and mount a bounded volume at the workspace path.')
  }
  return makeCheck(
    'storage',
    'storage mount, capacity and ownership',
    warnings.length > 0 ? 'WARN' : 'PASS',
    [details.join('; '), ...warnings].filter(Boolean).join('; '),
    warnings.length > 0 ? 'Give the workspace volume its own filesystem and keep at least 10% free.' : undefined,
  )
}

async function checkGithub(layout: Layout, isDarwin: boolean): Promise<Check> {
  const credential = await resolveGithubToken(layout)
  if (!credential.token) {
    return makeCheck('github', 'GitHub credential', 'FAIL', 'no GitHub credential found', `Provide one with "${isDarwin ? 'rcm setup --full-access' : 'sudo rcm setup'} --github-token-file <file>" or "gh auth login".`)
  }
  const source =
    credential.source === 'env-file'
      ? layout.githubTokenFile
      : credential.source === 'github-token-file-flag'
        ? 'the supplied token file'
        : credential.source === 'gh'
          ? 'gh auth token'
          : 'GITHUB_TOKEN'
  try {
    const response = await httpRequest('https://api.github.com/user', {
      headers: {
        Authorization: `Bearer ${credential.token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'remote-coding-mcp-doctor',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      timeoutMs: 8000,
      maxBytes: 256 * 1024,
    })
    if (response.status === 200) {
      let login = 'unknown'
      try {
        const parsed = JSON.parse(response.body) as { login?: unknown }
        if (typeof parsed.login === 'string') login = parsed.login
      } catch {
        // body shape is not critical
      }
      return makeCheck('github', 'GitHub credential', 'PASS', `REST /user accepted the credential from ${source} as ${login}`)
    }
    if (response.status === 401) {
      return makeCheck('github', 'GitHub credential', 'FAIL', `REST /user rejected the credential from ${source} (401)`, 'Rotate the token: create a new fine-grained PAT and re-run rcm setup --github-token-file.')
    }
    if (response.status === 403) {
      return makeCheck('github', 'GitHub credential', 'WARN', `REST /user returned 403 (rate limit or SSO enforcement) for ${source}`, 'Check token scopes/SSO; the service may still fail to reach allowed repositories.')
    }
    return makeCheck('github', 'GitHub credential', 'WARN', `REST /user returned HTTP ${response.status} for ${source}`, 'Verify outbound network access to api.github.com.')
  } catch (error) {
    return makeCheck(
      'github',
      'GitHub credential',
      'WARN',
      `cannot reach api.github.com (${describeHttpError(error)})`,
      'Check DNS/outbound HTTPS; the credential was not validated.',
    )
  }
}

function checkOauthRegistry(
  env: ReturnType<typeof loadServerEnv>,
  serviceUser: string,
  isDarwin: boolean,
): Check {
  const registry = statOrNull(env.clientsDir)
  if (!registry) {
    return makeCheck(
      'oauth-registry',
      'OAuth client registry',
      'FAIL',
      `registry ${env.clientsDir} does not exist`,
      isDarwin ? 'Run "rcm setup --full-access" as your local user.' : 'Run "sudo rcm setup" to create it with mode 2750 root:remote-coding-mcp.',
    )
  }
  const problems: string[] = []
  if (!registry.isDirectory()) problems.push('not a directory')
  if ((registry.mode & (isDarwin ? 0o077 : 0o027)) !== 0) problems.push(`unsafe mode ${octal(registry.mode)}; expected ${isDarwin ? '0700' : '2750'}`)
  if (registry.uid !== (isDarwin ? currentUid() : 0)) problems.push(`owned by uid ${registry.uid}; expected ${isDarwin ? 'the current user' : 'root'}`)
  let count = 0
  try {
    count = fs.readdirSync(env.clientsDir).filter((name) => CLIENTS_FILE.test(name)).length
  } catch {
    problems.push('contents are unreadable')
  }
  if (problems.length > 0) {
    return makeCheck('oauth-registry', 'OAuth client registry', 'FAIL', `${env.clientsDir}: ${problems.join('; ')}`, isDarwin ? 'Re-run "rcm setup --full-access" as your local user.' : 'Re-run "sudo rcm setup"; the service must read but never write this registry.')
  }
  const group = isDarwin ? null : lookupUser(serviceUser)
  const groupDetail = group && registry.gid === group.gid ? `, group ${serviceUser}` : ''
  return makeCheck(
    'oauth-registry',
    'OAuth client registry',
    isDarwin ? 'WARN' : 'PASS',
    `${count} registered client${count === 1 ? '' : 's'} in ${env.clientsDir} (mode ${octal(registry.mode)}${groupDetail})`,
    isDarwin ? 'Workspace jobs run as the registry owner and can write it.' : undefined,
  )
}

async function checkOauthEndpoints(env: ReturnType<typeof loadServerEnv>): Promise<Check> {
  const port = parsePort(String(env.port))
  if (port === null) return makeCheck('oauth-endpoints', 'OAuth discovery and anonymous 401', 'FAIL', 'PORT is invalid')
  const base = `http://127.0.0.1:${port}`
  const problems: string[] = []
  const details: string[] = []
  try {
    const protectedRes = await httpRequest(`${base}/.well-known/oauth-protected-resource`, { timeoutMs: 4000, maxBytes: 256 * 1024 })
    if (protectedRes.status !== 200) {
      problems.push(`oauth-protected-resource returned HTTP ${protectedRes.status}`)
    } else {
      try {
        const parsed = JSON.parse(protectedRes.body) as Record<string, unknown>
        if (typeof parsed.resource !== 'string' || !Array.isArray(parsed.authorization_servers)) {
          problems.push('oauth-protected-resource is missing resource or authorization_servers')
        } else {
          details.push('OAuth protected-resource metadata is served')
        }
      } catch {
        problems.push('oauth-protected-resource body is not JSON')
      }
    }
  } catch (error) {
    problems.push(`oauth-protected-resource request failed (${describeHttpError(error)})`)
  }
  try {
    const discovery = await httpRequest(`${base}/.well-known/oauth-authorization-server`, { timeoutMs: 4000, maxBytes: 256 * 1024 })
    if (discovery.status !== 200) {
      problems.push(`discovery returned HTTP ${discovery.status}`)
    } else {
      let parsed: Record<string, unknown> = {}
      try {
        parsed = JSON.parse(discovery.body) as Record<string, unknown>
      } catch {
        problems.push('discovery body is not JSON')
      }
      if (typeof parsed.authorization_endpoint !== 'string') problems.push('discovery is missing authorization_endpoint')
      if (typeof parsed.token_endpoint !== 'string') problems.push('discovery is missing token_endpoint')
      if (env.values.OAUTH_CLIENT_REGISTRY && typeof parsed.registration_endpoint === 'string') {
        problems.push('discovery still advertises dynamic registration while a manual registry is configured')
      }
      details.push('OAuth discovery is served')
    }
  } catch (error) {
    problems.push(`discovery request failed (${describeHttpError(error)})`)
  }
  try {
    const anonymous = await httpRequest(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      timeoutMs: 4000,
      maxBytes: 64 * 1024,
    })
    if (anonymous.status !== 401) problems.push(`anonymous /mcp returned HTTP ${anonymous.status} (expected 401)`)
    else {
      const challenge = anonymous.headers['www-authenticate']
      if (!challenge) problems.push('anonymous /mcp 401 is missing WWW-Authenticate')
      details.push('anonymous /mcp is rejected with 401')
    }
  } catch (error) {
    problems.push(`anonymous /mcp request failed (${describeHttpError(error)})`)
  }
  if (problems.length > 0) {
    return makeCheck(
      'oauth-endpoints',
      'OAuth discovery and anonymous 401',
      'FAIL',
      problems.join('; '),
      'Start the service and check that OAUTH_CLIENT_REGISTRY and PUBLIC_BASE_URL are set; never expose /mcp without auth.',
    )
  }
  return makeCheck('oauth-endpoints', 'OAuth discovery and anonymous 401', 'PASS', details.join('; '))
}

async function checkPublicUrl(env: ReturnType<typeof loadServerEnv>, layout: Layout): Promise<Check> {
  const raw = env.publicBaseUrl
  if (!raw) {
    return makeCheck('public-url', 'public URL TLS and reachability', 'WARN', 'PUBLIC_BASE_URL is not configured', 'Set --public-url during rcm setup before exposing the service.')
  }
  let base: string
  try {
    base = validatePublicUrl(raw)
  } catch (error) {
    return makeCheck('public-url', 'public URL TLS and reachability', 'FAIL', error instanceof CliError ? error.message : String(error), 'Use a canonical HTTPS origin, for example https://mcp.example.com.')
  }
  const url = new URL(base)
  if (['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname)) {
    return makeCheck(
      'public-url',
      'public URL TLS and reachability',
      'WARN',
      `${base} is loopback; public TLS and reachability were not checked`,
      'Configure an HTTPS hostname in front of the service before connecting a remote MCP client.',
    )
  }
  const problems: string[] = []
  const warnings: string[] = []
  const details: string[] = []
  let health: HealthInfo | null = null
  let certificate: { daysLeft: number; validTo: string } | undefined
  try {
    const response = await httpRequest(`${base}/healthz`, { timeoutMs: 8000, maxBytes: 64 * 1024 })
    certificate = response.certificate
    if (response.status !== 200) problems.push(`https /healthz returned HTTP ${response.status}`)
    else {
      try {
        const parsed = JSON.parse(response.body) as Record<string, unknown>
        if (parsed.service !== 'remote-coding-mcp' || parsed.ok !== true) problems.push('https /healthz did not identify this service')
        else {
          health = {
            ok: true,
            service: 'remote-coding-mcp',
            version: typeof parsed.version === 'string' ? parsed.version : null,
            profile: typeof parsed.deployment_profile === 'string' ? parsed.deployment_profile : null,
            execBackend: typeof parsed.exec_backend === 'string' ? parsed.exec_backend : null,
            authMode: typeof parsed.auth_mode === 'string' ? parsed.auth_mode : null,
            raw: parsed,
          }
          details.push(`https /healthz ok (version ${health.version ?? 'unknown'})`)
        }
      } catch {
        problems.push('https /healthz body is not JSON')
      }
    }
  } catch (error) {
    const described = describeHttpError(error)
    if (/CERT|TLS|SSL|SELF_SIGNED|ALTNAME|DEPTH_ZERO|UNABLE_TO_VERIFY/i.test(described)) {
      problems.push(`TLS validation failed (${described})`)
    } else {
      warnings.push(`cannot reach ${base} from this host (${described})`)
    }
  }
  if (certificate) {
    if (certificate.daysLeft < 0) problems.push(`TLS certificate expired on ${certificate.validTo}`)
    else if (certificate.daysLeft < 14) warnings.push(`TLS certificate expires in ${certificate.daysLeft} day(s)`)
    else details.push(`TLS certificate valid for ${certificate.daysLeft} day(s)`)
  }
  if (health) {
    if (health.profile !== 'isolated') problems.push(`public healthz reports deployment_profile=${health.profile ?? 'unknown'}`)
    const expectedExec = isFullAccess(env) ? 'local' : 'sandbox'
    if (health.execBackend !== expectedExec) problems.push(`public healthz reports exec_backend=${health.execBackend ?? 'unknown'} (expected ${expectedExec})`)
    const installed = installedVersion(layout)
    if (installed && health.version !== installed) {
      warnings.push(`public healthz version ${health.version ?? 'unknown'} differs from installed ${installed}`)
    }
  }
  try {
    const protectedRes = await httpRequest(`${base}/.well-known/oauth-protected-resource`, { timeoutMs: 8000, maxBytes: 256 * 1024 })
    if (protectedRes.status !== 200) problems.push(`public OAuth protected-resource returned HTTP ${protectedRes.status}`)
    else details.push('public OAuth protected-resource is served')
  } catch (error) {
    const described = describeHttpError(error)
    if (/CERT|TLS|SSL|SELF_SIGNED|ALTNAME|DEPTH_ZERO|UNABLE_TO_VERIFY/i.test(described)) problems.push(`public protected-resource TLS failure (${described})`)
    else warnings.push(`public OAuth protected-resource unreachable (${described})`)
  }
  try {
    const discovery = await httpRequest(`${base}/.well-known/oauth-authorization-server`, { timeoutMs: 8000, maxBytes: 256 * 1024 })
    if (discovery.status !== 200) problems.push(`public OAuth discovery returned HTTP ${discovery.status}`)
    else details.push('public OAuth discovery is served')
  } catch (error) {
    const described = describeHttpError(error)
    if (/CERT|TLS|SSL|SELF_SIGNED|ALTNAME|DEPTH_ZERO|UNABLE_TO_VERIFY/i.test(described)) problems.push(`public discovery TLS failure (${described})`)
    else warnings.push(`public OAuth discovery unreachable (${described})`)
  }
  try {
    const anonymous = await httpRequest(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      timeoutMs: 8000,
      maxBytes: 64 * 1024,
    })
    if (anonymous.status !== 401) problems.push(`public anonymous /mcp returned HTTP ${anonymous.status} (expected 401)`)
    else details.push('public anonymous /mcp is rejected with 401')
  } catch (error) {
    const described = describeHttpError(error)
    if (/CERT|TLS|SSL|SELF_SIGNED|ALTNAME|DEPTH_ZERO|UNABLE_TO_VERIFY/i.test(described)) problems.push(`public /mcp TLS failure (${described})`)
    else warnings.push(`public /mcp unreachable (${described})`)
  }
  if (problems.length > 0) {
    return makeCheck(
      'public-url',
      'public URL TLS and reachability',
      'FAIL',
      problems.join('; '),
      `Verify DNS, proxy routing and certificate for ${base}; do not put a browser challenge in front of /mcp.`,
    )
  }
  const text = [details.join('; '), ...warnings].filter(Boolean).join('; ')
  return makeCheck(
    'public-url',
    'public URL TLS and reachability',
    warnings.length > 0 ? 'WARN' : 'PASS',
    text,
    warnings.length > 0 ? 'The public entry point is not fully verified; fix the warning before relying on it.' : undefined,
  )
}

const CHECK_IMPACT: Record<string, string> = {
  runtime: 'Missing or outdated runtime dependencies prevent the server or sandbox from starting.',
  'runtime-provider': 'Disabled or misconfigured coding runtimes cannot serve workspace tools.',
  'model-broker': 'The call_model tool cannot reach upstream models until the broker socket and keys are healthy.',
  sandbox: 'Without a working bubblewrap sandbox, isolated mode refuses to run workspace commands.',
  configuration: 'Invalid isolated.env settings prevent the server from starting or enforcing security policies.',
  permissions: 'Unsafe permissions or ownership can block the service from reading credentials or expose secrets.',
  systemd: 'The background service is not running, so MCP clients cannot connect.',
  launchd: 'The macOS LaunchAgent is not running, so local MCP clients cannot connect.',
  port: 'Loopback traffic cannot reach Remote Coding MCP on the configured port.',
  storage: 'Workspaces or control-plane state cannot be stored safely until directory ownership and space are fixed.',
  github: 'Workspace cloning, pushing, and GitHub operations will fail without a valid GitHub credential.',
  'oauth-registry': 'OAuth clients cannot authenticate until the client registry exists with safe permissions.',
  'oauth-endpoints': 'OAuth discovery or anonymous 401 protection is broken on the local server.',
  'public-url': 'Remote MCP clients such as Gemini App cannot complete HTTPS/OAuth handshake until the public endpoint passes.',
}

export function renderDoctorReport(report: DoctorReport, output: Output): void {
  for (const check of report.checks) {
    if (check.status === 'PASS') {
      output.line(`[PASS] ${check.title}: ${check.detail}`)
      continue
    }
    output.line(`[${check.status}] ${check.title}`)
    output.line(`       Reason:    ${check.detail}`)
    const impact = CHECK_IMPACT[check.id]
    if (impact) {
      output.line(`       Impact:    ${impact}`)
    }
    if (check.hint) {
      output.line(`       Next step: ${check.hint}`)
    }
  }
  const failures = report.checks.filter((check) => check.status === 'FAIL').length
  const warnings = report.checks.filter((check) => check.status === 'WARN').length
  output.line(
    `${failures === 0 ? 'doctor OK' : 'doctor FAILED'}: ${report.checks.length} checks, ${failures} failed, ${warnings} warning${warnings === 1 ? '' : 's'}`,
  )
}
