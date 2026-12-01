import fs from 'node:fs'
import { booleanFlag, numberFlag, parseFlags, unknownPositionals } from './args.js'
import { LAYOUT_FLAGS, layoutFromFlags } from './flags.js'
import { installedVersion } from './layout.js'
import {
  LAUNCHD_LABEL,
  getLaunchdStatus,
  launchdPlistPath,
  launchdRestart,
  launchdStart,
  launchdStop,
  readLaunchdLogs,
} from './launchd.js'
import {
  CliError,
  createOutput,
  formatBytes,
  isRoot,
  run,
  statOrNull,
  which,
} from './util.js'
import {
  fetchHealth,
  isFullAccess,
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
    'Read-only summary: version, systemd state, listen address, profile and storage usage.',
  ].join('\n')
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
  const show = isDarwin ? null : await systemctlShow(layout.unitName)
  const health = await fetchHealth(env.port)
  const storage = [storageUsage('data', env.dataDir), storageUsage('workspaces', env.workspaceDir)]
  const unitInstalled = isDarwin ? Boolean(ldStatus?.installed) : Boolean(show?.ok && show.fields.LoadState !== 'not-found')
  const active = isDarwin
    ? (ldStatus?.running ? 'active' : (ldStatus?.state ?? 'unknown'))
    : (show?.ok ? show.fields.ActiveState ?? 'unknown' : 'unknown')
  const sub = isDarwin
    ? (ldStatus?.state ?? 'unknown')
    : (show?.ok ? show.fields.SubState ?? 'unknown' : 'unknown')
  const enabled = isDarwin
    ? (ldStatus?.loaded ? 'loaded' : 'unloaded')
    : (show?.ok ? show.fields.UnitFileState ?? 'unknown' : 'unknown')
  const running = isDarwin ? Boolean(ldStatus?.running) : Boolean(show?.ok && isServiceRunning(show.fields))
  const unitName = isDarwin ? LAUNCHD_LABEL : layout.unitName
  const unitPid = isDarwin ? (ldStatus?.pid !== null && ldStatus?.pid !== undefined ? String(ldStatus.pid) : null) : (show?.fields.MainPID ?? null)
  const healthReportsFullAccess = health.status === 200 && health.health?.execBackend === 'local'
  const fullAccess = health.status === 200 && health.health ? healthReportsFullAccess : isFullAccess(env)
  const isolation = fullAccess ? 'none (full access)' : 'bubblewrap sandbox'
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
  }
  if (parsed.flags.json) {
    output.jsonOut(summary)
    return 0
  }
  output.line(`remote-coding-mcp ${summary.version ?? 'unknown'}`)
  if (!unitInstalled) {
    output.line(
      isDarwin
        ? `launchd:  ${LAUNCHD_LABEL} is not installed (run "rcm setup")`
        : `unit:     ${layout.unitName}.service is not installed (run "sudo rcm setup")`,
    )
  } else {
    output.line(
      isDarwin
        ? `launchd:  ${LAUNCHD_LABEL}  ${enabled}, ${active}${summary.unit.pid ? `, pid ${summary.unit.pid}` : ''}`
        : `unit:     ${layout.unitName}.service  ${enabled}, ${active}${sub !== 'unknown' ? ` (${sub})` : ''}${summary.unit.pid ? `, pid ${summary.unit.pid}` : ''}`,
    )
  }
  output.line(`listen:   ${env.host}:${env.port}${env.publicBaseUrl ? `  (${env.publicBaseUrl})` : ''}`)
  output.line(
    `profile:  ${summary.profile ?? 'unknown'}  exec=${summary.exec_backend ?? 'unknown'}  auth=${summary.auth_mode ?? 'unknown'}`,
  )
  output.line(`isolation: ${isolation}${fullAccess ? '  (WARNING: no bubblewrap sandbox)' : ''}`)
  if (health.status === 200 && health.health) {
    output.line(`health:   ok, version ${health.health.version ?? 'unknown'}`)
    if (installed && health.health.version && installed !== health.health.version) {
      output.line(`warning:  healthz reports ${health.health.version} but the installed release is ${installed}`)
    }
  } else {
    output.line(`health:   not responding (${health.error ?? `HTTP ${health.status ?? 'none'}`})`)
  }
  const seenDevices = new Set<string>()
  for (const entry of storage) {
    if (entry.device && seenDevices.has(entry.device)) {
      output.line(`storage:  ${entry.label} ${entry.path}  (same filesystem as above)`)
      continue
    }
    if (entry.device) seenDevices.add(entry.device)
    if (!entry.exists) {
      output.line(`storage:  ${entry.label} ${entry.path} is missing`)
    } else if (entry.totalBytes === null || entry.freeBytes === null) {
      output.line(`storage:  ${entry.label} ${entry.path} (capacity unavailable)`)
    } else {
      const used = Math.max(0, entry.totalBytes - entry.freeBytes)
      output.line(
        `storage:  ${entry.label} ${entry.path}  ${formatBytes(used)} used, ${formatBytes(entry.freeBytes)} free of ${formatBytes(entry.totalBytes)}`,
      )
    }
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
