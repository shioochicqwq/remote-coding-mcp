import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MANAGED_ENV_KEYS } from './layout.js'
import { CliError, currentUid, readFileSyncOrNull, run, which } from './util.js'

export const LAUNCHD_LABEL = 'io.rcm.server'

// A plist is not a secrets store or a general-purpose process environment.
// Only known service settings are copied; credentials are opened from private files by the server.
const SERVICE_ENV_KEYS = new Set<string>([
  ...MANAGED_ENV_KEYS,
  'PATH', 'ALLOW_PUBLIC_MACOS', 'RCM_SHELL', 'MODEL_BROKER_SOCKET', 'ALLOW_IMAGE_CONTENT',
  'RUNTIME_PROVIDER', 'RUNTIME_TOOL_MODE', 'RUNTIME_INSTALL_PATH', 'RUNTIME_PRESET',
  'ENABLED_RUNTIME_PROVIDERS', 'PI_INSTALL_PATH', 'CODEX_INSTALL_PATH', 'DSH_INSTALL_PATH',
  'DSH_CLI_PATH', 'DSH_PARETO_PATH', 'DSH_NODE_PATH',
  'OAUTH_ACCESS_TTL_SEC', 'OAUTH_REFRESH_TTL_SEC', 'SYNC_WAIT_MS', 'MAX_OUTPUT_BYTES',
  'DEFAULT_READ_LINES', 'MAX_JOB_TIMEOUT_MS', 'MAX_CONCURRENT_JOBS',
])

