import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

/**
 * Windows has no meaningful Unix chmod/uid security boundary. Use the OS
 * security descriptor and SIDs, not localized icacls output. This is for
 * explicit single-user full-access mode, not an execution sandbox.
 */
const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$req = ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__REQUEST__')))
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$sid = $identity.User
$system = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Run as a non-elevated Windows user.' }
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

export function assertWindowsPrivatePaths(paths: readonly string[], initialize = false): void {
  if (process.platform !== 'win32') throw new Error('Windows ACL verification is only supported on Windows.')
  if (!paths.length || paths.some(p => !/^[A-Za-z]:\\/.test(p) || p.slice(2).includes(':') || path.win32.normalize(p) !== p || p.split('\\').some(part => /[. ]$/.test(part)))) throw new Error('Canonical local Windows paths required.')
  // Avoid PATH search / PowerShell profile code. No credential data is passed.
  const root = process.env.SystemRoot
  if (!root || !/^[A-Za-z]:\\/.test(root)) throw new Error('Windows SystemRoot unavailable.')
  const exe = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  // Batch at most eight paths: Windows has a command line length limit.
  for (let i = 0; i < paths.length; i += 8) {
    const batch = paths.slice(i, i + 8)
    const result = execFileSync(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', windowsAclCommand(batch, initialize)], {
      encoding: 'utf8', timeout: 20_000, maxBuffer: 64 * 1024, windowsHide: true,
      env: { SystemRoot: root, WINDIR: root, PATH: path.join(root, 'System32'), TEMP: process.env.TEMP, TMP: process.env.TMP },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    if (result.trim() !== 'RCM_ACL_OK') throw new Error('Windows ACL verification failed.')
  }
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
