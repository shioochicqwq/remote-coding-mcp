import fs from 'node:fs'
import path from 'node:path'
import { booleanFlag, parseFlags, stringFlag, unknownPositionals } from './args.js'
import { LAYOUT_FLAGS, layoutFromFlags } from './flags.js'
import { mergeEnvText, readEnvFile, SERVICE_USER, type Layout } from './layout.js'
import { lookupUser } from './probe.js'
import { dshBridgeEnv, isFullAccess, loadServerEnv, trustedRootExecutable, waitForHealth } from './serverenv.js'
import { CliError, createOutput, firstLine, isRoot, readFileSyncOrNull, run, which, type Output } from './util.js'
import {
  evaluateRuntimeMatrix,
  type RuntimeProviderId,
  type RuntimeToolMode,
} from '../runtime/provider.js'

const RUNTIME_USAGE = [
  'Usage: rcm runtime <detect|status|use|enable|disable> [options]',
  '',
  'Subcommands:',
  '  detect [--json]                          enumerate installed harnesses (read-only, no model credentials read)',
  '  status [--json]                          show default and all enabled runtimes, paths, versions and compatibility',
  '  use <native|pi|dsh|codex> [options]      probe and switch default runtime provider',
  '  enable <native|pi|dsh|codex> [options]   probe and add a runtime to ENABLED_RUNTIME_PROVIDERS',
  '  disable <native|pi|dsh|codex> [options]  remove a runtime from ENABLED_RUNTIME_PROVIDERS',
  '',
  'Options for "use":',
  '  --mode <compatible|native>               MCP tool mode (default: compatible for native, native for harnesses)',
  '  --path <ABS_PATH>                        administrator-selected absolute path to harness SDK/binary',
  '  --preset <NAME>                          optional preset name (e.g. pareto for dsh)',
  '',
  'Options for "enable":',
  '  --path <ABS_PATH>                        explicit absolute path to harness SDK/binary',
  '  --dsh-cli-path <ABS_PATH>                DSH_CLI_PATH (for dsh)',
  '  --dsh-pareto-path <ABS_PATH>             DSH_PARETO_PATH (for dsh)',
  '  --dsh-node-path <ABS_PATH>               DSH_NODE_PATH (for dsh)',
  '  --full-access                            switch EXEC_BACKEND=local and ALLOW_UNSANDBOXED_EXEC=1 when needed',
  '  --restart                                restart the systemd service after updating configuration',
  '',
  'Options for "disable":',
  '  --restart                                restart the systemd service after updating configuration',
  '',
  'Common options:',
  '  --json                                   machine-readable output',
].join('\n')

export const PROVIDER_PATH_ENV_KEY: Partial<Record<RuntimeProviderId, string>> = {
  pi: 'PI_INSTALL_PATH',
  codex: 'CODEX_INSTALL_PATH',
  dsh: 'DSH_INSTALL_PATH',
}

export const RUNTIME_INSTALL_GUIDANCE: Record<Exclude<RuntimeProviderId, 'native'>, string> = {
  pi: 'npm install -g @mariozechner/pi-coding-agent',
  codex: 'npm install -g @openai/codex',
  dsh: 'Install DeepSeek Harness (dsh) and configure DSH_INSTALL_PATH / DSH_CLI_PATH',
}

export interface ServiceUserAccessCheck {
  accessible: boolean
  reason: string | null
  checkedAsUser: string | null
}

/**
 * Verify whether the RCM service user (e.g. `remote-coding-mcp`) can traverse and read/execute
 * a detected external harness path. Never executes the harness binary itself.
 */
