import fs from 'node:fs/promises'
import path from 'node:path'

export interface Volume {
  role: 'workspace' | 'control' | 'host'
  device: string
  availableBytes: number
  capacityBytes: number
  // null means the OS doesn't expose a finite inode limit.
  availableInodes: number | null
}

export async function diskVolumes(workspaceRoot: string, dataRoot: string): Promise<Volume[]> {
  const entries = [['workspace', workspaceRoot], ['control', dataRoot], ['host', path.parse(dataRoot).root]] as const
  return Promise.all(entries.map(async ([role, root]) => {
    const [space, stat] = await Promise.all([fs.statfs(root), fs.stat(root)])
    return { role, device: String(stat.dev), availableBytes: space.bavail * space.bsize,
      capacityBytes: space.blocks * space.bsize, availableInodes: space.files > 0 ? space.ffree : null }
  }))
}

/** Reuse an empty broker-owned probe after restart: a full workspace filesystem cannot
 * support mkdtemp/unlink on every boot. Never adopt or remove unrecognized contents. */
export async function sandboxStartupProbeDir(workspaceRoot: string) {
  const dir = path.join(workspaceRoot, '.rcm-sandbox-probe-v1')
  try { await fs.lstat(dir) } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    try { await fs.mkdir(dir, {mode:0o700}) } catch (collision) {
      if ((collision as NodeJS.ErrnoException).code !== 'EEXIST') throw collision
    }
  }
  const st = await fs.lstat(dir)
  if (!st.isDirectory() || (st.mode & 0o777) !== 0o700 || st.uid !== process.geteuid?.() ||
      await fs.realpath(dir) !== dir || (await fs.readdir(dir)).length !== 0) {
    throw new Error('Invalid private sandbox startup probe; inspect it on the host.')
  }
  return dir
}

const MIB = 1024 * 1024
export const DEFAULT_DISK_FLOOR = 64 * MIB
export const DEFAULT_INSTALL_ESTIMATE = 128 * MIB

/** Advisory reservations within one broker. Does not claim kernel quotas, backing-image free blocks,
 * or protection against clients that exceed estimates. Never creates a file or a job record. */
export class DiskAdmission {
  private readonly held = new Map<string, number>()
  acquire(volumes: Volume[], estimate: number, floor = DEFAULT_DISK_FLOOR): () => void {
    if (!Number.isSafeInteger(estimate) || estimate < 0 || !Number.isSafeInteger(floor) || floor < 0)
      throw new Error('Disk estimates and floor must be nonnegative safe integers.')
    const target = volumes.find(v => v.role === 'workspace')
    if (!target) throw new Error('Missing workspace disk measurement.')
    for (const v of volumes) {
      // Root/loop can share backing storage; do not add their reported free space.
      const wanted = floor + (this.held.get(v.device) ?? 0) + (v.device === target.device ? estimate : 0)
      if (v.availableBytes < wanted || v.availableInodes === 0) throw new Error(
        'Disk preflight refused: ' + v.role + ' available=' + v.availableBytes + ' required=' + wanted +
        ' bytes; available_inodes=' + v.availableInodes + '. Use workspace_status(storage=capacity) or host recovery; no job started.')
    }
    this.held.set(target.device, (this.held.get(target.device) ?? 0) + estimate)
    let released = false
    return () => {
      if (released) return
      released = true
      const rest = (this.held.get(target.device) ?? 0) - estimate
      if (rest) this.held.set(target.device, rest); else this.held.delete(target.device)
    }
  }
}

// Called inside the existing read-only file worker in isolated deployments. No file contents
// are opened and no paths outside the mounted checkout are followed. Allocations are lower
// bounds when capped; first encountered directory receives credit for a hardlinked inode.
export async function topWorkspaceUsage(root: string, maxEntries = 60000, maxMs = 1750) {
  const device = (await fs.lstat(root)).dev
  const end = Date.now() + maxMs
  const buckets = new Map<string, number>()
  const visited = new Set<string>()
  let entries = 0, allocated = 0, truncated = false, capped = false
  const stack: { dir: string; bucket?: string }[] = [{ dir: root }]
  while (stack.length && !capped) {
    const { dir, bucket } = stack.pop()!
    try {
      const listing = await fs.opendir(dir)
      for await (const entry of listing) {
        if (entries >= maxEntries || Date.now() >= end) { truncated = capped = true; break }
        entries++
        const child = path.join(dir, entry.name)
        const group = bucket ?? entry.name
        try {
          const s = await fs.lstat(child)
          if (s.dev !== device) continue
          if (s.nlink > 1) {
            const key = String(s.ino)
            if (visited.has(key)) continue
            visited.add(key)
          }
          const bytes = s.blocks * 512
          allocated += bytes
          buckets.set(group, (buckets.get(group) ?? 0) + bytes)
          if (s.isDirectory()) stack.push({ dir: child, bucket: group })
        } catch { truncated = true }
      }
    } catch { truncated = true }
  }
  return { entries, allocatedBytes: allocated, truncated, top: [...buckets].sort((a,b) => b[1]-a[1])
    .slice(0,12).map(([name, allocatedBytes]) => ({name, allocatedBytes})) }
}
