import fs from 'node:fs'

export type DistroFamily = 'debian' | 'fedora' | 'arch' | 'alpine' | 'macos' | 'windows' | 'termux' | 'unknown'

export type DependencyKey =
  | 'git'
  | 'rg'
  | 'ripgrep'
  | 'bwrap'
  | 'bubblewrap'
  | 'node'
  | 'curl'
  | 'tar'
  | 'caddy'
  | 'cloudflared'
  | 'gh'

type CanonicalDep = 'git' | 'rg' | 'bwrap' | 'node' | 'curl' | 'tar' | 'caddy' | 'cloudflared' | 'gh'

export type PackageManagerId = 'apt' | 'dnf' | 'pacman' | 'apk' | 'brew' | 'winget' | 'pkg' | 'unknown'

export interface DistroDetectOptions {
  /** Override /etc/os-release content (for deterministic unit testing). */
  osReleaseText?: string | null
  /** Override process.platform (for deterministic unit testing). */
  platform?: NodeJS.Platform
}

export interface DistroInfo {
  family: DistroFamily
  id: string
  label: string
}

const DEP_ALIAS: Record<DependencyKey, CanonicalDep> = {
  git: 'git',
  rg: 'rg',
  ripgrep: 'rg',
  bwrap: 'bwrap',
  bubblewrap: 'bwrap',
  node: 'node',
  curl: 'curl',
  tar: 'tar',
  caddy: 'caddy',
  cloudflared: 'cloudflared',
  gh: 'gh',
}

export function parseOsRelease(text: string): Record<string, string> {
  const result: Record<string, string> = {}
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    let value = line.slice(eq + 1).trim()
    if (value.length >= 2) {
      const first = value[0]
      const last = value[value.length - 1]
      if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
        value = value.slice(1, -1)
      }
    }
    result[key] = value
  }
  return result
}

function readOsRelease(): string | null {
  try {
    return fs.readFileSync('/etc/os-release', 'utf8')
  } catch {
    return null
  }
}

