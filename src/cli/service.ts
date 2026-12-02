import fs from 'node:fs'
import path from 'node:path'
import { booleanFlag, numberFlag, parseFlags, unknownPositionals } from './args.js'
import { listRegisteredClients } from './client.js'
import { findExistingGeminiClient } from './connect.js'
import { LAYOUT_FLAGS, layoutFromFlags } from './flags.js'
import { installedVersion, type Layout } from './layout.js'
import {
  LAUNCHD_LABEL,
  getLaunchdStatus,
  launchdPlistPath,
  launchdRestart,
  launchdStart,
  launchdStop,
  readLaunchdLogs,
} from './launchd.js'
import { resolveEnabledRuntimeProviders } from './runtime.js'
import {
  CliError,
  createOutput,
  isRoot,
  readFileSyncOrNull,
  run,
  statOrNull,
  which,
} from './util.js'
import {
  fetchHealth,
  isFullAccess,
  isLoopbackHostname,
  isServiceRunning,
  journalTail,
  loadServerEnv,
  systemctlShow,
  waitForHealth,
} from './serverenv.js'

const SERVICE_ACTIONS = ['start', 'stop', 'restart'] as const
export type ServiceAction = (typeof SERVICE_ACTIONS)[number]

export function isServiceAction(value: string): value is ServiceAction {
  return (SERVICE_ACTIONS as readonly string[]).includes(value)
}

export function serviceActionHelp(action: ServiceAction): string {
  return [
    `Usage: rcm ${action} [--prefix DIR] [--etc DIR] [--var DIR] [--unit-name NAME]`,
    '',
    action === 'stop' ? 'Stops the remote-coding-mcp-isolated systemd unit.' : `Runs systemctl ${action} and waits for /healthz to answer.`,
  ].join('\n')
}

async function requireSystemctl(): Promise<string> {
  const systemctl = which('systemctl')
  if (!systemctl) {
    throw new CliError('systemd is not available on this host.', 'The service manager is required for start/stop/restart/status/logs.')
  }
  return systemctl
}

function requireServiceRoot(layout: ReturnType<typeof layoutFromFlags>, action: string): void {
  if (isRoot()) return
  throw new CliError(
    `"rcm ${action}" manages the system unit ${layout.unitName}.service and requires root.`,
    `Re-run with sudo, for example: sudo rcm ${action}`,
  )
}

export async function runServiceAction(action: ServiceAction, argv: readonly string[]): Promise<number> {
  const parsed = parseFlags(argv, { ...LAYOUT_FLAGS, json: 'boolean', help: 'boolean' })
  if (booleanFlag(parsed.flags, 'help')) {
    console.log(serviceActionHelp(action))
    return 0
  }
  const output = createOutput(booleanFlag(parsed.flags, 'json'))
  if (parsed.positional.length > 0) unknownPositionals(action, parsed.positional)
  const layout = layoutFromFlags(parsed.flags)
  if (process.platform === 'darwin') {
    const plistPath = launchdPlistPath()
    if (action === 'start') await launchdStart(plistPath, LAUNCHD_LABEL)
    else if (action === 'stop') {
      await launchdStop(LAUNCHD_LABEL)
      output.line(`Stopped ${LAUNCHD_LABEL} (launchd).`)
      return 0
    } else {
      await launchdRestart(plistPath, LAUNCHD_LABEL)
    }
    const env = loadServerEnv(layout)
    const wait = await waitForHealth(env.port, { timeoutMs: 30_000 })
    if (!wait.ok) {
      const tail = readLaunchdLogs(env.dataDir, 20)
      output.error(
        `${action === 'start' ? 'Start' : 'Restart'} did not become healthy: ${wait.lastError ?? 'no health response'}`,
      )
      if (tail) output.line(tail)
      return 1
    }
    output.line(
      `${action === 'start' ? 'Started' : 'Restarted'} ${LAUNCHD_LABEL} (launchd): version ${wait.health?.version ?? 'unknown'} on ${env.host}:${env.port}`,
    )
    return 0
  }
  if (process.platform === 'win32' || process.platform === 'android') {
    throw new CliError('Foreground mode does not install a system service.', 'Run rcm serve to start; press Ctrl+C in its terminal to stop. Restart by running it again.')
  }
  requireServiceRoot(layout, action)
  const systemctl = await requireSystemctl()
  const result = await run(systemctl, [action, `${layout.unitName}.service`], { timeoutMs: 60_000 })
  if (result.code !== 0) {
    output.error(`systemctl ${action} ${layout.unitName}.service failed: ${result.stderr.trim() || `exit ${result.code}`}`)
    return result.code
  }
  if (action === 'stop') {
    output.line(`Stopped ${layout.unitName}.service.`)
    return 0
  }
  const env = loadServerEnv(layout)
  const wait = await waitForHealth(env.port, { timeoutMs: 30_000 })
  if (!wait.ok) {
    const tail = await journalTail(layout.unitName, 20)
    output.error(
      `${action === 'start' ? 'Start' : 'Restart'} did not become healthy: ${wait.lastError ?? 'no health response'}`,
    )
    if (tail.text) output.line(tail.text)
    return 1
  }
  output.line(
    `${action === 'start' ? 'Started' : 'Restarted'} ${layout.unitName}.service: version ${wait.health?.version ?? 'unknown'} on ${env.host}:${env.port}`,
  )
  return 0
}

