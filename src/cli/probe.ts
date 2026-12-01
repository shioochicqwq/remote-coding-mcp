import fs from 'node:fs'
import { formatInstallHint } from './deps.js'
import {
  CliError,
  errorMessage,
  firstLine,
  isRoot,
  parseVersion,
  run,
  versionAtLeast,
  which,
} from './util.js'

export interface ToolInfo {
  path: string | null
  version: string | null
  versionNumbers: number[] | null
}

export interface Toolchain {
  node: ToolInfo
  git: ToolInfo
  rg: ToolInfo
  bwrap: ToolInfo
  systemctl: string | null
  journalctl: string | null
  gh: string | null
  ss: string | null
  tar: string | null
  sha256sum: string | null
}

async function toolInfo(command: string, args: readonly string[] = ['--version']): Promise<ToolInfo> {
  const resolved = which(command)
  if (!resolved) return { path: null, version: null, versionNumbers: null }
  const result = await run(resolved, args, { timeoutMs: 5000 })
  const text = `${result.stdout}\n${result.stderr}`.trim()
  const version = firstLine(text) || null
  return { path: resolved, version, versionNumbers: parseVersion(text) }
}

export async function detectToolchain(): Promise<Toolchain> {
  const [node, git, rg, bwrap] = await Promise.all([
    toolInfo(process.execPath),
    toolInfo('git'),
    toolInfo('rg'),
    toolInfo('bwrap'),
  ])
  return {
    node,
    git,
    rg,
    bwrap,
    systemctl: which('systemctl'),
    journalctl: which('journalctl'),
    gh: which('gh'),
    ss: which('ss'),
    tar: which('tar'),
    sha256sum: which('sha256sum'),
  }
}

export const REQUIRED_NODE: readonly number[] = [20, 19, 0]
export const REQUIRED_GIT: readonly number[] = [2, 40, 0]
export const REQUIRED_BWRAP: readonly number[] = [0, 12, 0]

export function nodeVersionOk(versionNumbers: readonly number[] | null): boolean {
  return versionNumbers !== null && versionAtLeast(versionNumbers, REQUIRED_NODE)
}

export interface UserNamespaceInfo {
  /** Kernel sysctl observations; probeSandbox() is the authoritative live check. */
  details: string[]
  blockedBySysctl: boolean
}

function readSysctl(target: string): string | null {
  try {
    return fs.readFileSync(target, 'utf8').trim()
  } catch {
    return null
  }
}

export function inspectUserNamespaces(): UserNamespaceInfo {
  const details: string[] = []
  const maxUserNamespaces = readSysctl('/proc/sys/user/max_user_namespaces')
  const unprivilegedClone = readSysctl('/proc/sys/kernel/unprivileged_userns_clone')
  const apparmorRestrict = readSysctl('/proc/sys/kernel/apparmor_restrict_unprivileged_userns')
  if (maxUserNamespaces !== null) details.push(`max_user_namespaces=${maxUserNamespaces}`)
  if (unprivilegedClone !== null) details.push(`unprivileged_userns_clone=${unprivilegedClone}`)
  if (apparmorRestrict !== null) details.push(`apparmor_restrict_unprivileged_userns=${apparmorRestrict}`)
  const blocked =
    maxUserNamespaces === '0' ||
    unprivilegedClone === '0' ||
    (apparmorRestrict !== null && apparmorRestrict !== '0')
  return { details, blockedBySysctl: blocked }
}

export interface SandboxProbe {
  ok: boolean
  detail: string
  hint?: string
  stderr: string
  command: readonly string[]
}

export function findExecutable(candidates: readonly string[]): string | null {
  for (const candidate of candidates) {
    const resolved = candidate.startsWith('/') ? (fs.existsSync(candidate) ? candidate : null) : which(candidate)
    if (resolved) return resolved
  }
  return null
}

/**
 * Live probe that mirrors the shipped sandbox launcher flags.
 * Fail closed: the probe never retries without user namespaces or with network access.
 */
