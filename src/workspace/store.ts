import fs from 'node:fs/promises'
import path from 'node:path'
import { atomicWriteText, withFileMutationQueue } from '../runtime/pareto-edit.js'
import type { RuntimeProviderId } from '../runtime/provider.js'

export interface WorkspaceRecord {
  id: string
  repository: string
  principal?: string
  assignedBranch?: string
  baseCommit: string
  baseRef: string
  branch: string
  task: string
  /** Organization only: archived checkouts retain all data. */
  group?: string
  archivedAt?: number
  /** Bound coding harness provider captured at creation time; legacy records default to 'native'. */
  runtimeProvider?: RuntimeProviderId
  checkoutDir: string
  createdAt: number
  updatedAt: number
}

export type JobStatus =
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'timed_out'
  | 'cancelled'
  | 'interrupted'

export interface JobRecord {
  id: string
  workspaceId: string
  /** Initiating OAuth client; legacy isolated jobs belong to the workspace owner. */
  principal?: string
  command: string
  status: JobStatus
  exitCode: number | null
  signal: string | null
  logPath: string
  /** True only if the log byte cap discarded output; absent in older records. */
  outputCapped?: boolean
  startedAt: number
  endedAt: number | null
  pid: number | null
  containerName: string | null
  /** Provider that owns this job record; legacy records default to 'native'. */
  runtimeProvider?: RuntimeProviderId
}

export class StateStore {
  private readonly stateDir: string
  private readonly workspacesFile: string
  private readonly jobsFile: string
  private readonly workspaceLocks = new Map<string, Promise<unknown>>()

  constructor(dataDir: string) {
    this.stateDir = path.join(dataDir, 'state')
    this.workspacesFile = path.join(this.stateDir, 'workspaces.json')
    this.jobsFile = path.join(this.stateDir, 'jobs.json')
  }

  async init(): Promise<void> {
    await fs.mkdir(this.stateDir, { recursive: true })
  }

  withWorkspaceLock<T>(workspaceId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.workspaceLocks.get(workspaceId) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    const cleanup = next.then(
      () => {
        if (this.workspaceLocks.get(workspaceId) === cleanup) {
          this.workspaceLocks.delete(workspaceId)
        }
      },
      () => {
        if (this.workspaceLocks.get(workspaceId) === cleanup) {
          this.workspaceLocks.delete(workspaceId)
        }
      },
    )
    this.workspaceLocks.set(workspaceId, cleanup)
    return next
  }

  private async readJsonMap<T>(filePath: string): Promise<Record<string, T>> {
    try {
      const raw = await fs.readFile(filePath, 'utf8')
      const parsed = JSON.parse(raw)
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, T>) : {}
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return {}
      throw err
    }
  }

  private async writeJsonMap<T>(filePath: string, data: Record<string, T>): Promise<void> {
    await withFileMutationQueue(filePath, async () => {
      await atomicWriteText(filePath, JSON.stringify(data, null, 2) + '\n')
    })
  }

  async listWorkspaces(): Promise<WorkspaceRecord[]> {
    const map = await this.readJsonMap<WorkspaceRecord>(this.workspacesFile)
    return Object.values(map).sort((a, b) => b.updatedAt - a.updatedAt)
  }

  async getWorkspace(id: string): Promise<WorkspaceRecord | null> {
    const map = await this.readJsonMap<WorkspaceRecord>(this.workspacesFile)
    return Object.hasOwn(map, id) ? map[id] : null
  }

  async saveWorkspace(record: WorkspaceRecord): Promise<void> {
    await withFileMutationQueue(this.workspacesFile, async () => {
      const map = await this.readJsonMap<WorkspaceRecord>(this.workspacesFile)
      map[record.id] = record
      await atomicWriteText(this.workspacesFile, JSON.stringify(map, null, 2) + '\n')
    })
  }

  /** Removes a workspace record; returns whether it existed. Used by lifecycle purge only. */
  async deleteWorkspace(id: string): Promise<boolean> {
    let existed = false
    await withFileMutationQueue(this.workspacesFile, async () => {
      const map = await this.readJsonMap<WorkspaceRecord>(this.workspacesFile)
      if (!Object.hasOwn(map, id)) return
      delete map[id]
      existed = true
      await atomicWriteText(this.workspacesFile, JSON.stringify(map, null, 2) + '\n')
    })
    return existed
  }

  async listJobs(workspaceId?: string): Promise<JobRecord[]> {
    const map = await this.readJsonMap<JobRecord>(this.jobsFile)
    const all = Object.values(map).sort((a, b) => b.startedAt - a.startedAt)
    return workspaceId ? all.filter((j) => j.workspaceId === workspaceId) : all
  }

  async getJob(id: string): Promise<JobRecord | null> {
    const map = await this.readJsonMap<JobRecord>(this.jobsFile)
    return Object.hasOwn(map, id) ? map[id] : null
  }

  async saveJob(record: JobRecord): Promise<void> {
    await withFileMutationQueue(this.jobsFile, async () => {
      const map = await this.readJsonMap<JobRecord>(this.jobsFile)
      // A later status update from an older snapshot must not erase a cap event.
      map[record.id] = map[record.id]?.outputCapped ? { ...record, outputCapped: true } : record
      await atomicWriteText(this.jobsFile, JSON.stringify(map, null, 2) + '\n')
    })
  }

  async markJobOutputCapped(id: string): Promise<void> {
    await withFileMutationQueue(this.jobsFile, async () => {
      const map = await this.readJsonMap<JobRecord>(this.jobsFile)
      if (!Object.hasOwn(map, id) || map[id].outputCapped) return
      map[id].outputCapped = true
      await atomicWriteText(this.jobsFile, JSON.stringify(map, null, 2) + '\n')
    })
  }

  /** Removes job records by id; returns how many existed. Used by lifecycle purge only. */
  async deleteJobs(ids: readonly string[]): Promise<number> {
    if (ids.length === 0) return 0
    const wanted = new Set(ids)
    let removed = 0
    await withFileMutationQueue(this.jobsFile, async () => {
      const map = await this.readJsonMap<JobRecord>(this.jobsFile)
      for (const id of wanted) {
        if (Object.hasOwn(map, id)) {
          delete map[id]
          removed += 1
        }
      }
      if (removed === 0) return
      await atomicWriteText(this.jobsFile, JSON.stringify(map, null, 2) + '\n')
    })
    return removed
  }

  async markRunningJobsInterrupted(): Promise<number> {
    let count = 0
    await withFileMutationQueue(this.jobsFile, async () => {
      const map = await this.readJsonMap<JobRecord>(this.jobsFile)
      const now = Date.now()
      for (const job of Object.values(map)) {
        if (job.status === 'running') {
          job.status = 'interrupted'
          job.endedAt = now
          count += 1
        }
      }
      if (count > 0) {
        await atomicWriteText(this.jobsFile, JSON.stringify(map, null, 2) + '\n')
      }
    })
    return count
  }
}