interface StorageUsage {
  label: string
  path: string
  exists: boolean
  totalBytes: number | null
  freeBytes: number | null
  device: string | null
}

function storageUsage(label: string, target: string): StorageUsage {
  const pathStat = statOrNull(target)
  if (!pathStat) return { label, path: target, exists: false, totalBytes: null, freeBytes: null, device: null }
  try {
    const stat = fs.statfsSync(target)
    return {
      label,
      path: target,
      exists: true,
      totalBytes: Number(stat.bsize) * Number(stat.blocks),
      freeBytes: Number(stat.bsize) * Number(stat.bavail),
      device: String(pathStat.dev),
    }
  } catch {
    return { label, path: target, exists: true, totalBytes: null, freeBytes: null, device: String(pathStat.dev) }
  }
}

export function statusHelp(): string {
  return [
    'Usage: rcm status [--json] [--prefix DIR] [--etc DIR] [--var DIR]',
    '',
    'Read-only summary: version, service state, endpoint, GitHub, runtime, isolation, Gemini and workspaces.',
  ].join('\n')
}

async function inspectGeminiRegistration(layout: Layout): Promise<{
  status: 'registered' | 'not_registered' | 'unknown'
  client_id: string | null
  total_clients: number
}> {
  try {
    const clients = await listRegisteredClients(layout)
    const gemini = findExistingGeminiClient(clients)
    if (gemini) {
      return { status: 'registered', client_id: gemini.clientId, total_clients: clients.length }
    }
    return { status: 'not_registered', client_id: null, total_clients: clients.length }
  } catch {
    return { status: 'unknown', client_id: null, total_clients: 0 }
  }
}

function inspectWorkspaceCounts(dataDir: string): { total: number; existing: number } {
  const file = path.join(dataDir, 'state', 'workspaces.json')
  const raw = readFileSyncOrNull(file)
  if (!raw) return { total: 0, existing: 0 }
  try {
    const parsed = JSON.parse(raw) as Record<string, { checkoutDir?: unknown }>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { total: 0, existing: 0 }
    const values = Object.values(parsed).filter((v) => v && typeof v === 'object')
    const existing = values.filter((v) => typeof v.checkoutDir === 'string' && v.checkoutDir !== '' && statOrNull(v.checkoutDir) !== null).length
    return { total: values.length, existing }
  } catch {
    return { total: 0, existing: 0 }
  }
}

