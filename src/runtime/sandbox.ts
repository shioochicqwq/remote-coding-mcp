import { closeSync, constants, existsSync, lstatSync, openSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const BWRAP = '/usr/bin/bwrap'
export const SANDBOX_WORKSPACE = '/workspace'
export const SANDBOX_NODE = '/runtime/node'
export const SANDBOX_MODULES = '/runtime/modules'
/** Read-only mount point of the per-job dependency proxy socket. */
export const SANDBOX_EGRESS_SOCKET = '/runtime/egress.sock'
export const SANDBOX_NET_DIR = '/runtime/net'
/** In-sandbox launcher that starts the loopback bridge and then runs the requested command. */
export const SANDBOX_NET_LAUNCHER = `${SANDBOX_NET_DIR}/net-launcher.mjs`
/** In-sandbox bridge that forwards loopback TCP to the mounted proxy socket. */
export const SANDBOX_NET_BRIDGE = `${SANDBOX_NET_DIR}/net-bridge.mjs`
/** Loopback port the bridge listens on inside the sandbox. */
export const SANDBOX_BRIDGE_PORT = 8899

export interface SandboxOptions {
  /** Exact checkout directory selected by the broker under a trusted, non-worker-writable parent. */
  workspaceDir: string
  workspaceMode?: 'ro' | 'rw'
  /** Pin the validated checkout inode into the worker rather than bind by name. */
  workspaceFd?: number
  /** In-sandbox working directory: `/workspace` (default) or a normalized path below it. */
  workingDir?: string
  /** Trusted absolute executable path inside the sandbox, not a command line. */
  command: string
  args?: readonly string[]
  /** These optional sources must be broker-configured, trusted deployment artifacts. */
  nodeExecutable?: string
  modulesDir?: string
  npmDir?: string
  dshArtifactsDir?: string
  packageArchivesDir?: string
  /**
   * Trusted per-job dependency proxy socket. When set, it is bind-mounted read-only and the
   * command runs behind a loopback bridge with a registry-only proxy environment. The network
   * namespace stays unshared. The caller must create and tear down the socket.
   */
  egressSocket?: string
  /** DSH delegation: read-only runtime + policy, a single session's private writable home. */
  dsh?: { runtimeDir: string; sessionDir: string; policyFile: string }
}

export interface SandboxLaunch {
  file: string
  args: string[]
  env: NodeJS.ProcessEnv
}

function absolutePath(value: string, label: string): string {
  if (!value.startsWith('/') || value === '/' || path.posix.normalize(value) !== value ||
      value.endsWith('/') || /[\x00-\x1f\x7f]/u.test(value)) {
    throw new Error(`${label} must be a normalized absolute path.`)
  }
  return value
}

function hostSource(value: string, label: string, kind: 'file' | 'regular' | 'dir'): string {
  const original = absolutePath(value, label)
  const resolved = absolutePath(realpathSync(original), label)
  const stat = statSync(resolved)
  if (kind === 'dir' ? !stat.isDirectory() : !stat.isFile()) {
    throw new Error(`${label} must be a ${kind === 'dir' ? 'directory' : 'regular file'}.`)
  }
  if (kind === 'file' && (stat.mode & 0o111) === 0) throw new Error(`${label} is not executable.`)
  return resolved
}

function within(root: string, target: string): boolean {
  return target === root || target.startsWith(`${root}/`)
}

/** Walk the expected checkout from its operator-provisioned root without following either mutable component. */
export function pinWorkspaceCheckout(root: string, checkout: string): number {
  const workspaceId = path.basename(path.dirname(checkout))
  if (!/^ws_[a-f0-9]{24}$/.test(workspaceId) || checkout !== path.join(root, workspaceId, 'checkout')) {
    throw new Error('Cannot pin a checkout outside the workspace root.')
  }
  const dir = constants.O_RDONLY
  const flags = dir | constants.O_NOFOLLOW | constants.O_DIRECTORY
  const rootFd = openSync(root, flags)
  try {
    const parentFd = openSync(`/proc/self/fd/${rootFd}/${workspaceId}`, flags)
    try { return openSync(`/proc/self/fd/${parentFd}/checkout`, flags) }
    finally { closeSync(parentFd) }
  } finally { closeSync(rootFd) }
}

export function sandboxWorkingDir(value: string): string {
  if (value === SANDBOX_WORKSPACE) return value
  if (!value.startsWith(`${SANDBOX_WORKSPACE}/`)) {
    throw new Error('Sandbox working directory must be inside /workspace.')
  }
  if (value.endsWith('/') || path.posix.normalize(value) !== value || /[\x00-\x1f\x7f]/u.test(value)) {
    throw new Error('Sandbox working directory must be a normalized path inside /workspace.')
  }
  return value
}

/** Proxy environment for package managers. Only the loopback bridge is reachable. */
export function dependencyProxyEnv(port: number = SANDBOX_BRIDGE_PORT): Record<string, string> {
  const url = `http://127.0.0.1:${port}`
  const noProxy = '127.0.0.1,localhost'
  return {
    HTTP_PROXY: url,
    HTTPS_PROXY: url,
    ALL_PROXY: url,
    NO_PROXY: noProxy,
    http_proxy: url,
    https_proxy: url,
    all_proxy: url,
    no_proxy: noProxy,
    npm_config_proxy: url,
    npm_config_https_proxy: url,
    npm_config_noproxy: noProxy,
  }
}

/** Compiled bridge artifacts that live next to this module's parent directory. */
function egressModuleArtifact(fileName: string): string {
  const candidate = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'net', fileName)
  if (!existsSync(candidate)) {
    throw new Error('The dependency bridge runtime is missing from this deployment.')
  }
  return hostSource(candidate, 'Dependency bridge module', 'regular')
}

