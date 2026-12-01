import fs from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { booleanFlag, parseFlags, stringFlag, unknownPositionals } from './args.js'
import { LAYOUT_FLAGS, layoutFromFlags } from './flags.js'
import { isSystemPath, mergeEnvText, readEnvFile, SERVICE_USER, type Layout } from './layout.js'
import { fetchHealth, loadServerEnv, waitForHealth } from './serverenv.js'
import {
  CliError,
  createOutput,
  firstLine,
  isRoot,
  octal,
  readFileSyncOrNull,
  run,
  statOrNull,
  which,
} from './util.js'
import {
  assertModelBrokerSocketPath,
  MODEL_BROKER_MODELS,
  ModelBrokerClient,
  type ModelBrokerModel,
} from '../net/model-broker.js'

export const DEFAULT_MODEL_BROKER_SOCKET = '/run/remote-coding-mcp-models.sock'
export const MODEL_BROKER_UNIT = 'remote-coding-mcp-models'
export const MODEL_DEEPSEEK_KEY_FILE = 'model-deepseek-api-key'
export const MODEL_CPA_KEY_FILE = 'model-cpa-api-key'

const MODEL_USAGE = [
  'Usage: rcm model <setup|status|test> [options]',
  '',
  'Subcommands:',
  '  setup [options]             provision model broker keys, install systemd socket/service and set MODEL_BROKER_SOCKET',
  '  status [--json]             check socket, systemd units, key file permissions and /healthz model_broker_models',
  '  test [model] [options]      send a lightweight probe request to the running model broker socket',
  '',
  'Options for "setup":',
  '  --deepseek-key-file FILE    single-line DeepSeek API key file (written to <etc>/model-deepseek-api-key, mode 0600)',
  '  --openai-key-file FILE      single-line OpenAI/CPA API key file (written to <etc>/model-cpa-api-key, mode 0600)',
  `  --socket PATH               Unix socket path (default ${DEFAULT_MODEL_BROKER_SOCKET})`,
  '  --no-restart                do not restart the MCP service after updating isolated.env',
  '',
  'Options for "test":',
  '  --socket PATH               override MODEL_BROKER_SOCKET path',
  '',
  'Common options:',
  '  --json                      machine-readable output',
].join('\n')

export function modelKeyPaths(layout: Pick<Layout, 'etc'>): { deepseek: string; cpa: string } {
  return {
    deepseek: path.join(layout.etc, MODEL_DEEPSEEK_KEY_FILE),
    cpa: path.join(layout.etc, MODEL_CPA_KEY_FILE),
  }
}

export function renderModelSocketUnit(socketPath: string, serviceGroup = SERVICE_USER): string {
  return [
    '[Unit]',
    'Description=Remote Coding MCP model broker socket',
    '',
    '[Socket]',
    `ListenStream=${socketPath}`,
    'SocketUser=root',
    `SocketGroup=${serviceGroup}`,
    'SocketMode=0660',
    'RemoveOnStop=yes',
    '',
    '[Install]',
    'WantedBy=sockets.target',
    '',
  ].join('\n')
}

export function renderModelServiceUnit(layout: Pick<Layout, 'etc' | 'currentLink' | 'root'>): string {
  const keys = modelKeyPaths(layout)
  const useCurrent = fs.existsSync(path.join(layout.currentLink, 'dist', 'src', 'net', 'model-broker-main.js'))
  const baseDir = useCurrent ? layout.currentLink : layout.root
  const nodeBin = fs.existsSync(path.join(baseDir, 'bin', 'node')) ? path.join(baseDir, 'bin', 'node') : process.execPath
  const entry = path.join(baseDir, 'dist', 'src', 'net', 'model-broker-main.js')
  return [
    '[Unit]',
    'Description=Remote Coding MCP model broker (separate credential identity)',
    `Requires=${MODEL_BROKER_UNIT}.socket`,
    `After=${MODEL_BROKER_UNIT}.socket network-online.target`,
    '',
    '[Service]',
    'Type=simple',
    'DynamicUser=yes',
    `LoadCredential=deepseek-api-key:${keys.deepseek}`,
    `LoadCredential=cpa-api-key:${keys.cpa}`,
    `ExecStart=${nodeBin} ${entry}`,
    'NoNewPrivileges=yes',
    'PrivateTmp=yes',
    'PrivateDevices=yes',
    'ProtectSystem=strict',
    'ProtectHome=yes',
    'ProtectProc=invisible',
    'ProtectKernelModules=yes',
    'ProtectKernelTunables=yes',
    'ProtectControlGroups=yes',
    'RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6',
    'RestrictSUIDSGID=yes',
    'LockPersonality=yes',
    'CapabilityBoundingSet=',
    'UMask=0077',
    'MemoryMax=192M',
    'TasksMax=24',
    'TimeoutStopSec=10s',
    'LimitCORE=0',
    '',
  ].join('\n')
}