export async function probeSandbox(options: { runAsUser?: string } = {}): Promise<SandboxProbe> {
  const bwrap = which('bwrap')
  if (!bwrap) {
    return {
      ok: false,
      detail: 'bubblewrap is not installed',
      hint: `Install bubblewrap >= 0.12. ${formatInstallHint('bwrap')}`,
      stderr: '',
      command: [],
    }
  }
  const trueBinary = findExecutable(['/usr/bin/true', '/bin/true', 'true'])
  const prlimit = findExecutable(['/usr/bin/prlimit', '/bin/prlimit'])
  if (!trueBinary || !prlimit) {
    return {
      ok: false,
      detail: 'the sandbox runtime utilities (/usr/bin/true, /usr/bin/prlimit) are missing',
      hint: 'Install coreutils and util-linux; the isolated sandbox binds /usr/bin read-only.',
      stderr: '',
      command: [],
    }
  }
  const args = [
    '--unshare-user',
    '--disable-userns',
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-net',
    '--unshare-uts',
    '--unshare-cgroup',
    '--cap-drop',
    'ALL',
    '--die-with-parent',
    '--new-session',
    '--clearenv',
    '--hostname',
    'rcm-probe',
    '--setenv',
    'PATH',
    '/usr/bin:/bin',
    '--setenv',
    'HOME',
    '/tmp/home',
    '--setenv',
    'TMPDIR',
    '/tmp',
    '--setenv',
    'LANG',
    'C.UTF-8',
    '--setenv',
    'TZ',
    'UTC',
    '--ro-bind',
    '/usr/bin',
    '/usr/bin',
    '--ro-bind',
    '/usr/lib',
    '/usr/lib',
    '--ro-bind-try',
    '/usr/lib64',
    '/usr/lib64',
    '--ro-bind-try',
    '/usr/libexec',
    '/usr/libexec',
    '--ro-bind-try',
    '/usr/share/git-core',
    '/usr/share/git-core',
    '--ro-bind-try',
    '/usr/share/zoneinfo',
    '/usr/share/zoneinfo',
    '--symlink',
    'usr/bin',
    '/bin',
    '--symlink',
    'usr/lib',
    '/lib',
    '--symlink',
    'usr/lib64',
    '/lib64',
    '--proc',
    '/proc',
    '--remount-ro',
    '/proc',
    '--dev',
    '/dev',
    '--size',
    String(16 * 1024 * 1024),
    '--tmpfs',
    '/dev/shm',
    '--remount-ro',
    '/dev',
    '--size',
    String(64 * 1024 * 1024),
    '--tmpfs',
    '/tmp',
    '--dir',
    '/tmp/home',
    '--dir',
    '/runtime/bin',
    '--chdir',
    '/',
    '--remount-ro',
    '/',
    '--',
    prlimit,
    '--core=0:0',
    '--nofile=256:256',
    '--',
    trueBinary,
  ]
  let command: readonly string[] = [bwrap, ...args]
  const runuser = options.runAsUser ? findExecutable(['runuser', '/usr/sbin/runuser', '/sbin/runuser']) : null
  if (options.runAsUser && runuser && isRoot()) {
    command = [runuser, '-u', options.runAsUser, '--', bwrap, ...args]
  }
  const result = await run(command[0], command.slice(1), { timeoutMs: 15_000 })
  if (result.code === 0) {
    return {
      ok: true,
      detail: `bubblewrap ${which('bwrap') ?? ''} launched a networkless user namespace and executed /usr/bin/true`,
      stderr: result.stderr,
      command,
    }
  }
  const stderr = `${result.stderr}\n${result.stdout}`.trim()
  if (result.timedOut) {
    return { ok: false, detail: 'the sandbox probe timed out', hint: 'Check kernel namespace support and host load.', stderr, command }
  }
  if (/unknown option|unrecognized option/i.test(stderr)) {
    return {
      ok: false,
      detail: 'this bubblewrap build rejected the launcher flags',
      hint: 'Upgrade bubblewrap to >= 0.12 so --disable-userns is supported.',
      stderr,
      command,
    }
  }
  if (/creating new namespace failed|operation not permitted|unshare failed|permission denied/i.test(stderr)) {
    return {
      ok: false,
      detail: 'unprivileged user namespaces are unavailable or blocked',
      hint: 'Enable unprivileged user namespaces (sysctl kernel.unprivileged_userns_clone=1 and kernel.apparmor_restrict_unprivileged_userns=0 where present) and re-run the probe.',
      stderr,
      command,
    }
  }
  if (/no such file or directory/i.test(stderr)) {
    return {
      ok: false,
      detail: 'a runtime binary or dynamic loader is missing inside the sandbox',
      hint: 'Install libc/libstdc++ and ensure /usr/bin/prlimit exists; the sandbox binds /usr read-only.',
      stderr,
      command,
    }
  }
  return {
    ok: false,
    detail: `the sandbox probe exited ${result.code}`,
    hint: firstLine(stderr) || 'Run "bwrap --version" and the probe manually to inspect the failure.',
    stderr,
    command,
  }
}