export async function checkServiceUserAccess(
  targetPath: string,
  options: {
    serviceUser?: string
    isRootFn?: () => boolean
    runFn?: typeof run
    runuserPath?: string | null
    lookupUserFn?: typeof lookupUser
    protectHome?: boolean
    executable?: boolean
    useCurrentUser?: boolean
  } = {},
): Promise<ServiceUserAccessCheck> {
  const serviceUser = options.serviceUser ?? (options.useCurrentUser ? 'current user' : SERVICE_USER)
  const root = (options.isRootFn ?? isRoot)()
  if (!path.isAbsolute(targetPath)) {
    return { accessible: false, reason: `Path is not absolute: ${targetPath}`, checkedAsUser: null }
  }

  // Heuristic check for paths under /root (inaccessible to unprivileged service user)
  const normalized = path.resolve(targetPath)
  if (normalized === '/root' || normalized.startsWith('/root/')) {
    return {
      accessible: false,
      reason: `Path ${normalized} is under /root and cannot be accessed by service user "${serviceUser}".`,
      checkedAsUser: serviceUser,
    }
  }

  // systemd's ProtectHome masks these directories even if Unix mode bits permit access.
  // Check symlink targets as well as the path the service will open.
  let resolved: string
  try {
    resolved = fs.realpathSync(normalized)
  } catch {
    return { accessible: false, reason: `Cannot resolve ${normalized}.`, checkedAsUser: serviceUser }
  }
  if (options.protectHome && [normalized, resolved].some((candidate) =>
    ['/home', '/root', '/run/user'].some((dir) => candidate === dir || candidate.startsWith(`${dir}/`)),
  )) {
    return {
      accessible: false,
      reason: `The systemd unit's ProtectHome hides ${normalized}. Use a service-accessible path outside home directories.`,
      checkedAsUser: serviceUser,
    }
  }

  // Use the service identity when available; do not execute the discovered harness itself.
  let stat: fs.Stats
  try {
    stat = fs.statSync(resolved)
  } catch {
    return { accessible: false, reason: `Cannot inspect ${normalized}.`, checkedAsUser: serviceUser }
  }
  const needsExecute = options.executable || stat.isDirectory()
  if (options.useCurrentUser) {
    try {
      fs.accessSync(normalized, fs.constants.R_OK | (needsExecute ? fs.constants.X_OK : 0))
      return { accessible: true, reason: null, checkedAsUser: serviceUser }
    } catch {
      return { accessible: false, reason: `The current user cannot access ${normalized}.`, checkedAsUser: serviceUser }
    }
  }
  const userRecord = (options.lookupUserFn ?? lookupUser)(serviceUser)
  if (root && userRecord && userRecord.uid !== 0) {
    const runuser = options.runuserPath !== undefined
      ? options.runuserPath
      : trustedRootExecutable(['/usr/sbin/runuser', '/sbin/runuser'])
    if (runuser) {
      const testAccess = (flag: '-r' | '-x') => (options.runFn ?? run)(runuser, ['-u', serviceUser, '--', 'test', flag, normalized], {
        timeoutMs: 5_000,
        env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin' },
      })
      if ((await testAccess('-r')).code !== 0 || (needsExecute && (await testAccess('-x')).code !== 0)) {
        return {
          accessible: false,
          reason: `Service user "${serviceUser}" cannot read/traverse ${normalized} (check directory permissions).`,
          checkedAsUser: serviceUser,
        }
      }
      return { accessible: true, reason: null, checkedAsUser: serviceUser }
    }
  }

  // Static permission inspection fallback (checks world-readable/traversable bits along the path)
  try {
    if (process.platform !== 'win32') {
      const worldRead = (stat.mode & 0o004) !== 0
      const worldExec = (stat.mode & 0o001) !== 0
      if (!worldRead || (needsExecute && !worldExec)) {
        return {
          accessible: false,
          reason: `${normalized} is not world-readable/accessible for service user "${serviceUser}" (mode ${(stat.mode & 0o777).toString(8)}).`,
          checkedAsUser: serviceUser,
        }
      }
      // The service needs traversal on both the supplied path and any symlink target.
      for (const candidate of new Set([normalized, resolved])) {
        let dir = path.dirname(candidate)
        while (dir !== path.dirname(dir)) {
          const dstat = fs.statSync(dir)
          if ((dstat.mode & 0o001) === 0) {
            return {
              accessible: false,
              reason: `Parent directory ${dir} is not traversable by service user "${serviceUser}" (mode ${(dstat.mode & 0o777).toString(8)}).`,
              checkedAsUser: serviceUser,
            }
          }
          dir = path.dirname(dir)
        }
      }
    }
    return { accessible: true, reason: null, checkedAsUser: serviceUser }
  } catch (err) {
    return {
      accessible: false,
      reason: `Cannot inspect ${normalized}: ${err instanceof Error ? err.message : String(err)}`,
      checkedAsUser: serviceUser,
    }
  }
}