export function renderLaunchdEnvironment(values: Record<string, string>, credentialsDir: string, nodeSearchPath?: string): Record<string, string> {
  return {
    PATH: [...new Set([...(nodeSearchPath || '').split(':').filter(Boolean), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'])].join(':'),
    ...Object.fromEntries(Object.entries(values).filter(([key]) => SERVICE_ENV_KEYS.has(key))),
    CREDENTIALS_DIRECTORY: credentialsDir,
    ALLOW_CONTAINER_BIND: '0',
  }
}

export interface LaunchdPlistOptions {
  label?: string
  nodePath: string
  entryScript: string
  workingDirectory: string
  env: Record<string, string>
  stdoutLog: string
  stderrLog: string
  runAtLoad?: boolean
  keepAlive?: boolean
}

export interface LaunchdStatus {
  label: string
  plistPath: string
  installed: boolean
  loaded: boolean
  running: boolean
  pid: number | null
  state: string
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

export function launchdPlistPath(homeDir: string = os.homedir(), label: string = LAUNCHD_LABEL): string {
  return path.join(homeDir, 'Library', 'LaunchAgents', `${label}.plist`)
}

export function launchdLogPaths(dataDir: string): { stdoutLog: string; stderrLog: string } {
  return {
    stdoutLog: path.join(dataDir, 'logs', 'launchd-stdout.log'),
    stderrLog: path.join(dataDir, 'logs', 'launchd-stderr.log'),
  }
}

export function launchdDomainTarget(uid: number = currentUid()): string {
  return `gui/${uid}`
}

export function launchdServiceTarget(label: string = LAUNCHD_LABEL, uid: number = currentUid()): string {
  return `${launchdDomainTarget(uid)}/${label}`
}

/** Pure plist XML generator for macOS LaunchAgent (`~/Library/LaunchAgents/io.rcm.server.plist`). */
export function renderLaunchdPlist(options: LaunchdPlistOptions): string {
  const label = options.label ?? LAUNCHD_LABEL
  const runAtLoad = options.runAtLoad ?? true
  const keepAlive = options.keepAlive ?? true
  const envEntries = Object.entries(options.env)
    .filter(([, value]) => value !== undefined && value !== '')
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `    <key>${escapeXml(key)}</key>\n    <string>${escapeXml(value)}</string>`)
    .join('\n')

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${escapeXml(label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${escapeXml(options.nodePath)}</string>`,
    `    <string>${escapeXml(options.entryScript)}</string>`,
    '    <string>--isolated</string>',
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  <string>${escapeXml(options.workingDirectory)}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    ...(envEntries ? [envEntries] : []),
    '  </dict>',
    '  <key>RunAtLoad</key>',
    runAtLoad ? '  <true/>' : '  <false/>',
    '  <key>KeepAlive</key>',
    keepAlive ? '  <true/>' : '  <false/>',
    '  <key>ThrottleInterval</key>',
    '  <integer>10</integer>',
    '  <key>StandardOutPath</key>',
    `  <string>${escapeXml(options.stdoutLog)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${escapeXml(options.stderrLog)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n')
}

function requireLaunchctl(): string {
  const launchctl = which('launchctl')
  if (!launchctl) {
    throw new CliError('launchctl is not available on this host.', 'macOS LaunchAgent management requires launchctl.')
  }
  return launchctl
}

export async function getLaunchdStatus(label: string = LAUNCHD_LABEL, homeDir: string = os.homedir()): Promise<LaunchdStatus> {
  const plistPath = launchdPlistPath(homeDir, label)
  const installed = fs.existsSync(plistPath)
  const launchctl = which('launchctl')
  if (!launchctl) {
    return { label, plistPath, installed, loaded: false, running: false, pid: null, state: 'unknown' }
  }
  const target = launchdServiceTarget(label)
  const res = await run(launchctl, ['print', target], { timeoutMs: 15_000 })
  if (res.code !== 0) {
    return { label, plistPath, installed, loaded: false, running: false, pid: null, state: installed ? 'stopped' : 'not-found' }
  }
  const stateMatch = /\bstate\s*=\s*([^\n]+)/i.exec(res.stdout)
  const pidMatch = /\bpid\s*=\s*(\d+)/i.exec(res.stdout)
  const state = stateMatch ? stateMatch[1].trim() : 'loaded'
  const pid = pidMatch ? Number(pidMatch[1]) : null
  const running = state.toLowerCase() === 'running' || (pid !== null && pid > 0)
  return { label, plistPath, installed, loaded: true, running, pid, state }
}

export async function launchdBootstrap(plistPath: string, label: string = LAUNCHD_LABEL): Promise<void> {
  const launchctl = requireLaunchctl()
  const domain = launchdDomainTarget()
  const target = launchdServiceTarget(label)
  await run(launchctl, ['bootout', target], { timeoutMs: 15_000 })
  const boot = await run(launchctl, ['bootstrap', domain, plistPath], { timeoutMs: 30_000 })
  if (boot.code !== 0) {
    throw new CliError(`launchctl bootstrap failed: ${boot.stderr.trim() || `exit ${boot.code}`}`)
  }
  const kick = await run(launchctl, ['kickstart', '-k', target], { timeoutMs: 30_000 })
  if (kick.code !== 0) {
    throw new CliError(`launchctl kickstart failed: ${kick.stderr.trim() || `exit ${kick.code}`}`)
  }
}

export async function launchdStart(plistPath: string, label: string = LAUNCHD_LABEL): Promise<void> {
  if (!fs.existsSync(plistPath)) {
    throw new CliError(`LaunchAgent plist not found at ${plistPath}.`, 'Run "rcm setup" first to install the LaunchAgent.')
  }
  const status = await getLaunchdStatus(label)
  if (status.loaded) {
    const launchctl = requireLaunchctl()
    const kick = await run(launchctl, ['kickstart', '-k', launchdServiceTarget(label)], { timeoutMs: 30_000 })
    if (kick.code !== 0) {
      throw new CliError(`launchctl kickstart failed: ${kick.stderr.trim() || `exit ${kick.code}`}`)
    }
    return
  }
  await launchdBootstrap(plistPath, label)
}

export async function launchdStop(label: string = LAUNCHD_LABEL): Promise<void> {
  const launchctl = requireLaunchctl()
  const res = await run(launchctl, ['bootout', launchdServiceTarget(label)], { timeoutMs: 30_000 })
  if (res.code !== 0 && !/could not find service|no such process/i.test(res.stderr)) {
    throw new CliError(`launchctl bootout failed: ${res.stderr.trim() || `exit ${res.code}`}`)
  }
}

export async function launchdRestart(plistPath: string, label: string = LAUNCHD_LABEL): Promise<void> {
  await launchdStart(plistPath, label)
}

export function readLaunchdLogs(dataDir: string, lines: number): string {
  const { stdoutLog, stderrLog } = launchdLogPaths(dataDir)
  const sections: string[] = []
  for (const [tag, file] of [['stdout', stdoutLog], ['stderr', stderrLog]] as const) {
    const text = readFileSyncOrNull(file)
    if (!text) continue
    const tail = text.split('\n').slice(-lines).join('\n').trimEnd()
    if (tail) sections.push(`--- ${tag} (${file}) ---\n${tail}`)
  }
  return sections.join('\n\n')
}
