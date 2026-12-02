import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

export interface ResolvedShell {
  file: string
  kind: 'bash' | 'sh' | 'powershell'
  argsFor(command: string): string[]
}

export interface ResolveShellOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  existsSync?: (target: string) => boolean
}

function isWslBashShim(candidate: string): boolean {
  return /[\\/](?:system32|sysnative)[\\/]bash\.exe$/i.test(candidate)
}

function isPowerShellBinary(candidate: string): boolean {
  return /(?:^|[\\/])(?:pwsh|powershell)(?:\.exe)?$/i.test(candidate)
}

function isPosixShBinary(candidate: string): boolean {
  return candidate === 'sh' || candidate.endsWith('/sh')
}

function bashShell(file: string): ResolvedShell {
  return {
    file,
    kind: 'bash',
    argsFor: (command: string) => ['--noprofile', '--norc', '-c', command],
  }
}

function shShell(file: string): ResolvedShell {
  return {
    file,
    kind: 'sh',
    argsFor: (command: string) => ['-c', command],
  }
}

function powershellShell(file: string): ResolvedShell {
  return {
    file,
    kind: 'powershell',
    argsFor: (command: string) => ['-NoProfile', '-NonInteractive', '-Command', command],
  }
}

function findExecutableInPath(
  names: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  exists: (target: string) => boolean,
  skip?: (candidate: string) => boolean,
): string | null {
  const pathValue = env.PATH ?? env.Path ?? ''
  const delimiter = platform === 'win32' ? ';' : ':'
  const pathImpl = platform === 'win32' ? path.win32 : path.posix
  const dirs = pathValue.split(delimiter).map((d) => d.trim()).filter(Boolean)
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = pathImpl.join(dir, name)
      if (skip?.(candidate)) continue
      if (exists(candidate)) return candidate
    }
  }
  return null
}

/**
 * Resolves the native shell executable and non-interactive command flags for the host platform.
 * - Linux / macOS: RCM_SHELL -> /bin/bash -> bash in PATH -> /bin/sh
 * - Windows: RCM_SHELL -> Git Bash (standard locations & PATH, skipping WSL System32\bash.exe) -> pwsh.exe / powershell.exe
 */
export function resolveShell(options: ResolveShellOptions = {}): ResolvedShell {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const exists = options.existsSync ?? fs.existsSync
  const override = env.RCM_SHELL?.trim()

  if (platform === 'win32') {
    if (override && exists(override)) {
      return isPowerShellBinary(override) ? powershellShell(override) : bashShell(override)
    }

    const gitBashCandidates: string[] = [
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
      'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
    ]
    const localAppData = env.LOCALAPPDATA?.trim()
    if (localAppData) {
      gitBashCandidates.push(
        path.win32.join(localAppData, 'Programs', 'Git', 'bin', 'bash.exe'),
        path.win32.join(localAppData, 'Programs', 'Git', 'usr', 'bin', 'bash.exe'),
      )
    }
    for (const candidate of gitBashCandidates) {
      if (exists(candidate)) return bashShell(candidate)
    }

    const pathBash = findExecutableInPath(['bash.exe'], env, 'win32', exists, isWslBashShim)
    if (pathBash) return bashShell(pathBash)

    const pwsh = findExecutableInPath(['pwsh.exe'], env, 'win32', exists)
    if (pwsh) return powershellShell(pwsh)

    const powershell = findExecutableInPath(['powershell.exe'], env, 'win32', exists)
    if (powershell) return powershellShell(powershell)

    const systemPowershell = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
    if (exists(systemPowershell)) return powershellShell(systemPowershell)

    return powershellShell('powershell.exe')
  }

  if (override && exists(override)) {
    return isPosixShBinary(override) ? shShell(override) : bashShell(override)
  }

  if (platform === 'android') {
    const bash = findExecutableInPath(['bash'], env, platform, exists)
    if (bash) return bashShell(bash)
    const sh = findExecutableInPath(['sh'], env, platform, exists)
    if (sh) return shShell(sh)
    throw new Error('Termux requires bash or sh on PATH (pkg install bash).')
  }

  if (exists('/bin/bash')) return bashShell('/bin/bash')

  const pathBash = findExecutableInPath(['bash'], env, platform, exists)
  if (pathBash) return bashShell(pathBash)

  return shShell('/bin/sh')
}

/**
 * Terminates a process and its entire child process tree across POSIX and Windows.
 */
export function killProcessTree(
  pid: number,
  signal: NodeJS.Signals = 'SIGTERM',
  options: { platform?: NodeJS.Platform } = {},
): void {
  if (!Number.isInteger(pid) || pid <= 0) return
  const platform = options.platform ?? process.platform

  if (platform === 'win32') {
    const killRoot = () => {
      try { process.kill(pid) } catch { /* already exited */ }
    }
    const systemRoot = process.env.SystemRoot ?? 'C:\\Windows'
    if (!path.win32.isAbsolute(systemRoot)) { killRoot(); return }
    try {
      // Never resolve this trusted cleanup helper from a worktree or PATH.
      const killer = spawn(path.win32.join(systemRoot, 'System32', 'taskkill.exe'), ['/T', '/F', '/PID', String(pid)], {
        stdio: 'ignore', windowsHide: true,
      })
      killer.once('error', killRoot)
      killer.unref()
    } catch {
      killRoot()
    }
    return
  }

  try {
    process.kill(-pid, signal)
  } catch {
    try {
      process.kill(pid, signal)
    } catch {
      // already exited
    }
  }
}