function isRuntimeProviderId(raw: string): raw is RuntimeProviderId {
  return raw === 'native' || raw === 'pi' || raw === 'dsh' || raw === 'codex'
}

export function resolveProviderInstallPath(
  provider: RuntimeProviderId,
  values: Record<string, string>,
): string {
  if (provider === 'native') return ''
  const key = PROVIDER_PATH_ENV_KEY[provider]
  if (key && values[key]?.trim()) return values[key].trim()
  const defaultProvider = (values.RUNTIME_PROVIDER || 'native').trim().toLowerCase()
  if (defaultProvider === provider && values.RUNTIME_INSTALL_PATH?.trim()) {
    return values.RUNTIME_INSTALL_PATH.trim()
  }
  return ''
}

export function resolveEnabledRuntimeProviders(values: Record<string, string>): RuntimeProviderId[] {
  const defaultRaw = (values.RUNTIME_PROVIDER || 'native').trim().toLowerCase()
  const defaultProvider: RuntimeProviderId = isRuntimeProviderId(defaultRaw) ? defaultRaw : 'native'
  const result: RuntimeProviderId[] = []
  const add = (id: RuntimeProviderId) => {
    if (!result.includes(id)) result.push(id)
  }

  const explicit = values.ENABLED_RUNTIME_PROVIDERS?.trim()
  if (explicit) {
    for (const token of explicit.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) {
      if (isRuntimeProviderId(token)) add(token)
    }
    add(defaultProvider)
  } else {
    add('native')
    add(defaultProvider)
  }

  for (const id of ['pi', 'codex', 'dsh'] as const) {
    const key = PROVIDER_PATH_ENV_KEY[id]!
    if (values[key]?.trim()) add(id)
  }
  return result
}

function countRunningJobs(dataDir: string): number {
  const jobsFile = path.join(dataDir, 'state', 'jobs.json')
  const raw = readFileSyncOrNull(jobsFile)
  if (!raw) return 0
  try {
    const parsed = JSON.parse(raw) as Record<string, { status?: unknown }>
    return Object.values(parsed).filter((j) => j && j.status === 'running').length
  } catch {
    return 0
  }
}

function parseProviderId(raw: string | undefined): RuntimeProviderId {
  if (raw && isRuntimeProviderId(raw)) return raw
  throw new CliError(`Unknown runtime provider "${raw ?? ''}".`, 'Use one of: native, pi, dsh, codex.')
}

function parseToolMode(raw: string | undefined, provider: RuntimeProviderId): RuntimeToolMode {
  if (!raw) return provider === 'native' ? 'compatible' : 'native'
  if (raw === 'compatible' || raw === 'native') return raw
  throw new CliError(`Invalid --mode "${raw}".`, 'Use "compatible" or "native".')
}

function assertAbsoluteFlag(value: string | undefined, flagName: string): string {
  if (!value) return ''
  if (!path.isAbsolute(value)) {
    throw new CliError(`${flagName} must be an absolute path, got "${value}".`)
  }
  return value
}

function writeEnvAtomic(envFile: string, text: string): void {
  const tmpEnv = `${envFile}.tmp.${process.pid}`
  fs.writeFileSync(tmpEnv, text, { mode: 0o600 })
  fs.renameSync(tmpEnv, envFile)
}

async function restartServiceIfRequested(layout: Layout, port: number, output: Output): Promise<void> {
  if (!isRoot()) {
    throw new CliError(
      'Restarting the service with --restart requires root.',
      'Re-run with sudo, or run "sudo rcm restart" separately.',
    )
  }
  const systemctl = which('systemctl')
  if (!systemctl) {
    throw new CliError('systemd (systemctl) is not available on this host.', 'Restart the service manually.')
  }
  const res = await run(systemctl, ['restart', `${layout.unitName}.service`], { timeoutMs: 60_000 })
  if (res.code !== 0) {
    throw new CliError(
      `Failed to restart ${layout.unitName}.service: ${firstLine(res.stderr) || `exit ${res.code}`}`,
      'Inspect "rcm logs --lines 50" for details.',
    )
  }
  const health = await waitForHealth(port, { timeoutMs: 30_000 })
  if (!health.ok) {
    throw new CliError(
      `Service restarted but did not become healthy: ${health.lastError ?? 'no health response'}`,
      'Inspect "rcm logs --lines 50" and "rcm doctor".',
    )
  }
  output.note(`Restarted ${layout.unitName}.service (health ok).`)
}