export function validateApiKeyValue(raw: string, label: string): string {
  const value = raw.trim()
  if (!value) throw new CliError(`${label} is empty.`)
  if (/\s/.test(value)) {
    throw new CliError(`${label} contains whitespace; provide a single-line API key file.`)
  }
  if (!/^[\x21-\x7e]{16,1024}$/.test(value)) {
    throw new CliError(
      `${label} must be 16 to 1024 printable ASCII characters without whitespace.`,
      'Verify the key file contains only the raw API key on a single line.',
    )
  }
  return value
}

export interface KeyFileInspection {
  path: string
  exists: boolean
  mode: string | null
  modeOk: boolean
  uid: number | null
}

export function inspectKeyFile(target: string): KeyFileInspection {
  const stat = statOrNull(target)
  if (!stat || !stat.isFile()) {
    return { path: target, exists: false, mode: null, modeOk: false, uid: null }
  }
  const perm = stat.mode & 0o7777
  return {
    path: target,
    exists: true,
    mode: octal(stat.mode),
    modeOk: perm === 0o600,
    uid: stat.uid,
  }
}

export interface UnitStateInfo {
  unit: string
  available: boolean
  loadState: string
  activeState: string
  subState: string
  unitFileState: string
  error: string | null
}

export async function inspectSystemdUnit(unitFullName: string): Promise<UnitStateInfo> {
  const systemctl = which('systemctl')
  if (!systemctl) {
    return {
      unit: unitFullName,
      available: false,
      loadState: 'unavailable',
      activeState: 'unknown',
      subState: 'unknown',
      unitFileState: 'unknown',
      error: 'systemctl is not available',
    }
  }
  const properties = ['LoadState', 'ActiveState', 'SubState', 'UnitFileState']
  const args = ['show', unitFullName, '--no-pager', ...properties.flatMap((p) => ['-p', p])]
  const res = await run(systemctl, args, { timeoutMs: 10_000 })
  if (res.code !== 0) {
    return {
      unit: unitFullName,
      available: false,
      loadState: 'error',
      activeState: 'unknown',
      subState: 'unknown',
      unitFileState: 'unknown',
      error: firstLine(res.stderr) || `systemctl exited ${res.code}`,
    }
  }
  const fields: Record<string, string> = {}
  for (const line of res.stdout.split('\n')) {
    const eq = line.indexOf('=')
    if (eq > 0) fields[line.slice(0, eq)] = line.slice(eq + 1)
  }
  return {
    unit: unitFullName,
    available: true,
    loadState: fields.LoadState ?? 'unknown',
    activeState: fields.ActiveState ?? 'unknown',
    subState: fields.SubState ?? 'unknown',
    unitFileState: fields.UnitFileState ?? 'unknown',
    error: null,
  }
}

export interface ModelStatusReport {
  configured: boolean
  socket_path: string | null
  socket: {
    exists: boolean
    is_socket: boolean
    mode: string | null
    accessible: boolean
  }
  units: {
    socket: UnitStateInfo
    service: UnitStateInfo
  }
  keys: {
    deepseek: KeyFileInspection
    cpa: KeyFileInspection
  }
  healthz_models: string[] | null
  ok: boolean
}

export async function collectModelStatus(layout: Layout): Promise<ModelStatusReport> {
  const env = loadServerEnv(layout)
  const socketPath = env.values.MODEL_BROKER_SOCKET?.trim() || null
  const keys = modelKeyPaths(layout)
  const deepseekKey = inspectKeyFile(keys.deepseek)
  const cpaKey = inspectKeyFile(keys.cpa)

  const checkSocketTarget = socketPath ?? DEFAULT_MODEL_BROKER_SOCKET
  const sockStat = statOrNull(checkSocketTarget)
  let accessible = false
  if (sockStat && sockStat.isSocket()) {
    try {
      fs.accessSync(checkSocketTarget, fs.constants.R_OK | fs.constants.W_OK)
      accessible = true
    } catch {
      accessible = false
    }
  }

  const [socketUnit, serviceUnit, health] = await Promise.all([
    inspectSystemdUnit(`${MODEL_BROKER_UNIT}.socket`),
    inspectSystemdUnit(`${MODEL_BROKER_UNIT}.service`),
    fetchHealth(env.port, 2000),
  ])

  const rawModels = health.health?.raw?.model_broker_models
  const healthzModels =
    Array.isArray(rawModels) && rawModels.every((item) => typeof item === 'string')
      ? (rawModels as string[])
      : null

  const configured = socketPath !== null
  const ok = !configured || Boolean(sockStat?.isSocket() && deepseekKey.exists && deepseekKey.modeOk && cpaKey.exists && cpaKey.modeOk)

  return {
    configured,
    socket_path: socketPath,
    socket: {
      exists: sockStat !== null,
      is_socket: Boolean(sockStat?.isSocket()),
      mode: sockStat ? octal(sockStat.mode) : null,
      accessible,
    },
    units: {
      socket: socketUnit,
      service: serviceUnit,
    },
    keys: {
      deepseek: deepseekKey,
      cpa: cpaKey,
    },
    healthz_models: healthzModels,
    ok,
  }
}