export async function runStatus(argv: readonly string[]): Promise<number> {
  const parsed = parseFlags(argv, { ...LAYOUT_FLAGS, json: 'boolean', help: 'boolean' })
  if (booleanFlag(parsed.flags, 'help')) {
    console.log(statusHelp())
    return 0
  }
  const output = createOutput(booleanFlag(parsed.flags, 'json'))
  if (parsed.positional.length > 0) unknownPositionals('status', parsed.positional)
  const layout = layoutFromFlags(parsed.flags)
  const env = loadServerEnv(layout)
  const installed = installedVersion(layout)
  const isDarwin = process.platform === 'darwin'
  const ldStatus = isDarwin ? await getLaunchdStatus(LAUNCHD_LABEL) : null
  const foreground = process.platform === 'win32' || process.platform === 'android'
  const show = isDarwin || foreground ? null : await systemctlShow(layout.unitName)
  const health = await fetchHealth(env.port)
  const storage = [storageUsage('data', env.dataDir), storageUsage('workspaces', env.workspaceDir)]
  const unitInstalled = isDarwin ? Boolean(ldStatus?.installed) : Boolean(show?.ok && show.fields.LoadState !== 'not-found')
  const active = foreground ? (health.health?.ok && health.health.service === 'remote-coding-mcp' ? 'active' : 'unknown') : isDarwin
    ? (ldStatus?.running ? 'active' : (ldStatus?.state ?? 'unknown'))
    : (show?.ok ? show.fields.ActiveState ?? 'unknown' : 'unknown')
  const sub = foreground ? 'foreground' : isDarwin
    ? (ldStatus?.state ?? 'unknown')
    : (show?.ok ? show.fields.SubState ?? 'unknown' : 'unknown')
  const enabled = foreground ? 'not-applicable' : isDarwin
    ? (ldStatus?.loaded ? 'loaded' : 'unloaded')
    : (show?.ok ? show.fields.UnitFileState ?? 'unknown' : 'unknown')
  const running = foreground ? Boolean(health.health?.ok && health.health.service === 'remote-coding-mcp') : isDarwin ? Boolean(ldStatus?.running) : Boolean(show?.ok && isServiceRunning(show.fields))
  const unitName = foreground ? 'foreground' : isDarwin ? LAUNCHD_LABEL : layout.unitName
  const unitPid = isDarwin ? (ldStatus?.pid !== null && ldStatus?.pid !== undefined ? String(ldStatus.pid) : null) : (show?.fields.MainPID ?? null)
  const healthReportsFullAccess = health.status === 200 && health.health?.execBackend === 'local'
  const fullAccess = health.status === 200 && health.health ? healthReportsFullAccess : isFullAccess(env)
  const isolation = fullAccess ? 'none (full access)' : 'bubblewrap sandbox'

  const defaultRuntime = (env.values.RUNTIME_PROVIDER || 'native').trim().toLowerCase()
  const enabledRuntimes = resolveEnabledRuntimeProviders(env.values)
  const githubTokenPresent = statOrNull(layout.githubTokenFile) !== null
  const geminiReg = await inspectGeminiRegistration(layout)
  const workspaces = inspectWorkspaceCounts(env.dataDir)

  let endpointState: 'configured' | 'loopback' | 'not_configured' = 'not_configured'
  if (env.publicBaseUrl) {
    try {
      endpointState = isLoopbackHostname(new URL(env.publicBaseUrl).hostname) ? 'loopback' : 'configured'
    } catch {
      endpointState = 'configured'
    }
  }

  const summary = {
    version: health.health?.version ?? installed,
    installed_version: installed,
    unit: { name: unitName, installed: unitInstalled, enabled, active, sub, pid: unitPid },
    listen: { host: env.host, port: env.port },
    public_url: env.publicBaseUrl || null,
    profile: health.health?.profile ?? (env.profile || null),
    exec_backend: health.health?.execBackend ?? (env.execBackend || null),
    auth_mode: health.health?.authMode ?? (env.authMode || null),
    isolation,
    full_access: fullAccess,
    health: health.status === 200 && health.health ? { ok: health.health.ok, version: health.health.version } : null,
    health_error: health.status === 200 ? null : health.error,
    storage,
    env_file: env.envFile,
    running,
    runtime: { default: defaultRuntime, enabled: enabledRuntimes },
    github: { configured: githubTokenPresent, allowed_repos: env.allowedRepos || null },
    gemini: geminiReg,
    workspaces,
  }
  if (parsed.flags.json) {
    output.jsonOut(summary)
    return 0
  }

  const serviceLine = foreground
    ? (running ? 'Local RCM health responds (foreground mode)' : 'Not confirmed running (run "rcm serve")')
    : !unitInstalled
    ? `Not installed (run "${isDarwin ? 'rcm setup --full-access' : 'sudo rcm setup'}")`
    : running && health.status === 200
      ? `Running (Verified locally on ${env.host}:${env.port}${summary.unit.pid ? `, pid ${summary.unit.pid}` : ''})`
      : running
        ? `Running (local health not responding: ${health.error ?? `HTTP ${health.status ?? 'none'}`})`
        : `Stopped (${active}${sub !== 'unknown' ? `/${sub}` : ''})`

  const endpointLine = endpointState === 'not_configured'
    ? 'Not configured (run "rcm config" -> Network endpoint)'
    : endpointState === 'loopback'
      ? `${env.publicBaseUrl} (Loopback only)`
      : `${env.publicBaseUrl.replace(/\/+$/, '')}/mcp (Configured; run "rcm doctor" to verify TLS/OAuth)`

  const githubLine = githubTokenPresent
    ? `Configured${env.allowedRepos ? ` (repos: ${env.allowedRepos})` : ''}`
    : 'Not configured (run "rcm config" -> GitHub access)'

  const geminiLine = geminiReg.status === 'registered'
    ? `Registered (${geminiReg.client_id}, waiting for Gemini connection)`
    : geminiReg.status === 'not_registered'
      ? geminiReg.total_clients > 0
        ? `Not registered (${geminiReg.total_clients} other OAuth client(s) registered; run "rcm connect")`
        : 'Not registered (run "rcm connect")'
      : 'Unavailable (client registry not readable)'

  const workspacesLine = workspaces.total === 0
    ? '0 tracked'
    : `${workspaces.total} tracked (${workspaces.existing} on disk)`

  output.line(`Version:     ${summary.version ?? 'unknown'}`)
  output.line(`Service:     ${serviceLine}`)
  output.line(`Endpoint:    ${endpointLine}`)
  output.line(`GitHub:      ${githubLine}`)
  output.line(`Runtime:     ${defaultRuntime} (enabled: ${enabledRuntimes.join(', ')})`)
  output.line(`Isolation:   ${isolation}${fullAccess ? ' (WARNING: no bubblewrap sandbox)' : ''}`)
  output.line(`Gemini:      ${geminiLine}`)
  output.line(`Workspaces:  ${workspacesLine}`)

  if (installed && health.health?.version && installed !== health.health.version) {
    output.line(`Warning:     healthz reports ${health.health.version} but installed release is ${installed}`)
  }
  return 0
}