export interface PasswdEntry {
  name: string
  uid: number
  gid: number
}

function parsePasswdLine(line: string): PasswdEntry | null {
  const fields = line.split(':')
  if (fields.length < 4) return null
  const uid = Number(fields[2])
  const gid = Number(fields[3])
  if (!Number.isInteger(uid) || !Number.isInteger(gid)) return null
  return { name: fields[0], uid, gid }
}

export function lookupUser(name: string): PasswdEntry | null {
  let raw: string
  try {
    raw = fs.readFileSync('/etc/passwd', 'utf8')
  } catch {
    return null
  }
  for (const line of raw.split('\n')) {
    const entry = parsePasswdLine(line)
    if (entry && entry.name === name) return entry
  }
  return null
}

export function lookupGroup(name: string): { name: string; gid: number } | null {
  let raw: string
  try {
    raw = fs.readFileSync('/etc/group', 'utf8')
  } catch {
    return null
  }
  for (const line of raw.split('\n')) {
    const fields = line.split(':')
    if (fields.length < 3 || fields[0] !== name) continue
    const gid = Number(fields[2])
    if (Number.isInteger(gid)) return { name, gid }
  }
  return null
}

export async function resolveServiceUser(name: string): Promise<PasswdEntry & { exists: boolean }> {
  const existing = lookupUser(name)
  if (existing) return { ...existing, exists: true }
  return { name, uid: -1, gid: -1, exists: false }
}

/** Create the unprivileged service user/group exactly once; safe to re-run. */
export async function ensureServiceUser(name: string): Promise<PasswdEntry & { created: boolean }> {
  const existing = lookupUser(name)
  if (existing) return { ...existing, created: false }
  if (!isRoot()) throw new CliError(`Creating the service user "${name}" requires root.`, 'Re-run with sudo.')
  const useradd = findExecutable(['useradd', '/usr/sbin/useradd', '/sbin/useradd'])
  if (!useradd) throw new CliError('useradd is not available; create the service user manually.')
  const group = lookupGroup(name)
  const args = ['--system', '--no-create-home', '--home-dir', '/nonexistent', '--shell', '/usr/sbin/nologin']
  if (group) args.push('--gid', String(group.gid))
  else args.push('--user-group')
  args.push(name)
  const result = await run(useradd, args, { timeoutMs: 20_000 })
  if (result.code !== 0) {
    throw new CliError(`Could not create service user ${name}: ${firstLine(result.stderr) || `exit ${result.code}`}`)
  }
  const created = lookupUser(name)
  if (!created) throw new CliError(`useradd reported success but ${name} is still missing from /etc/passwd.`)
  return { ...created, created: true }
}

export function probeFailureDetail(error: unknown): string {
  return firstLine(errorMessage(error))
}
