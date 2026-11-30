import fs from 'node:fs'
import path from 'node:path'
import { booleanFlag, parseFlags, stringFlag, unknownPositionals } from './args.js'
import { LAYOUT_FLAGS, layoutFromFlags } from './flags.js'
import { mergeEnvText, readEnvFile } from './layout.js'
import { dshBridgeEnv, isFullAccess, loadServerEnv } from './serverenv.js'
import { CliError, createOutput, readFileSyncOrNull } from './util.js'
import {
  evaluateRuntimeMatrix,
  type RuntimeProviderId,
  type RuntimeToolMode,
} from '../runtime/provider.js'
import { detectInstalledRuntimes, probeRuntimeProvider } from '../runtime/registry.js'

const RUNTIME_USAGE = [
  'Usage: rcm runtime <detect|status|use> [options]',
  '',
  'Subcommands:',
  '  detect [--json]                          enumerate installed harnesses (read-only, no model credentials read)',
  '  status [--json]                          show configured provider, tool mode, isolation and probe result',
  '  use <native|pi|dsh|codex> [options]      probe and switch configured runtime provider',
  '',
  'Options for "use":',
  '  --mode <compatible|native>               MCP tool mode (default: compatible for native, native for harnesses)',
  '  --path <ABS_PATH>                        administrator-selected absolute path to harness SDK/binary',
  '  --preset <NAME>                          optional preset name (e.g. pareto for dsh)',
  '  --json                                   machine-readable output',
].join('\n')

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
  if (raw === 'native' || raw === 'pi' || raw === 'dsh' || raw === 'codex') return raw
  throw new CliError(`Unknown runtime provider "${raw ?? ''}".`, 'Use one of: native, pi, dsh, codex.')
}

function parseToolMode(raw: string | undefined, provider: RuntimeProviderId): RuntimeToolMode {
  if (!raw) return provider === 'native' ? 'compatible' : 'native'
  if (raw === 'compatible' || raw === 'native') return raw
  throw new CliError(`Invalid --mode "${raw}".`, 'Use "compatible" or "native".')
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
    const probes = await detectInstalledRuntimes({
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
    const provider = (env.values.RUNTIME_PROVIDER || 'native') as RuntimeProviderId
    const mode = (env.values.RUNTIME_TOOL_MODE || (provider === 'native' ? 'compatible' : 'native')) as RuntimeToolMode
    const installPath = (provider === 'dsh' && env.values.DSH_INSTALL_PATH) || env.values.RUNTIME_INSTALL_PATH || ''
    const preset = env.values.RUNTIME_PRESET || ''
    const execBackend = (env.execBackend || 'local') as 'local' | 'podman' | 'sandbox'
    const deploymentProfile = (env.profile || 'development') as 'development' | 'preview' | 'isolated'
    const matrix = evaluateRuntimeMatrix({
      runtimeProvider: provider,
      runtimeToolMode: mode,
      runtimeInstallPath: installPath,
      deploymentProfile,
      execBackend,
      allowUnsandboxedExec: isFullAccess(env),
    })
    const probe = await probeRuntimeProvider(provider, {
      installPath: installPath || undefined,
      config: { execBackend, deploymentProfile, maxJobTimeoutMs: 120_000 },
      runtimePreset: preset,
      dshBridgeEnv: dshBridgeEnv(env.values),
    })
    const summary = {
      provider,
      mode,
      install_path: installPath || null,
      preset: preset || null,
      deployment_profile: deploymentProfile,
      exec_backend: execBackend,
      effective_isolation: matrix.effectiveIsolation,
      matrix_allowed: matrix.allowed,
      matrix_reason: matrix.reason ?? null,
      probe,
    }
    if (parsed.flags.json) {
      output.jsonOut(summary)
      return matrix.allowed && probe.available ? 0 : 1
    }
    output.line(`provider:  ${provider} (${probe.status}${probe.version ? ` v${probe.version}` : ''})`)
    output.line(`mode:      ${mode}`)
    output.line(`isolation: ${matrix.effectiveIsolation} (profile=${deploymentProfile}, exec_backend=${execBackend})`)
    if (installPath) output.line(`path:      ${installPath}`)
    if (preset) output.line(`preset:    ${preset}`)
    if (!matrix.allowed && matrix.reason) output.line(`error:     ${matrix.reason}`)
    if (probe.reason) output.line(`probe:     ${probe.reason}`)
    return matrix.allowed && probe.available ? 0 : 1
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
    const probe = await probeRuntimeProvider(provider, {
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
    const tmpEnv = `${layout.envFile}.tmp.${process.pid}`
    fs.writeFileSync(tmpEnv, merged.text, { mode: 0o600 })
    fs.renameSync(tmpEnv, layout.envFile)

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