export async function runRuntime(argv: readonly string[]): Promise<number> {
  const [sub, ...rest] = argv
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    console.log(RUNTIME_USAGE)
    return sub ? 0 : 1
  }

  if (sub === 'detect') {
    const parsed = parseFlags(rest, {
      ...LAYOUT_FLAGS,
      json: 'boolean',
      help: 'boolean',
      'pi-path': 'string',
      'dsh-path': 'string',
      'codex-path': 'string',
    })
    if (booleanFlag(parsed.flags, 'help')) {
      console.log(RUNTIME_USAGE)
      return 0
    }
    if (parsed.positional.length > 0) unknownPositionals('runtime detect', parsed.positional)
    const output = createOutput(booleanFlag(parsed.flags, 'json'))
    const probes = await (await import('../runtime/registry.js')).detectInstalledRuntimes({
      piPath: stringFlag(parsed.flags, 'pi-path'),
      dshPath: stringFlag(parsed.flags, 'dsh-path'),
      codexPath: stringFlag(parsed.flags, 'codex-path'),
    })
    if (parsed.flags.json) {
      output.jsonOut({ runtimes: probes })
      return 0
    }
    for (const p of probes) {
      const ver = p.version ? ` v${p.version}` : ''
      const loc = p.installPath ? ` (${p.installPath})` : ''
      const detail = p.reason ? ` - ${p.reason}` : ''
      output.line(`${p.id.padEnd(8)} ${p.status.padEnd(13)}${ver}${loc}${detail}`)
    }
    return 0
  }

  if (sub === 'status') {
    const parsed = parseFlags(rest, { ...LAYOUT_FLAGS, json: 'boolean', help: 'boolean' })
    if (booleanFlag(parsed.flags, 'help')) {
      console.log(RUNTIME_USAGE)
      return 0
    }
    if (parsed.positional.length > 0) unknownPositionals('runtime status', parsed.positional)
    const output = createOutput(booleanFlag(parsed.flags, 'json'))
    const layout = layoutFromFlags(parsed.flags)
    const env = loadServerEnv(layout)
    const defaultProvider = (env.values.RUNTIME_PROVIDER || 'native') as RuntimeProviderId
    const defaultMode = (env.values.RUNTIME_TOOL_MODE || (defaultProvider === 'native' ? 'compatible' : 'native')) as RuntimeToolMode
    const preset = env.values.RUNTIME_PRESET || ''
    const execBackend = (env.execBackend || 'local') as 'local' | 'podman' | 'sandbox'
    const deploymentProfile = (env.profile || 'development') as 'development' | 'preview' | 'isolated'
    const fullAccess = isFullAccess(env)
    const enabledProviders = resolveEnabledRuntimeProviders(env.values)

    const entries = await Promise.all(
      enabledProviders.map(async (id) => {
        const mode: RuntimeToolMode = id === defaultProvider ? defaultMode : (id === 'native' ? 'compatible' : 'native')
        const installPath = resolveProviderInstallPath(id, env.values)
        const matrix = evaluateRuntimeMatrix({
          runtimeProvider: id,
          runtimeToolMode: mode,
          runtimeInstallPath: installPath,
          deploymentProfile,
          execBackend,
          allowUnsandboxedExec: fullAccess,
        })
        const probe = await (await import('../runtime/registry.js')).probeRuntimeProvider(id, {
          installPath: installPath || undefined,
          config: { execBackend, deploymentProfile, maxJobTimeoutMs: 120_000 },
          runtimePreset: preset,
          dshBridgeEnv: dshBridgeEnv(env.values),
        })
        return {
          id,
          is_default: id === defaultProvider,
          mode,
          install_path: installPath || null,
          effective_isolation: matrix.effectiveIsolation,
          matrix_allowed: matrix.allowed,
          matrix_reason: matrix.reason ?? null,
          probe,
        }
      }),
    )

    const primary = entries.find((entry) => entry.id === defaultProvider) ?? entries[0]!
    const allHealthy = entries.every((entry) => entry.matrix_allowed && entry.probe.available)
    const summary = {
      provider: primary.id,
      mode: primary.mode,
      install_path: primary.install_path,
      preset: preset || null,
      deployment_profile: deploymentProfile,
      exec_backend: execBackend,
      effective_isolation: primary.effective_isolation,
      matrix_allowed: primary.matrix_allowed,
      matrix_reason: primary.matrix_reason,
      probe: primary.probe,
      enabled_providers: entries,
    }
    if (parsed.flags.json) {
      output.jsonOut(summary)
      return allHealthy ? 0 : 1
    }
    output.line(`default:   ${primary.id} (mode=${primary.mode}, isolation=${primary.effective_isolation})`)
    output.line(`profile:   ${deploymentProfile} (exec_backend=${execBackend}${fullAccess ? ', full-access' : ''})`)
    if (preset) output.line(`preset:    ${preset}`)
    output.line(`enabled (${entries.length}):`)
    for (const entry of entries) {
      const marker = entry.is_default ? ' [default]' : ''
      const ver = entry.probe.version ? ` v${entry.probe.version}` : ''
      const compat = entry.matrix_allowed ? `matrix=ok (${entry.effective_isolation})` : `matrix=BLOCKED`
      output.line(`  - ${entry.id}${marker}: ${entry.probe.status}${ver}, ${compat}`)
      if (entry.install_path) output.line(`    path:  ${entry.install_path}`)
      if (!entry.matrix_allowed && entry.matrix_reason) output.line(`    error: ${entry.matrix_reason}`)
      if (entry.probe.reason) output.line(`    probe: ${entry.probe.reason}`)
    }
    return allHealthy ? 0 : 1
  }

  if (sub === 'enable') {
    const parsed = parseFlags(rest, {
      ...LAYOUT_FLAGS,
      path: 'string',
      'dsh-cli-path': 'string',
      'dsh-pareto-path': 'string',
      'dsh-node-path': 'string',
      'full-access': 'boolean',
      restart: 'boolean',
      json: 'boolean',
      help: 'boolean',
    })
    if (booleanFlag(parsed.flags, 'help')) {
      console.log(RUNTIME_USAGE)
      return 0
    }
    const provider = parseProviderId(parsed.positional[0])
    if (parsed.positional.length > 1) unknownPositionals('runtime enable', parsed.positional.slice(1))

    const explicitPath = assertAbsoluteFlag(stringFlag(parsed.flags, 'path'), '--path')
    const dshCliPath = assertAbsoluteFlag(stringFlag(parsed.flags, 'dsh-cli-path'), '--dsh-cli-path')
    const dshParetoPath = assertAbsoluteFlag(stringFlag(parsed.flags, 'dsh-pareto-path'), '--dsh-pareto-path')
    const dshNodePath = assertAbsoluteFlag(stringFlag(parsed.flags, 'dsh-node-path'), '--dsh-node-path')
    const enableFullAccess = booleanFlag(parsed.flags, 'full-access')
    const doRestart = booleanFlag(parsed.flags, 'restart')

    if (provider !== 'dsh' && (dshCliPath || dshParetoPath || dshNodePath)) {
      throw new CliError(
        '--dsh-cli-path, --dsh-pareto-path, and --dsh-node-path are only valid for the "dsh" provider.',
      )
    }

    const output = createOutput(booleanFlag(parsed.flags, 'json'))
    const layout = layoutFromFlags(parsed.flags)
    const env = loadServerEnv(layout)
    if (!env.envFileExists) {
      throw new CliError(`Configuration file ${layout.envFile} does not exist.`, 'Run "rcm setup" first.')
    }

    const deploymentProfile = (env.profile || 'isolated') as 'development' | 'preview' | 'isolated'
    let execBackend = (env.execBackend || 'sandbox') as 'local' | 'podman' | 'sandbox'
    let fullAccess = isFullAccess(env)
    let switchedToFullAccess = false

    if (provider !== 'native' && deploymentProfile === 'isolated' && !fullAccess) {
      if (!enableFullAccess) {
        throw new CliError(
          `Cannot enable external runtime "${provider}" under isolated + ${execBackend} mode (external harnesses are not sandboxed).`,
          `Re-run with --full-access to switch to EXEC_BACKEND=local and ALLOW_UNSANDBOXED_EXEC=1: rcm runtime enable ${provider} --full-access`,
        )
      }
      execBackend = 'local'
      fullAccess = true
      switchedToFullAccess = true
    }

    const nextDshBridgeEnv = {
      DSH_CLI_PATH: dshCliPath || env.values.DSH_CLI_PATH || undefined,
      DSH_PARETO_PATH: dshParetoPath || env.values.DSH_PARETO_PATH || undefined,
      DSH_NODE_PATH: dshNodePath || env.values.DSH_NODE_PATH || undefined,
    }

    const probeInputPath = explicitPath || resolveProviderInstallPath(provider, env.values) || undefined
    const probe = await (await import('../runtime/registry.js')).probeRuntimeProvider(provider, {
      installPath: probeInputPath,
      config: { execBackend, deploymentProfile, maxJobTimeoutMs: 120_000 },
      runtimePreset: env.values.RUNTIME_PRESET,
      dshBridgeEnv: nextDshBridgeEnv,
    })

    const resolvedInstallPath = provider === 'native' ? '' : (probe.installPath ?? explicitPath)
    const mode: RuntimeToolMode = provider === 'native' ? 'compatible' : 'native'
    const matrix = evaluateRuntimeMatrix({
      runtimeProvider: provider,
      runtimeToolMode: mode,
      runtimeInstallPath: resolvedInstallPath,
      deploymentProfile,
      execBackend,
      allowUnsandboxedExec: fullAccess,
    })

    if (!matrix.allowed) {
      throw new CliError(matrix.reason ?? `Unsupported runtime configuration for "${provider}".`)
    }
    if (!probe.available) {
      throw new CliError(
        probe.reason ?? `Runtime provider "${provider}" is not available on this host.`,
        provider === 'dsh'
          ? 'Pass --path <launcher> (and optionally --dsh-cli-path / --dsh-pareto-path / --dsh-node-path).'
          : `Install ${provider} or pass --path <ABS_PATH>.`,
      )
    }

    const existingText = fs.readFileSync(layout.envFile, 'utf8')
    const current = readEnvFile(layout.envFile)
    const enabledList = resolveEnabledRuntimeProviders(current)
    if (!enabledList.includes(provider)) enabledList.push(provider)

    const desired: Record<string, string> = {
      ...current,
      ENABLED_RUNTIME_PROVIDERS: enabledList.join(','),
    }

    const pathKey = PROVIDER_PATH_ENV_KEY[provider]
    if (pathKey && resolvedInstallPath) {
      desired[pathKey] = resolvedInstallPath
    }
    if (provider === 'dsh') {
      if (dshCliPath) desired.DSH_CLI_PATH = dshCliPath
      if (dshParetoPath) desired.DSH_PARETO_PATH = dshParetoPath
      if (dshNodePath) desired.DSH_NODE_PATH = dshNodePath
    }
    if (switchedToFullAccess) {
      desired.EXEC_BACKEND = 'local'
      desired.ALLOW_UNSANDBOXED_EXEC = '1'
    }

    const merged = mergeEnvText(existingText, desired)
    writeEnvAtomic(layout.envFile, merged.text)

    let restarted = false
    if (doRestart) {
      await restartServiceIfRequested(layout, env.port, output)
      restarted = true
    }

    const result = {
      ok: true,
      action: 'enable',
      provider,
      install_path: resolvedInstallPath || null,
      enabled_providers: enabledList,
      switched_to_full_access: switchedToFullAccess,
      effective_isolation: matrix.effectiveIsolation,
      changed_keys: merged.changedKeys,
      restarted,
    }
    if (parsed.flags.json) {
      output.jsonOut(result)
      return 0
    }
    output.line(`Enabled runtime "${provider}" (enabled: ${enabledList.join(', ')}).`)
    if (resolvedInstallPath) output.line(`path: ${resolvedInstallPath}`)
    if (switchedToFullAccess) {
      output.line('isolation: switched to full access (EXEC_BACKEND=local, ALLOW_UNSANDBOXED_EXEC=1).')
    }
    if (!restarted) {
      output.line('Run "sudo rcm restart" to apply the updated runtime configuration.')
    }
    return 0
  }

  if (sub === 'disable') {
    const parsed = parseFlags(rest, {
      ...LAYOUT_FLAGS,
      restart: 'boolean',
      json: 'boolean',
      help: 'boolean',
    })
    if (booleanFlag(parsed.flags, 'help')) {
      console.log(RUNTIME_USAGE)
      return 0
    }
    const provider = parseProviderId(parsed.positional[0])
    if (parsed.positional.length > 1) unknownPositionals('runtime disable', parsed.positional.slice(1))
    const doRestart = booleanFlag(parsed.flags, 'restart')

    const output = createOutput(booleanFlag(parsed.flags, 'json'))
    const layout = layoutFromFlags(parsed.flags)
    const env = loadServerEnv(layout)
    if (!env.envFileExists) {
      throw new CliError(`Configuration file ${layout.envFile} does not exist.`, 'Run "rcm setup" first.')
    }

    const existingText = fs.readFileSync(layout.envFile, 'utf8')
    const current = readEnvFile(layout.envFile)
    const defaultRaw = (current.RUNTIME_PROVIDER || 'native').trim().toLowerCase()
    const defaultProvider: RuntimeProviderId = isRuntimeProviderId(defaultRaw) ? defaultRaw : 'native'
    const enabledList = resolveEnabledRuntimeProviders(current)

    if (provider === defaultProvider) {
      throw new CliError(
        `Cannot disable the current default runtime "${provider}".`,
        'Switch the default provider first with "rcm runtime use <other>", then disable it.',
      )
    }
    if (enabledList.length <= 1) {
      throw new CliError(
        `Cannot disable "${provider}": at least one runtime provider must remain enabled.`,
        'Enable another runtime provider before disabling this one.',
      )
    }

    const remaining = enabledList.filter((id) => id !== provider)
    if (remaining.length === 0) {
      throw new CliError(
        `Cannot disable "${provider}": at least one runtime provider must remain enabled.`,
        'Enable another runtime provider before disabling this one.',
      )
    }

    const desired: Record<string, string> = {
      ...current,
      ENABLED_RUNTIME_PROVIDERS: remaining.join(','),
    }
    const removeKeys: string[] = []
    const pathKey = PROVIDER_PATH_ENV_KEY[provider]
    if (pathKey) {
      delete desired[pathKey]
      removeKeys.push(pathKey)
    }

    const merged = mergeEnvText(existingText, desired, removeKeys)
    writeEnvAtomic(layout.envFile, merged.text)

    let restarted = false
    if (doRestart) {
      await restartServiceIfRequested(layout, env.port, output)
      restarted = true
    }

    const result = {
      ok: true,
      action: 'disable',
      provider,
      enabled_providers: remaining,
      changed_keys: merged.changedKeys,
      restarted,
    }
    if (parsed.flags.json) {
      output.jsonOut(result)
      return 0
    }
    output.line(`Disabled runtime "${provider}" (remaining: ${remaining.join(', ')}).`)
    if (!restarted) {
      output.line('Run "sudo rcm restart" to apply the updated runtime configuration.')
    }
    return 0
  }

  if (sub === 'use') {
    const parsed = parseFlags(rest, {
      ...LAYOUT_FLAGS,
      mode: 'string',
      path: 'string',
      preset: 'string',
      json: 'boolean',
      help: 'boolean',
    })
    if (booleanFlag(parsed.flags, 'help')) {
      console.log(RUNTIME_USAGE)
      return 0
    }
    const provider = parseProviderId(parsed.positional[0])
    if (parsed.positional.length > 1) unknownPositionals('runtime use', parsed.positional.slice(1))
    const mode = parseToolMode(stringFlag(parsed.flags, 'mode'), provider)
    const explicitPath = stringFlag(parsed.flags, 'path') ?? ''
    const preset = stringFlag(parsed.flags, 'preset') ?? ''

    if (explicitPath && !path.isAbsolute(explicitPath)) {
      throw new CliError(`--path must be an absolute path, got "${explicitPath}".`)
    }

    const output = createOutput(booleanFlag(parsed.flags, 'json'))
    const layout = layoutFromFlags(parsed.flags)
    const env = loadServerEnv(layout)
    if (!env.envFileExists) {
      throw new CliError(`Configuration file ${layout.envFile} does not exist.`, 'Run "rcm setup" first.')
    }

    const running = countRunningJobs(env.dataDir)
    if (running > 0) {
      throw new CliError(
        `Refusing to switch runtime while ${running} job(s) are still running.`,
        'Wait for running jobs to finish or cancel them before switching.',
      )
    }

    const execBackend = (env.execBackend || 'local') as 'local' | 'podman' | 'sandbox'
    const deploymentProfile = (env.profile || 'isolated') as 'development' | 'preview' | 'isolated'
    const probe = await (await import('../runtime/registry.js')).probeRuntimeProvider(provider, {
      installPath: (provider === 'dsh' && env.values.DSH_INSTALL_PATH) || explicitPath || undefined,
      config: { execBackend, deploymentProfile, maxJobTimeoutMs: 120_000 },
      runtimePreset: preset,
      dshBridgeEnv: dshBridgeEnv(env.values),
    })

    const resolvedInstallPath = provider === 'native' ? '' : (probe.installPath ?? explicitPath)
    const matrix = evaluateRuntimeMatrix({
      runtimeProvider: provider,
      runtimeToolMode: mode,
      runtimeInstallPath: resolvedInstallPath,
      deploymentProfile,
      execBackend,
      allowUnsandboxedExec: isFullAccess(env),
    })

    if (!matrix.allowed) {
      throw new CliError(matrix.reason ?? `Unsupported runtime configuration for "${provider}".`)
    }
    if (!probe.available) {
      throw new CliError(probe.reason ?? `Runtime provider "${provider}" is not available on this host.`)
    }

    const existingText = fs.readFileSync(layout.envFile, 'utf8')
    const current = readEnvFile(layout.envFile)
    const desired: Record<string, string> = {
      ...current,
      RUNTIME_PROVIDER: provider,
      RUNTIME_TOOL_MODE: mode,
    }
    const removeKeys: string[] = []
    if (resolvedInstallPath) desired.RUNTIME_INSTALL_PATH = resolvedInstallPath
    else {
      delete desired.RUNTIME_INSTALL_PATH
      removeKeys.push('RUNTIME_INSTALL_PATH')
    }
    if (preset) desired.RUNTIME_PRESET = preset
    else {
      delete desired.RUNTIME_PRESET
      removeKeys.push('RUNTIME_PRESET')
    }

    const merged = mergeEnvText(existingText, desired, removeKeys)
    writeEnvAtomic(layout.envFile, merged.text)

    const result = {
      ok: true,
      provider,
      mode,
      install_path: resolvedInstallPath || null,
      preset: preset || null,
      effective_isolation: matrix.effectiveIsolation,
      changed_keys: merged.changedKeys,
      note: 'Restart the service and reconnect MCP clients to refresh the tool catalog; existing workspaces are preserved.',
    }
    if (parsed.flags.json) {
      output.jsonOut(result)
      return 0
    }
    output.line(`Switched runtime to ${provider} (mode=${mode}, isolation=${matrix.effectiveIsolation}).`)
    if (resolvedInstallPath) output.line(`path: ${resolvedInstallPath}`)
    output.line('Restart the service and reconnect MCP clients to refresh the tool catalog. Existing workspaces are preserved.')
    return 0
  }

  throw new CliError(`Unknown runtime subcommand "${sub}".`, 'Run "rcm runtime --help" for usage.')
}
