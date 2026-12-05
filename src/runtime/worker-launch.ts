import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { wrapWorkerLaunch } from './worker-rpc.js'

export interface WorkerIdentity {
  socketPath: string
  scratchDir: string
  workspaceDir: string
  uid: number
}

export function workerTempDir(identity?: WorkerIdentity): string {
  return identity?.scratchDir ?? os.tmpdir()
}

export function launchIdentity(identity: WorkerIdentity | undefined, file: string, args: readonly string[], opts: { cwd: string; env: NodeJS.ProcessEnv; lifetime?: 'managed' }) {
  if (!identity) return { file, args: [...args], ...opts }
  if (!path.isAbsolute(file)) throw new Error('Independent workers require absolute executable paths.')
  return wrapWorkerLaunch(identity, file, args, {
    cwd: opts.cwd,
    env: { ...opts.env, TMPDIR: identity.scratchDir, TEMP: identity.scratchDir, TMP: identity.scratchDir },
  })
}

const run = promisify(execFile)

/** Independently confirm DAC, distinct worker identity and round-trip writes before opening HTTP. */
export async function verifyWorkerIdentity(identity: WorkerIdentity, workspace: string, control: string): Promise<void> {
  const owner = process.getuid?.()
  if (!owner || owner === identity.uid || identity.workspaceDir !== workspace) throw new Error('Invalid independent worker identity.')
  const canonicalControl = await fs.realpath(control)
  const canonicalWorkspace = await fs.realpath(workspace)
  const canonicalScratch = await fs.realpath(identity.scratchDir)
  const within = (root: string, target: string) => root === target || target.startsWith(root + path.sep)
  const directories = [canonicalControl, canonicalWorkspace, canonicalScratch]
  if (directories.some((root, i) => directories.some((other, j) => i !== j && within(root, other)))) {
    throw new Error('Independent worker scratch, workspace and control directories must be disjoint.')
  }
  for (const dir of directories) {
    const stat = await fs.lstat(dir)
    if (!stat.isDirectory() || stat.uid !== owner || stat.mode & 0o077) throw new Error('Worker-environment directories must be private and control-owned.')
  }
  if (canonicalWorkspace !== workspace || canonicalScratch !== identity.scratchDir) throw new Error('Independent worker view paths must be canonical.')
  const socket = await fs.lstat(identity.socketPath)
  const parent = await fs.lstat(path.dirname(identity.socketPath))
  if (!socket.isSocket() || socket.uid !== owner || (socket.mode & 0o777) !== 0o600 ||
      !parent.isDirectory() || parent.uid !== 0 || parent.gid !== process.getgid?.() || (parent.mode & 0o777) !== 0o710) {
    throw new Error('Independent worker socket must use the protected control-only socket directory.')
  }
  // These paths are host-created and contain no credentials. The worker's UID
  // must write through the intended mapped workspace view, not the control tree.
  const probe = await fs.mkdtemp(path.join(workspace, '.identity-check-'))
  const marker = path.join(probe, 'worker')
  try {
    const launch = launchIdentity(identity, '/bin/bash', ['--noprofile', '--norc', '-c',
      'test "$(id -u)" = "$1" && test ! -r "$2" && test ! -w "$2" && test ! -w "$3" && printf ready > "$4"',
      'worker-check', `${identity.uid}`, canonicalControl, identity.socketPath, marker], {
      cwd: probe, env: { PATH: '/usr/bin:/bin' },
    })
    await run(launch.file, launch.args, { cwd: launch.cwd, env: launch.env, timeout: 10_000, maxBuffer: 4096 })
    if ((await fs.stat(marker)).uid !== owner || await fs.readFile(marker, 'utf8') !== 'ready') {
      throw new Error('Worker workspace ownership mapping did not match.')
    }
  } catch {
    throw new Error('Independent worker launch, private control state, or writable workspace mapping could not be verified.')
  } finally {
    await fs.unlink(marker).catch(() => {})
    await fs.rmdir(probe).catch(() => {})
  }
}
