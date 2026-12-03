import { execFile, execFileSync, type ExecFileSyncOptionsWithStringEncoding } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import path from 'node:path'

/**
 * Windows has no meaningful Unix chmod/uid security boundary. Use the OS
 * security descriptor and SIDs, not localized icacls output. This is for
 * explicit single-user full-access mode, not an execution sandbox.
 */
const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$sid = $identity.User
$system = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { [Console]::WriteLine('RCM_ACL_ELEVATED'); exit 0 }
$req = ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__REQUEST__')))
foreach ($p in $req.paths) {
  $full = [IO.Path]::GetFullPath($p)
  if ($full -notmatch '^[A-Za-z]:\\') { throw 'Local drive path required.' }
  $cursor = $full
  while ($cursor -and $cursor -ne [IO.Path]::GetPathRoot($cursor)) {
    $item = Get-Item -LiteralPath $cursor -Force
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Reparse point not allowed.' }
    $cursor = [IO.Path]::GetDirectoryName($cursor)
  }
  $item = Get-Item -LiteralPath $full -Force
  if ($req.initialize) {
    if (-not $item.PSIsContainer) { throw 'Directory required.' }
    if (@(Get-ChildItem -LiteralPath $full -Force).Count -ne 0) { throw 'Refusing to change ACL on nonempty directory.' }
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetOwner($sid)
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($who in @($sid, $system)) {
      $rule = [Security.AccessControl.FileSystemAccessRule]::new($who, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
      $acl.AddAccessRule($rule)
    }
    Set-Acl -LiteralPath $full -AclObject $acl
  }
  $acl = Get-Acl -LiteralPath $full
  if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value) { throw 'Unexpected owner.' }
  $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
  $userFull = $false
  foreach ($rule in $rules) {
    if ($rule.AccessControlType -ne 'Allow' -or ($rule.IdentityReference.Value -ne $sid.Value -and $rule.IdentityReference.Value -ne $system.Value)) { throw 'Unexpected ACL entry.' }
    if ($rule.IdentityReference.Value -eq $sid.Value -and ($rule.FileSystemRights -band [Security.AccessControl.FileSystemRights]::FullControl) -eq [Security.AccessControl.FileSystemRights]::FullControl -and ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -eq 0) {
      if (-not $item.PSIsContainer -or (($rule.InheritanceFlags -band [Security.AccessControl.InheritanceFlags]::ContainerInherit) -ne 0 -and ($rule.InheritanceFlags -band [Security.AccessControl.InheritanceFlags]::ObjectInherit) -ne 0 -and $rule.PropagationFlags -eq 'None')) { $userFull = $true }
    }
  }
  if (-not $userFull) { throw 'Owner full-control/inheritance missing.' }
}
[Console]::WriteLine('RCM_ACL_OK')
`

export function windowsAclCommand(paths: readonly string[], initialize = false): string {
  const request = Buffer.from(JSON.stringify({ paths, initialize }), 'utf8').toString('base64')
  return Buffer.from(SCRIPT.replace('__REQUEST__', request), 'utf16le').toString('base64')
}

const execWindowsPowerShell = promisify(execFile)

function windowsAclInvocation(paths: readonly string[], initialize: boolean) {
  if (process.platform !== 'win32') throw new Error('Windows ACL verification is only supported on Windows.')
  if (!paths.length || paths.some(p => !/^[A-Za-z]:\\/.test(p) || p.slice(2).includes(':') || path.win32.normalize(p) !== p || p.split('\\').some(part => /[. ]$/.test(part)))) throw new Error('Canonical local Windows paths required.')
  const root = process.env.SystemRoot
  if (!root || !/^[A-Za-z]:\\/.test(root)) throw new Error('Windows SystemRoot unavailable.')
  const exe = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  // Windows PowerShell needs the logon directories and native module search paths
  // even with profiles disabled. Do not pass RCM, OAuth or GitHub credentials.
  const env: NodeJS.ProcessEnv = {
    SystemRoot: root, WINDIR: root, PATH: path.join(root, 'System32'),
    ComSpec: path.join(root, 'System32', 'cmd.exe'),
    PSModulePath: path.join(path.dirname(exe), 'Modules'),
  }
  for (const key of ['ProgramFiles', 'ProgramData', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'TEMP', 'TMP']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  const args: string[][] = []
  for (let i = 0; i < paths.length;) {
    let count = Math.min(8, paths.length - i)
    let encoded = windowsAclCommand(paths.slice(i, i + count), initialize)
    // Leave headroom for executable/flags within CreateProcess's UTF-16 limit.
    while (encoded.length > 30_000 && count > 1) encoded = windowsAclCommand(paths.slice(i, i + --count), initialize)
    if (encoded.length > 30_000) throw new Error('Windows ACL path is too long.')
    args.push(['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded])
    i += count
  }
  const options: ExecFileSyncOptionsWithStringEncoding = {
    cwd: root, encoding: 'utf8', timeout: 30_000, maxBuffer: 64 * 1024, windowsHide: true, env,
  }
  return { exe, args, options }
}

function checkAclResult(result: string): void {
  if (result.trim() === 'RCM_ACL_ELEVATED') throw new Error('Run as a non-elevated Windows user.')
  if (result.trim() !== 'RCM_ACL_OK') throw new Error('Windows ACL verification failed.')
}

export function assertWindowsPrivatePaths(paths: readonly string[], initialize = false): void {
  const { exe, args, options } = windowsAclInvocation(paths, initialize)
  for (const batch of args) {
    checkAclResult(execFileSync(exe, batch, { ...options, stdio: ['ignore', 'pipe', 'pipe'] }))
  }
}

// Request-path checks must not block Node's event loop on the OS process.
export async function assertWindowsPrivatePathsAsync(paths: readonly string[]): Promise<void> {
  const { exe, args, options } = windowsAclInvocation(paths, false)
  for (const batch of args) checkAclResult((await execWindowsPowerShell(exe, batch, options)).stdout)
}

/** Protect only a newly created empty directory. Existing ACLs are checked, not rewritten. */
export function ensureWindowsPrivateDirectory(directory: string): void {
  let created = false
  try { fs.mkdirSync(directory); created = true } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  try {
    if (!fs.lstatSync(directory).isDirectory()) throw new Error('Private directory required.')
    assertWindowsPrivatePaths([directory], created)
  } catch (error) {
    if (created) { try { fs.rmdirSync(directory) } catch { /* do not remove nonempty directories */ } }
    throw error
  }
}

/** Check a regular, non-linked credential file before reading or replacing it. */
export function assertWindowsPrivateFile(filename: string): void {
  const stat = fs.lstatSync(filename)
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('Private credential must be a regular, non-linked file.')
  assertWindowsPrivatePaths([filename])
}

/** Share this lock between foreground startup and setup. No guessed PID kills. */
export function takeWindowsForegroundLock(directory: string): () => void {
  assertWindowsPrivatePaths([directory])
  const filename = path.join(directory, 'foreground.lock')
  let fd: number
  try { fd = fs.openSync(filename, 'wx', 0o600) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Windows foreground service/setup is active or interrupted. Verify it has stopped before removing foreground.lock.')
    throw error
  }
  try { fs.writeFileSync(fd, String(process.pid) + '\n') } finally { fs.closeSync(fd) }
  return () => fs.unlinkSync(filename)
}