export function logsHelp(): string {
  return [
    'Usage: rcm logs [--lines N] [--prefix DIR] [--etc DIR] [--unit-name NAME]',
    '',
    'Prints the last N journal entries (default 100, max 10000) from the service unit.',
  ].join('\n')
}

export async function runLogs(argv: readonly string[]): Promise<number> {
  const parsed = parseFlags(argv, { ...LAYOUT_FLAGS, lines: 'number', json: 'boolean', help: 'boolean' })
  if (booleanFlag(parsed.flags, 'help')) {
    console.log(logsHelp())
    return 0
  }
  if (parsed.positional.length > 0) unknownPositionals('logs', parsed.positional)
  const output = createOutput(booleanFlag(parsed.flags, 'json'))
  const layout = layoutFromFlags(parsed.flags)
  const lines = numberFlag(parsed.flags, 'lines') ?? 100
  if (!Number.isInteger(lines) || lines < 1 || lines > 10_000) {
    throw new CliError('--lines must be an integer between 1 and 10000.')
  }
  if (process.platform === 'darwin') {
    const env = loadServerEnv(layout)
    const text = readLaunchdLogs(env.dataDir, lines)
    if (text) output.line(text)
    else output.line(`No launchd log entries found under ${env.dataDir}/logs.`)
    return 0
  }
  if (process.platform === 'win32' || process.platform === 'android') {
    output.line('Foreground mode: service output is in the terminal running rcm serve; no system journal.')
    return 0
  }
  const journalctl = which('journalctl')
  if (!journalctl) throw new CliError('journalctl is not available on this host.')
  const result = await run(journalctl, ['-u', `${layout.unitName}.service`, '-n', String(lines), '--no-pager', '-o', 'short-iso'], {
    timeoutMs: 20_000,
  })
  if (result.stdout.trim()) output.line(result.stdout.trimEnd())
  if (result.code !== 0) {
    output.error(result.stderr.trim() || `journalctl exited ${result.code}`)
    return result.code
  }
  if (!result.stdout.trim()) output.line(`No journal entries for ${layout.unitName}.service.`)
  return 0
}
