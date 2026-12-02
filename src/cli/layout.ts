import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CliError, currentGid, currentUid } from './util.js'

export const DEFAULT_PREFIX = '/opt/remote-coding-mcp'
export const DEFAULT_ETC = '/etc/remote-coding-mcp'
export const DEFAULT_VAR = '/var/lib/remote-coding-mcp-isolated'
export const DEFAULT_UNIT = 'remote-coding-mcp-isolated'
export const DEFAULT_UNIT_DIR = '/etc/systemd/system'
export const SERVICE_USER = 'remote-coding-mcp'
export const GITHUB_REPOSITORY = 'shioochicqwq/remote-coding-mcp'

export interface Layout {
  /** Install root of this CLI (contains package.json, dist/, deploy/). */
  root: string
  version: string
  prefix: string
  etc: string
  varRoot: string
  dataDir: string
  workspaceDir: string
  releasesDir: string
  currentLink: string
  unitDir: string
  unitName: string
  unitFile: string
  envFile: string
  ownerPasswordFile: string
  githubTokenFile: string
  clientsDir: string
  clientSecretsDir: string
  stateFile: string
}

export interface LayoutInput {
  prefix?: string
  etc?: string
  varRoot?: string
  data?: string
  unitDir?: string
  unitName?: string
}

const SYSTEM_ROOTS = ['/etc', '/opt', '/var', '/usr', '/srv', '/root', '/boot', '/snap']

export function assertSafePath(target: string, label: string, platform: NodeJS.Platform = process.platform): string {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix
  if (!pathImpl.isAbsolute(target)) throw new CliError(`${label} must be an absolute path, got "${target}".`)
  const normalised = pathImpl.normalize(target)
  const parsedRoot = pathImpl.parse(target).root
  // A root-relative Win32 path (e.g. \foo) depends on the active drive; reject it.
  if (platform === 'win32' && !/^[A-Za-z]:\\$/.test(parsedRoot)) {
    throw new CliError(`${label} must use an explicit local drive, got "${target}".`)
  }
  if (normalised !== target || target === parsedRoot) {
    throw new CliError(`${label} must be a normalised absolute path without a trailing slash, got "${target}".`)
  }
  const withoutRoot = target.slice(parsedRoot.length)
  const segments = withoutRoot.split(pathImpl.sep).filter(Boolean)
  if (segments.length < 2) {
    throw new CliError(`Refusing to use ${label} "${target}": refusing a top-level directory.`)
  }
  return target
}

export function isSystemPath(target: string): boolean {
  return SYSTEM_ROOTS.some((root) => target === root || target.startsWith(`${root}/`))
}

export function locateRoot(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.RCM_CLI_ROOT
  if (override) {
    const resolved = path.resolve(override)
    if (readPackageVersion(resolved) !== null) return resolved
  }
  const here = path.dirname(fileURLToPath(import.meta.url))
  return path.resolve(here, '../../..')
}

export function readPackageVersion(dir: string): string | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as { version?: unknown }
    return typeof raw.version === 'string' ? raw.version : null
  } catch {
    return null
  }
}

export function resolveLayout(
  input: LayoutInput = {},
  env: NodeJS.ProcessEnv = process.env,
  { platform = process.platform, homeDir = os.homedir() }: { platform?: NodeJS.Platform; homeDir?: string } = {},
): Layout {
  const root = locateRoot(env)
  const paths = platform === 'win32' ? path.win32 : path.posix
  const userBase = platform === 'win32'
    ? paths.join(env.LOCALAPPDATA || paths.join(homeDir, 'AppData', 'Local'), 'remote-coding-mcp')
    : platform === 'darwin'
    ? path.posix.join(homeDir, 'Library', 'Application Support', 'remote-coding-mcp')
    : platform === 'android' ? path.posix.join(homeDir, '.local', 'share', 'remote-coding-mcp') : undefined
  const prefix = assertSafePath(input.prefix ?? env.RCM_PREFIX ?? (userBase ? paths.join(userBase, 'app') : DEFAULT_PREFIX), '--prefix', platform)
  const etc = assertSafePath(input.etc ?? env.RCM_ETC ?? (userBase ? paths.join(userBase, 'etc') : DEFAULT_ETC), '--etc', platform)
  const varRoot = assertSafePath(input.varRoot ?? env.RCM_VAR ?? (userBase ? paths.join(userBase, 'var') : DEFAULT_VAR), '--var', platform)
  const dataDir = assertSafePath(input.data ?? env.RCM_DATA ?? paths.join(varRoot, 'control'), '--data', platform)
  const workspaceDir = assertSafePath(env.RCM_WORKSPACE_DIR ?? paths.join(varRoot, 'workspaces'), 'workspace directory', platform)
  const unitDir = assertSafePath(input.unitDir ?? env.RCM_UNIT_DIR ?? (platform === 'win32' ? paths.join(userBase!, 'service') : DEFAULT_UNIT_DIR), 'systemd unit directory', platform)
  const unitName = input.unitName ?? env.RCM_UNIT ?? DEFAULT_UNIT
  if (!/^[A-Za-z0-9_.@-]+$/.test(unitName)) throw new CliError(`Invalid unit name "${unitName}".`)
  return {
    root,
    version: readPackageVersion(root) ?? '0.0.0-unknown',
    prefix,
    etc,
    varRoot,
    dataDir,
    workspaceDir,
    releasesDir: paths.join(prefix, 'releases'),
    currentLink: paths.join(prefix, 'isolated-current'),
    unitDir,
    unitName,
    unitFile: paths.join(unitDir, `${unitName}.service`),
    envFile: paths.join(etc, 'isolated.env'),
    ownerPasswordFile: paths.join(etc, 'isolated-owner-password'),
    githubTokenFile: paths.join(etc, 'github-token'),
    clientsDir: paths.join(etc, 'clients'),
    clientSecretsDir: paths.join(etc, 'client-secrets'),
    stateFile: paths.join(dataDir, 'state', 'workspaces.json'),
  }
}