function writeSecretFile(target: string, content: string): void {
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
  const tmp = `${target}.tmp.${process.pid}`
  fs.writeFileSync(tmp, `${content}\n`, { mode: 0o600 })
  fs.chmodSync(tmp, 0o600)
  fs.renameSync(tmp, target)
}

function parseModelAlias(raw: string | undefined): ModelBrokerModel {
  const value = raw ?? MODEL_BROKER_MODELS[0]
  if ((MODEL_BROKER_MODELS as readonly string[]).includes(value)) {
    return value as ModelBrokerModel
  }
  throw new CliError(
    `Unknown model alias "${value}".`,
    `Supported models: ${MODEL_BROKER_MODELS.join(', ')}`,
  )
}

export async function runModel(argv: readonly string[]): Promise<number> {
  const [sub, ...rest] = argv
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    console.log(MODEL_USAGE)
    return sub ? 0 : 1
  }

  if (sub === 'setup') {
    const parsed = parseFlags(rest, {
      ...LAYOUT_FLAGS,
      'deepseek-key-file': 'string',
      'openai-key-file': 'string',
      'cpa-key-file': 'string',
      socket: 'string',
      'no-restart': 'boolean',
      json: 'boolean',
      help: 'boolean',
    })
    if (booleanFlag(parsed.flags, 'help')) {
      console.log(MODEL_USAGE)
      return 0
    }
    if (parsed.positional.length > 0) unknownPositionals('model setup', parsed.positional)
    const output = createOutput(booleanFlag(parsed.flags, 'json'))
    const layout = layoutFromFlags(parsed.flags)

    if (process.platform !== 'linux') {
      throw new CliError(
        'Model broker systemd setup is only supported on Linux.',
        'Run the model broker on a Linux host with systemd socket activation.',
      )
    }
    if ((isSystemPath(layout.etc) || isSystemPath(layout.unitDir)) && !isRoot()) {
      throw new CliError(
        'Setting up the model broker requires root privileges.',
        'Re-run with sudo, for example: sudo rcm model setup --deepseek-key-file ... --openai-key-file ...',
      )
    }
    const systemctl = which('systemctl')
    if (!systemctl) {
      throw new CliError(
        'systemd (systemctl) is required to install and enable the model broker.',
        'Install on a systemd-managed Linux host.',
      )
    }

    const socketPath = stringFlag(parsed.flags, 'socket') ?? DEFAULT_MODEL_BROKER_SOCKET
    try {
      assertModelBrokerSocketPath(socketPath)
    } catch (error) {
      throw new CliError(error instanceof Error ? error.message : String(error))
    }

    const keys = modelKeyPaths(layout)
    const deepseekSrc = stringFlag(parsed.flags, 'deepseek-key-file')
    const openaiSrc = stringFlag(parsed.flags, 'openai-key-file') ?? stringFlag(parsed.flags, 'cpa-key-file')

    if (deepseekSrc) {
      const raw = readFileSyncOrNull(path.resolve(deepseekSrc))
      if (raw === null) throw new CliError(`Cannot read --deepseek-key-file ${deepseekSrc}.`)
      const validated = validateApiKeyValue(raw, '--deepseek-key-file')
      writeSecretFile(keys.deepseek, validated)
    } else if (!fs.existsSync(keys.deepseek)) {
      throw new CliError(
        `DeepSeek API key file ${keys.deepseek} does not exist.`,
        'Pass --deepseek-key-file <FILE> with a single-line DeepSeek API key.',
      )
    }

    if (openaiSrc) {
      const raw = readFileSyncOrNull(path.resolve(openaiSrc))
      if (raw === null) throw new CliError(`Cannot read --openai-key-file ${openaiSrc}.`)
      const validated = validateApiKeyValue(raw, '--openai-key-file')
      writeSecretFile(keys.cpa, validated)
    } else if (!fs.existsSync(keys.cpa)) {
      throw new CliError(
        `OpenAI/CPA API key file ${keys.cpa} does not exist.`,
        'Pass --openai-key-file <FILE> with a single-line CPA API key.',
      )
    }

    fs.mkdirSync(layout.unitDir, { recursive: true, mode: 0o755 })
    const socketUnitPath = path.join(layout.unitDir, `${MODEL_BROKER_UNIT}.socket`)
    const serviceUnitPath = path.join(layout.unitDir, `${MODEL_BROKER_UNIT}.service`)
    fs.writeFileSync(socketUnitPath, renderModelSocketUnit(socketPath), { mode: 0o644 })
    fs.writeFileSync(serviceUnitPath, renderModelServiceUnit(layout), { mode: 0o644 })

    const reload = await run(systemctl, ['daemon-reload'], { timeoutMs: 30_000 })
    if (reload.code !== 0) {
      throw new CliError(`systemctl daemon-reload failed: ${firstLine(reload.stderr) || `exit ${reload.code}`}`)
    }
    const enableSocket = await run(systemctl, ['enable', '--now', `${MODEL_BROKER_UNIT}.socket`], { timeoutMs: 30_000 })
    if (enableSocket.code !== 0) {
      throw new CliError(
        `Failed to enable ${MODEL_BROKER_UNIT}.socket: ${firstLine(enableSocket.stderr) || `exit ${enableSocket.code}`}`,
      )
    }

    const env = loadServerEnv(layout)
    if (!env.envFileExists) {
      throw new CliError(`Configuration file ${layout.envFile} does not exist.`, 'Run "sudo rcm setup" first.')
    }
    const existingText = fs.readFileSync(layout.envFile, 'utf8')
    const current = readEnvFile(layout.envFile)
    const merged = mergeEnvText(existingText, { ...current, MODEL_BROKER_SOCKET: socketPath })
    const tmpEnv = `${layout.envFile}.tmp.${process.pid}`
    fs.writeFileSync(tmpEnv, merged.text, { mode: 0o600 })
    fs.renameSync(tmpEnv, layout.envFile)

    let restartedMain = false
    if (!booleanFlag(parsed.flags, 'no-restart')) {
      const svcState = await inspectSystemdUnit(`${MODEL_BROKER_UNIT}.service`)
      if (svcState.activeState === 'active') {
        await run(systemctl, ['restart', `${MODEL_BROKER_UNIT}.service`], { timeoutMs: 30_000 })
      }
      const restartMain = await run(systemctl, ['restart', `${layout.unitName}.service`], { timeoutMs: 60_000 })
      if (restartMain.code !== 0) {
        throw new CliError(
          `Updated MODEL_BROKER_SOCKET but restarting ${layout.unitName}.service failed: ${firstLine(restartMain.stderr) || `exit ${restartMain.code}`}`,
          'Inspect "rcm logs --lines 50" and restart manually with "sudo rcm restart".',
        )
      }
      await waitForHealth(env.port, { timeoutMs: 30_000 })
      restartedMain = true
    }

    const result = {
      ok: true,
      socket_path: socketPath,
      socket_unit: socketUnitPath,
      service_unit: serviceUnitPath,
      deepseek_key: keys.deepseek,
      cpa_key: keys.cpa,
      restarted: restartedMain,
    }
    if (parsed.flags.json) {
      output.jsonOut(result)
      return 0
    }
    output.line(`Model broker configured on ${socketPath}.`)
    output.line(`units: ${socketUnitPath}, ${serviceUnitPath}`)
    output.line(`keys:  ${keys.deepseek} (0600), ${keys.cpa} (0600)`)
    if (!restartedMain) {
      output.line('Run "sudo rcm restart" to activate MODEL_BROKER_SOCKET on the MCP service.')
    } else {
      output.line(`Restarted ${layout.unitName}.service. Verify with "rcm model status" and "rcm model test".`)
    }
    return 0
  }

  if (sub === 'status') {
    const parsed = parseFlags(rest, { ...LAYOUT_FLAGS, json: 'boolean', help: 'boolean' })
    if (booleanFlag(parsed.flags, 'help')) {
      console.log(MODEL_USAGE)
      return 0
    }
    if (parsed.positional.length > 0) unknownPositionals('model status', parsed.positional)
    const output = createOutput(booleanFlag(parsed.flags, 'json'))
    const layout = layoutFromFlags(parsed.flags)
    const report = await collectModelStatus(layout)

    if (parsed.flags.json) {
      output.jsonOut(report)
      return report.ok ? 0 : 1
    }
    output.line(`configured: ${report.configured ? 'yes' : 'no'}`)
    output.line(`socket:     ${report.socket_path ?? '(not configured)'}`)
    if (report.socket.exists) {
      output.line(
        `socket fs:  ${report.socket.is_socket ? 'unix socket' : 'not a socket'}, mode ${report.socket.mode ?? 'unknown'}, ${report.socket.accessible ? 'accessible' : 'not accessible'}`,
      )
    } else if (report.configured) {
      output.line('socket fs:  missing')
    }
    output.line(
      `systemd:    socket=${report.units.socket.activeState}/${report.units.socket.subState} (${report.units.socket.unitFileState}), service=${report.units.service.activeState}/${report.units.service.subState}`,
    )
    const fmtKey = (k: KeyFileInspection) =>
      k.exists ? `present (mode ${k.mode}${k.modeOk ? '' : ', expected 0600'})` : 'missing'
    output.line(`keys:       deepseek=${fmtKey(report.keys.deepseek)}; cpa=${fmtKey(report.keys.cpa)}`)
    output.line(
      `healthz:    ${report.healthz_models ? `model_broker_models=[${report.healthz_models.join(', ')}]` : 'no model_broker_models reported'}`,
    )
    return report.ok ? 0 : 1
  }

  if (sub === 'test') {
    const parsed = parseFlags(rest, {
      ...LAYOUT_FLAGS,
      socket: 'string',
      json: 'boolean',
      help: 'boolean',
    })
    if (booleanFlag(parsed.flags, 'help')) {
      console.log(MODEL_USAGE)
      return 0
    }
    const model = parseModelAlias(parsed.positional[0])
    if (parsed.positional.length > 1) unknownPositionals('model test', parsed.positional.slice(1))
    const output = createOutput(booleanFlag(parsed.flags, 'json'))
    const layout = layoutFromFlags(parsed.flags)
    const env = loadServerEnv(layout)
    const socketPath = stringFlag(parsed.flags, 'socket') ?? env.values.MODEL_BROKER_SOCKET?.trim()
    if (!socketPath) {
      throw new CliError(
        'MODEL_BROKER_SOCKET is not configured.',
        'Run "sudo rcm model setup" or pass --socket /run/remote-coding-mcp-models.sock.',
      )
    }
    try {
      assertModelBrokerSocketPath(socketPath)
    } catch (error) {
      throw new CliError(error instanceof Error ? error.message : String(error))
    }
    const sockStat = statOrNull(socketPath)
    if (!sockStat || !sockStat.isSocket()) {
      throw new CliError(
        `Model broker socket not found at ${socketPath}.`,
        'Check "rcm model status" and "systemctl status remote-coding-mcp-models.socket".',
      )
    }

    const client = new ModelBrokerClient(socketPath, 30_000)
    const started = performance.now()
    try {
      const text = await client.generate({
        model,
        prompt: 'Reply with OK.',
        max_output_tokens: 16,
      })
      const elapsedMs = Math.round(performance.now() - started)
      const preview = text.trim().slice(0, 80)
      if (parsed.flags.json) {
        output.jsonOut({ ok: true, model, socket_path: socketPath, elapsed_ms: elapsedMs, preview })
        return 0
      }
      output.line(`model test OK: ${model} via ${socketPath} (${elapsedMs} ms)`)
      output.line(`response: ${preview}`)
      return 0
    } catch (error) {
      const elapsedMs = Math.round(performance.now() - started)
      const reason = error instanceof Error ? error.message : String(error)
      const extraHint =
        model === 'gpt-6.2-sol'
          ? 'Verify remote-coding-mcp-models.service logs ("journalctl -u remote-coding-mcp-models.service -n 50"), key files, and local CLIProxyAPI at 127.0.0.1:8317.'
          : 'Verify remote-coding-mcp-models.service logs ("journalctl -u remote-coding-mcp-models.service -n 50"), socket permissions, and /etc/remote-coding-mcp/model-deepseek-api-key.'
      if (parsed.flags.json) {
        output.jsonOut({ ok: false, model, socket_path: socketPath, elapsed_ms: elapsedMs, error: reason, hint: extraHint })
        return 1
      }
      throw new CliError(`Model broker probe for "${model}" failed after ${elapsedMs} ms: ${reason}`, extraHint)
    } finally {
      client.close()
    }
  }

  throw new CliError(`Unknown model subcommand "${sub}".`, 'Run "rcm model --help" for usage.')
}
