#!/usr/bin/env node
// Intentionally independent of the server, job logs, state, and installed packages.
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { isAbsolute, normalize, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const reserve = '.rcm-emergency-reserve-v1'
const magic = Buffer.from('RCM emergency disk reserve v1\n')
const MiB = 1024 * 1024
const size = 32 * MiB
const fileFlags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK

function sameInode(a, b) {
  return a.dev === b.dev && a.ino === b.ino
}

function inspectFile(io, file, dir, pathStat, uid) {
  const st = io.fstatSync(file, { bigint: true })
  if (!sameInode(st, pathStat) || !st.isFile() || st.nlink !== 1n ||
      st.dev !== dir.dev || st.uid !== uid || (st.mode & 0o777n) !== 0o600n ||
      st.size < BigInt(magic.length) || st.size > BigInt(size)) {
    throw new Error('Reserve path not recognized as an RCM reserve; nothing was removed.')
  }
  const header = Buffer.alloc(magic.length)
  if (io.readSync(file, header, 0, header.length, 0) !== header.length || !header.equals(magic)) {
    throw new Error('Reserve marker absent; nothing was removed.')
  }
  return st
}

export function runDiskRecovery(args, env = process.env, io = fs) {
  const [action, option, volume, extra] = args
  if (!['status', 'provision', 'release'].includes(action) || option !== '--volume' ||
      !['workspaces', 'data'].includes(volume) || args.length !== (action === 'release' ? 4 : 3) ||
      (action === 'release' && extra !== '--yes')) {
    throw new Error('Usage: node bin/rcm-disk-recovery.mjs <status|provision|release> --volume <workspaces|data> (release requires --yes)')
  }
  if (process.platform !== 'linux') throw new Error('Disk recovery currently requires Linux.')
  const variable = volume === 'workspaces' ? 'WORKSPACE_DIR' : 'DATA_DIR'
  const root = env[variable]
  if (!root || root === '/' || !isAbsolute(root) || normalize(root) !== root ||
      root.endsWith('/') || io.realpathSync(root) !== root) {
    throw new Error('Set ' + variable + ' to the canonical, absolute operator-owned volume directory.')
  }
  const rootFd = io.openSync(root, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_DIRECTORY)
  try {
    const dir = io.fstatSync(rootFd, { bigint: true })
    const uid = BigInt(process.geteuid())
    if ((dir.uid !== uid && dir.uid !== 0n) || (dir.mode & 0o022n) !== 0n) {
      throw new Error('Volume directory must be owned by the operator or root and must not be group/other-writable.')
    }
    // The child receives the same open-file description; the flock survives
    // its exit and is released when this process closes rootFd. It allocates
    // no new file, including when the volume is out of blocks and inodes.
    const lock = spawnSync('flock', ['-n', '-E', '75', action === 'status' ? '-s' : '-x', '3'],
      { stdio: ['ignore', 'ignore', 'pipe', rootFd] })
    if (lock.status === 75) throw new Error('Another recovery operation is active on this volume; retry shortly.')
    if (lock.error || lock.status !== 0) throw new Error('Cannot lock the volume directory with Linux flock.')
    const pinned = '/proc/self/fd/' + rootFd
    const target = pinned + '/' + reserve
    const statfs = () => {
      const info = io.statfsSync(pinned, { bigint: true })
      return { availableBytes: Number(info.bsize * info.bavail), freeInodes: Number(info.ffree) }
    }
    if (action === 'provision') {
      // The reserve should never itself tip the mount into low-space conditions.
      const before = statfs()
      if (before.availableBytes < 4 * size || before.freeInodes === 0) {
        throw new Error('Not enough free space to provision a reserve; need 128 MiB and a free inode.')
      }
      const fd = io.openSync(target, fs.constants.O_WRONLY | fs.constants.O_CREAT |
        fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600)
      const initial = io.fstatSync(fd, { bigint: true })
      try {
        io.fchmodSync(fd, 0o600)
        let position = 0
        const write = (bytes) => {
          for (let length = 0; length < bytes.length;) {
            const n = io.writeSync(fd, bytes, length, bytes.length - length)
            if (n === 0) throw new Error('Zero-byte reserve write.')
            length += n
            position += n
          }
        }
        write(magic)
        // Non-sparse; do not rely on truncate or zero-filled data on compressed filesystems.
        while (position < size) write(randomBytes(Math.min(MiB, size - position)))
        io.fsyncSync(fd)
        const st = io.fstatSync(fd, { bigint: true })
        const allocatedBytes = Number(st.blocks * 512n)
        if (allocatedBytes < size) throw new Error('Filesystem did not allocate the full reserve.')
        io.fsyncSync(rootFd)
        return { volume, present: true, reserveAllocatedBytes: allocatedBytes }
      } catch (error) {
        try {
          if (sameInode(initial, io.lstatSync(target, { bigint: true }))) io.unlinkSync(target)
        } catch { /* Retain original failure; never remove anything else. */ }
        throw error
      } finally {
        io.closeSync(fd)
      }
    }
    let current
    try {
      current = io.lstatSync(target, { bigint: true })
    } catch (error) {
      if (error.code === 'ENOENT') return { volume, present: false, ...statfs() }
      throw error
    }
    if (!current.isFile()) throw new Error('Reserve path is not a regular file; nothing was removed.')
    const fd = io.openSync(target, fileFlags)
    let allocatedBytes
    try {
      const st = inspectFile(io, fd, dir, current, uid)
      allocatedBytes = Number(st.blocks * 512n)
      if (action === 'release') {
        const final = io.lstatSync(target, { bigint: true })
        if (!sameInode(st, final) || final.nlink !== 1n) throw new Error('Reserve changed; nothing was removed.')
        io.unlinkSync(target)
      }
    } finally {
      io.closeSync(fd)
    }
    return action === 'release'
      ? { volume, present: false, releasedAllocatedBytes: allocatedBytes, ...statfs() }
      : { volume, present: true, reserveAllocatedBytes: allocatedBytes, ...statfs() }
  } finally {
    io.closeSync(rootFd)
  }
}

if (process.argv[1] && pathToFileURL(fs.realpathSync(resolve(process.argv[1]))).href === import.meta.url) {
  try {
    console.log(JSON.stringify(runDiskRecovery(process.argv.slice(2))))
  } catch (error) {
    console.error('[rcm-disk-recovery] ' + error.message)
    process.exitCode = 1
  }
}