/**
 * The proxy socket must be a private UNIX socket outside the workspace. A regular file, symlink
 * target or world-accessible socket fails closed before bubblewrap is started.
 */
function egressSocketSource(value: string, workspace: string): string {
  const original = absolutePath(value, 'Egress socket')
  if (lstatSync(original).isSymbolicLink()) throw new Error('Egress socket must not be a symbolic link.')
  const resolved = absolutePath(realpathSync(original), 'Egress socket')
  const stat = statSync(resolved)
  if (!stat.isSocket()) throw new Error('Egress socket must be a UNIX socket.')
  if ((stat.mode & 0o077) !== 0) throw new Error('Egress socket must be private to the service user.')
  if (within(workspace, resolved) || within(resolved, workspace)) {
    throw new Error('Egress socket must not overlap the workspace.')
  }
  return resolved
}

/**
 * Fail closed: no namespace `*-try` fallback, no inherited environment, and no host working dir.
 * Requires Linux bubblewrap with sized tmpfs and user-namespace lockdown support. The caller must
 * run this under a dedicated credentialless host UID, place it in a bounded job cgroup, and set
 * explicit stdio. Do not pass through broker socket, credential, or directory descriptors.
 *
 * With `egressSocket` the network namespace is still unshared: the socket is mounted read-only at
 * `/runtime/egress.sock`, and `/runtime/net/net-launcher.mjs` starts a loopback-only bridge before
 * running the command. The command sees only HTTP(S)_PROXY/ALL_PROXY/NO_PROXY and npm equivalents
 * pointing at 127.0.0.1; there is no route to the host network.
 */