export function detectDistro(options: DistroDetectOptions = {}): DistroInfo {
  const platform = options.platform ?? process.platform
  if (platform === 'android') return { family: 'termux', id: 'termux', label: 'Termux' }
  if (platform === 'darwin') {
    return { family: 'macos', id: 'macos', label: 'macOS' }
  }
  if (platform === 'win32') {
    return { family: 'windows', id: 'windows', label: 'Windows' }
  }
  if (platform !== 'linux') {
    return { family: 'unknown', id: platform, label: platform }
  }
  const text = options.osReleaseText !== undefined ? options.osReleaseText : readOsRelease()
  if (!text) {
    return { family: 'unknown', id: 'linux', label: 'Linux' }
  }
  const fields = parseOsRelease(text)
  const id = (fields.ID ?? '').trim().toLowerCase()
  const idLike = (fields.ID_LIKE ?? '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
  const tokens = [id, ...idLike].filter(Boolean)
  const pretty = fields.PRETTY_NAME || fields.NAME || id || 'Linux'

  if (tokens.some((t) => ['debian', 'ubuntu', 'linuxmint', 'pop', 'raspbian', 'kali'].includes(t))) {
    return { family: 'debian', id: id || 'debian', label: pretty }
  }
  if (tokens.some((t) => ['fedora', 'rhel', 'centos', 'rocky', 'almalinux', 'ol', 'amzn'].includes(t))) {
    return { family: 'fedora', id: id || 'fedora', label: pretty }
  }
  if (tokens.some((t) => ['arch', 'manjaro', 'endeavouros', 'cachyos', 'garuda'].includes(t))) {
    return { family: 'arch', id: id || 'arch', label: pretty }
  }
  if (tokens.some((t) => t === 'alpine')) {
    return { family: 'alpine', id: id || 'alpine', label: pretty }
  }
  return { family: 'unknown', id: id || 'linux', label: pretty }
}

export function detectPackageManager(options: DistroDetectOptions = {}): PackageManagerId {
  const distro = detectDistro(options)
  switch (distro.family) {
    case 'debian': return 'apt'
    case 'fedora': return 'dnf'
    case 'arch': return 'pacman'
    case 'alpine': return 'apk'
    case 'termux': return 'pkg'
    case 'macos': return 'brew'
    case 'windows': return 'winget'
    default: return 'unknown'
  }
}

function normalizeDeps(deps: DependencyKey | readonly DependencyKey[]): CanonicalDep[] {
  const list: readonly DependencyKey[] = Array.isArray(deps) ? deps : [deps as DependencyKey]
  const seen = new Set<CanonicalDep>()
  const result: CanonicalDep[] = []
  for (const dep of list) {
    const canonical = DEP_ALIAS[dep]
    if (!seen.has(canonical)) {
      seen.add(canonical)
      result.push(canonical)
    }
  }
  return result
}

const DEBIAN_APT_PKG: Partial<Record<CanonicalDep, string>> = {
  git: 'git',
  rg: 'ripgrep',
  bwrap: 'bubblewrap',
  curl: 'curl',
  tar: 'tar',
  caddy: 'caddy',
  gh: 'gh',
}

const FEDORA_DNF_PKG: Partial<Record<CanonicalDep, string>> = {
  git: 'git',
  rg: 'ripgrep',
  bwrap: 'bubblewrap',
  curl: 'curl',
  tar: 'tar',
  caddy: 'caddy',
  gh: 'gh',
}

const ARCH_PACMAN_PKG: Record<CanonicalDep, string> = {
  git: 'git',
  rg: 'ripgrep',
  bwrap: 'bubblewrap',
  node: 'nodejs',
  curl: 'curl',
  tar: 'tar',
  caddy: 'caddy',
  cloudflared: 'cloudflared',
  gh: 'github-cli',
}

const ALPINE_APK_PKG: Record<CanonicalDep, string> = {
  git: 'git',
  rg: 'ripgrep',
  bwrap: 'bubblewrap',
  node: 'nodejs',
  curl: 'curl',
  tar: 'tar',
  caddy: 'caddy',
  cloudflared: 'cloudflared',
  gh: 'github-cli',
}

const MACOS_BREW_PKG: Partial<Record<CanonicalDep, string>> = {
  git: 'git',
  rg: 'ripgrep',
  node: 'node',
  curl: 'curl',
  tar: 'gnu-tar',
  caddy: 'caddy',
  cloudflared: 'cloudflared',
  gh: 'gh',
}

const WINDOWS_WINGET_PKG: Partial<Record<CanonicalDep, string>> = {
  git: 'Git.Git',
  rg: 'BurntSushi.ripgrep.MSVC',
  node: 'OpenJS.NodeJS.LTS',
  caddy: 'CaddyServer.Caddy',
  cloudflared: 'Cloudflare.cloudflared',
  gh: 'GitHub.cli',
}

const GENERIC_PKG_NAME: Record<CanonicalDep, string> = {
  git: 'git (>= 2.40)',
  rg: 'ripgrep',
  bwrap: 'bubblewrap (>= 0.12)',
  node: 'nodejs (>= 20.19)',
  curl: 'curl',
  tar: 'tar',
  caddy: 'caddy',
  cloudflared: 'cloudflared',
  gh: 'gh (GitHub CLI)',
}

export function installCommandFor(
  deps: DependencyKey | readonly DependencyKey[],
  options: DistroDetectOptions = {},
): string {
  const normalized = normalizeDeps(deps)
  if (normalized.length === 0) return ''
  const distro = detectDistro(options)
  const commands: string[] = []

  if (distro.family === 'debian') {
    const aptPkgs = normalized.map((d) => DEBIAN_APT_PKG[d]).filter((p): p is string => Boolean(p))
    if (aptPkgs.length > 0) {
      commands.push(`sudo apt-get update && sudo apt-get install -y ${aptPkgs.join(' ')}`)
    }
    if (normalized.includes('node')) {
      commands.push('curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs')
    }
    if (normalized.includes('cloudflared')) {
      commands.push(
        'curl -fsSL https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64.deb -o /tmp/cloudflared.deb && sudo dpkg -i /tmp/cloudflared.deb',
      )
    }
    return commands.join(' ; ')
  }

  if (distro.family === 'fedora') {
    const dnfPkgs = normalized.map((d) => FEDORA_DNF_PKG[d]).filter((p): p is string => Boolean(p))
    if (dnfPkgs.length > 0) {
      commands.push(`sudo dnf install -y ${dnfPkgs.join(' ')}`)
    }
    if (normalized.includes('node')) {
      commands.push('curl -fsSL https://rpm.nodesource.com/setup_22.x | sudo bash - && sudo dnf install -y nodejs')
    }
    if (normalized.includes('cloudflared')) {
      commands.push(
        'sudo dnf install -y https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-x86_64.rpm',
      )
    }
    return commands.join(' ; ')
  }

  if (distro.family === 'arch') {
    const pkgs = normalized.map((d) => ARCH_PACMAN_PKG[d])
    return `sudo pacman -S --needed ${pkgs.join(' ')}`
  }

  if (distro.family === 'alpine') {
    const pkgs = normalized.map((d) => ALPINE_APK_PKG[d])
    return `sudo apk add ${pkgs.join(' ')}`
  }

  if (distro.family === 'termux') {
    const packages = normalized.filter((dep) => dep !== 'bwrap').flatMap((dep) =>
      dep === 'node' ? ['nodejs-lts', 'npm'] : dep === 'rg' ? ['ripgrep'] : [dep])
    if (packages.length) commands.push(`pkg install ${packages.join(' ')}`)
    if (normalized.includes('bwrap')) commands.push('Native Termux has no supported bubblewrap isolation; do not substitute PRoot for a security sandbox.')
    return commands.join(' ; ')
  }

  if (distro.family === 'macos') {
    const brewPkgs = normalized.map((d) => MACOS_BREW_PKG[d]).filter((p): p is string => Boolean(p))
    if (brewPkgs.length > 0) {
      commands.push(`brew install ${brewPkgs.join(' ')}`)
    }
    if (normalized.includes('bwrap')) {
      commands.push('bubblewrap is Linux-only (macOS uses launchd with EXEC_BACKEND=local / --full-access)')
    }
    return commands.join(' ; ')
  }

  if (distro.family === 'windows') {
    const wingetPkgs = normalized.map((d) => WINDOWS_WINGET_PKG[d]).filter((p): p is string => Boolean(p))
    for (const pkg of wingetPkgs) {
      commands.push(`winget install --id ${pkg} -e`)
    }
    if (normalized.includes('bwrap')) {
      commands.push('bubblewrap is Linux-only (use EXEC_BACKEND=local natively on Windows, or run inside WSL2 / Docker Compose)')
    }
    if (commands.length > 0) {
      return commands.join(' ; ')
    }
  }

  return `Install ${normalized.map((d) => GENERIC_PKG_NAME[d]).join(', ')} using your OS package manager`
}

export function formatInstallHint(
  deps: DependencyKey | readonly DependencyKey[],
  options: DistroDetectOptions = {},
): string {
  const command = installCommandFor(deps, options)
  if (!command) return ''
  const distro = detectDistro(options)
  if (distro.family === 'unknown') return command
  return `Install on ${distro.label}: ${command}`
}