export function needsRoot(layout: Layout, installService: boolean): boolean {
  // The unit directory is only written when the service is installed; --no-service
  // preparation in custom paths must not require root just for /etc/systemd/system.
  return (
    installService ||
    isSystemPath(layout.prefix) ||
    isSystemPath(layout.etc) ||
    isSystemPath(layout.varRoot) ||
    isSystemPath(layout.dataDir) ||
    isSystemPath(layout.workspaceDir)
  )
}

export function currentUserIdentity(): { uid: number; gid: number } {
  return { uid: currentUid(), gid: currentGid() }
}

export function parseEnvText(text: string | null): Record<string, string> {
  const values: Record<string, string> = {}
  if (!text) return values
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const equals = line.indexOf('=')
    if (equals <= 0) continue
    const key = line.slice(0, equals).trim()
    let value = line.slice(equals + 1).trim()
    if (value.length >= 2) {
      const first = value[0]
      const last = value[value.length - 1]
      if ((first === '"' && last === '"') || (first === "'" && last === "'")) value = value.slice(1, -1)
    }
    values[key] = value
  }
  return values
}

export function readEnvFile(target: string): Record<string, string> {
  try {
    return parseEnvText(fs.readFileSync(target, 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
}

export const MANAGED_ENV_KEYS = [
  'DEPLOYMENT_PROFILE',
  'EXEC_BACKEND',
  'ALLOW_UNSANDBOXED_EXEC',
  'AUTH_MODE',
  'HOST',
  'PORT',
  'PUBLIC_BASE_URL',
  'OAUTH_CLIENT_REGISTRY',
  'ALLOWED_REPOS',
  'DATA_DIR',
  'WORKSPACE_DIR',
] as const

/** Update only the keys rcm owns; keep operator additions and never duplicate keys. */
export function mergeEnvText(
  existingText: string | null,
  desired: Record<string, string>,
  removeKeys: readonly string[] = [],
): { text: string; changedKeys: string[] } {
  const existing = parseEnvText(existingText)
  const managed = new Set<string>([...Object.keys(desired), ...removeKeys])
  const changedKeys = [
    ...Object.keys(desired).filter((key) => existing[key] !== desired[key]),
    ...removeKeys.filter((key) => Object.hasOwn(existing, key)),
  ]
  const kept: string[] = []
  const seen = new Set<string>()
  for (const rawLine of (existingText ?? '').split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const equals = line.indexOf('=')
    if (equals <= 0) continue
    const key = line.slice(0, equals).trim()
    if (managed.has(key) || seen.has(key)) continue
    seen.add(key)
    kept.push(line)
  }
  const lines = [
    '# Managed by "rcm setup". Re-running setup updates the keys below and preserves local additions.',
    ...Object.entries(desired).map(([key, value]) => `${key}=${value}`),
    ...(kept.length > 0 ? ['', '# local additions', ...kept] : []),
  ]
  return { text: `${lines.join('\n')}\n`, changedKeys }
}

export function isReleaseLayout(layout: Layout): boolean {
  const resolvedRoot = fs.existsSync(layout.root) ? fs.realpathSync(layout.root) : layout.root
  const releases = fs.existsSync(layout.releasesDir) ? fs.realpathSync(layout.releasesDir) : layout.releasesDir
  if (resolvedRoot.startsWith(`${releases}${path.sep}`)) return true
  const current = fs.existsSync(layout.currentLink) ? fs.realpathSync(layout.currentLink) : null
  return current !== null && current === resolvedRoot
}

export function installedVersion(layout: Layout): string | null {
  const fromCurrent = readPackageVersion(layout.currentLink)
  if (fromCurrent) return fromCurrent
  return readPackageVersion(layout.root)
}

export function isMountPoint(target: string): boolean {
  const resolved = fs.existsSync(target) ? fs.realpathSync(target) : target
  try {
    const mounts = fs.readFileSync('/proc/self/mounts', 'utf8')
    return mounts.split('\n').some((line) => {
      const fields = line.split(' ')
      if (fields.length < 2) return false
      const mountPoint = fields[1].replace(/\\040/g, ' ')
      return mountPoint === resolved
    })
  } catch {
    return false
  }
}