export function buildSandboxLaunch(options: SandboxOptions): SandboxLaunch {
  if (process.platform !== 'linux') throw new Error('The isolated sandbox requires Linux.')
  const workspace = hostSource(options.workspaceDir, 'Workspace', 'dir')
  // The broker owns every ancestor of this mountpoint so the check and the subsequent bind cannot
  // race a worker replacing the directory entry. Do not treat this validation as a path jail.
  if (workspace !== options.workspaceDir || lstatSync(options.workspaceDir).isSymbolicLink()) {
    throw new Error('Workspace must be a canonical directory, not a symbolic link.')
  }
  const workspaceMode = options.workspaceMode ?? 'rw'
  if (options.workspaceFd !== undefined && options.workspaceFd !== 3) throw new Error('Invalid pinned workspace descriptor.')
  if (workspaceMode !== 'ro' && workspaceMode !== 'rw') throw new Error('Invalid workspace mount mode.')
  const workingDir = options.workingDir === undefined ? SANDBOX_WORKSPACE : sandboxWorkingDir(options.workingDir)
  const command = absolutePath(options.command, 'Sandbox command')
  if (command !== SANDBOX_NODE && !/^\/(?:usr\/)?bin\/[A-Za-z0-9_.+-]+$/u.test(command)) {
    throw new Error('Sandbox command must be a system executable or the trusted Node mount.')
  }
  if (options.args?.some((arg) => typeof arg !== 'string' || arg.includes('\0'))) {
    throw new Error('Sandbox arguments must be strings without NUL bytes.')
  }

  const runtimeMount = (source: string | undefined, label: string, kind: 'file' | 'dir' | 'regular') => {
    if (source === undefined) return undefined
    const resolved = hostSource(source, label, kind)
    if (within(workspace, resolved) || within(resolved, workspace)) {
      throw new Error(`${label} must not overlap the workspace.`)
    }
    return resolved
  }
  const node = runtimeMount(options.nodeExecutable, 'Node executable', 'file')
  const modules = runtimeMount(options.modulesDir, 'Worker modules', 'dir')
  const npm = runtimeMount(options.npmDir, 'npm directory', 'dir')
  const dshArtifacts = runtimeMount(options.dshArtifactsDir, 'DSH artifact directory', 'dir')
  const archives = runtimeMount(options.packageArchivesDir, 'Package archive directory', 'dir')
  if (npm && !node) throw new Error('The npm mount requires the trusted Node executable.')
  if (command === SANDBOX_NODE && !node) throw new Error('The Node executable mount is not configured.')

  const egress = options.egressSocket === undefined ? undefined : {
    socket: egressSocketSource(options.egressSocket, workspace),
    launcher: egressModuleArtifact('net-launcher.js'),
    bridge: egressModuleArtifact('net-bridge.js'),
  }
  const dsh = options.dsh && {
    runtime: runtimeMount(options.dsh.runtimeDir, 'DSH runtime', 'dir')!,
    session: runtimeMount(options.dsh.sessionDir, 'DSH session home', 'dir')!,
    policy: runtimeMount(options.dsh.policyFile, 'DSH policy', 'regular')!,
  }
  if (dsh && (!node || !egress || command !== SANDBOX_NODE || options.dsh!.sessionDir !== dsh.session ||
      within(dsh.runtime, dsh.session) || within(dsh.session, dsh.runtime) || within(dsh.session, dsh.policy))) {
    throw new Error('Invalid DSH sandbox mounts.')
  }
  if (egress && !node) throw new Error('The dependency egress socket requires the trusted Node executable.')

  const systemMounts: readonly string[] = ['/usr/bin', '/usr/lib', '/usr/lib64', '/usr/libexec', '/usr/share/git-core', '/usr/share/zoneinfo']
  if (systemMounts.some((mount) => within(workspace, mount) || within(mount, workspace))) {
    throw new Error('Workspace must not overlap the sandbox system runtime.')
  }
  const argv = [
    '--unshare-user', '--disable-userns', '--unshare-pid', '--unshare-ipc',
    '--unshare-net', '--unshare-uts', '--unshare-cgroup',
    '--cap-drop', 'ALL', '--die-with-parent', '--new-session', '--clearenv',
    '--hostname', 'rcm-worker',
    '--setenv', 'PATH', '/runtime/bin:/usr/bin:/bin',
    '--setenv', 'HOME', '/tmp/home', '--setenv', 'TMPDIR', '/tmp',
    '--setenv', 'USER', 'rcm-worker', '--setenv', 'LOGNAME', 'rcm-worker',
    '--setenv', 'LANG', 'C.UTF-8', '--setenv', 'TZ', 'UTC',
    '--setenv', 'TERM', 'dumb', '--setenv', 'NO_COLOR', '1', '--setenv', 'CI', 'true',
    '--setenv', 'GIT_TERMINAL_PROMPT', '0', '--setenv', 'GIT_CONFIG_NOSYSTEM', '1',
    '--ro-bind', '/usr/bin', '/usr/bin', '--ro-bind', '/usr/lib', '/usr/lib',
    '--ro-bind-try', '/usr/lib64', '/usr/lib64', '--ro-bind-try', '/usr/libexec', '/usr/libexec',
    '--ro-bind-try', '/usr/share/git-core', '/usr/share/git-core',
    '--ro-bind-try', '/usr/share/zoneinfo', '/usr/share/zoneinfo',
    '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    '--proc', '/proc', '--remount-ro', '/proc',
    '--dev', '/dev', '--size', String(16 * 1024 * 1024), '--tmpfs', '/dev/shm', '--remount-ro', '/dev',
    '--size', String(64 * 1024 * 1024), '--tmpfs', '/tmp', '--dir', '/tmp/home',
    '--dir', '/runtime/bin',
    ...(options.workspaceFd !== undefined
      ? [workspaceMode === 'ro' ? '--ro-bind-fd' : '--bind-fd', String(options.workspaceFd), SANDBOX_WORKSPACE]
      : [workspaceMode === 'ro' ? '--ro-bind' : '--bind', workspace, SANDBOX_WORKSPACE]),
  ]
  if (node) argv.push('--ro-bind', node, SANDBOX_NODE, '--symlink', SANDBOX_NODE, '/runtime/bin/node')
  if (dsh) argv.push(
    '--ro-bind', dsh.runtime, '/runtime/dsh', '--bind', dsh.session, '/tmp/dsh-home/sessions',
    '--ro-bind', dsh.policy, '/runtime/dsh-policy.yml',
    '--setenv', 'DSH_HOME', '/tmp/dsh-home', '--setenv', 'DSH_TELEMETRY_DISABLED', '1',
    '--setenv', 'DEEPSEEK_API_KEY', 'rcm-local-model-relay',
    '--setenv', 'DEEPSEEK_BASE_URL', `http://127.0.0.1:${SANDBOX_BRIDGE_PORT}`,
  )
  if (dshArtifacts) argv.push('--ro-bind', dshArtifacts, '/runtime/dsh-artifacts',
    '--setenv', 'RCM_DSH_ARTIFACTS', '/runtime/dsh-artifacts')
  if (archives) argv.push('--ro-bind', archives, '/runtime/package-archives',
    '--setenv', 'RCM_PACKAGE_ARCHIVES', '/runtime/package-archives')
  if (modules) argv.push('--ro-bind', modules, SANDBOX_MODULES)
  if (npm) argv.push(
    '--ro-bind', npm, '/runtime/npm',
    '--symlink', '/runtime/npm/bin/npm-cli.js', '/runtime/bin/npm',
    '--symlink', '/runtime/npm/bin/npx-cli.js', '/runtime/bin/npx',
  )
  if (egress) {
    argv.push(
      '--dir', SANDBOX_NET_DIR,
      '--ro-bind', egress.socket, SANDBOX_EGRESS_SOCKET,
      '--ro-bind', egress.launcher, SANDBOX_NET_LAUNCHER,
      '--ro-bind', egress.bridge, SANDBOX_NET_BRIDGE,
    )
    for (const [name, value] of Object.entries(dependencyProxyEnv())) argv.push('--setenv', name, value)
  }
  const invocation = egress
    ? [SANDBOX_NODE, SANDBOX_NET_LAUNCHER, SANDBOX_NET_BRIDGE, SANDBOX_EGRESS_SOCKET, command, ...(options.args ?? [])]
    : [command, ...(options.args ?? [])]
  argv.push(
    '--chdir', workingDir, '--remount-ro', '/', '--',
    '/usr/bin/prlimit', '--core=0:0', '--nofile=256:256', ...(dsh ? ['--fsize=16777216:16777216'] : []), '--', ...invocation,
  )
  return { file: BWRAP, args: argv, env: {} }
}
