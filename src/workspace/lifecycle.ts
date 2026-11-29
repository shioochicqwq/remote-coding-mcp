import fs from 'node:fs/promises'
import path from 'node:path'
import { loadConfig, type ServerConfig } from '../config.js'
import { WorkspaceManager } from './manager.js'
import { StateStore, type JobRecord, type JobStatus, type WorkspaceRecord } from './store.js'

/**
 * Workspace lifecycle: usage accounting, cleanup previews, purge, job-log pruning and
 * fast-forward sync.
 *
 * Trust model
 * -----------
 * These are control-plane / operator functions. They read durable state, measure the
 * workspace root and call the `WorkspaceManager` (which routes Git through the sandbox in the
 * isolated profile). They are NOT MCP tools: per-principal authorization is the protocol
 * layer's job, so `principal` is only checked when a caller supplies one explicitly.
 *
 * Limits are read from the environment here instead of `src/config.ts` so that configuration
 * changes stay inside this module. `ServerConfig` is unchanged.
 */

const DAY_MS = 86_400_000

/** Workspace ids are generated as `ws_` + 24 hex characters; ids from older fixtures may differ. */
export const WORKSPACE_ID_PATTERN = /^ws_[A-Za-z0-9_-]{1,64}$/
/** Job logs are `job_<24 hex>.log`; nothing else in the log directory is touched. */
export const JOB_LOG_PATTERN = /^job_[a-f0-9]{24}\.log$/
/** Leftover sandbox probes from `WorkspaceManager.init()` (`mkdtemp('.probe-')`). */
const PROBE_DIR_PATTERN = /^\.probe-[A-Za-z0-9]{6,12}$/
const COMMIT_OID = /^[a-f0-9]{40}$/

export interface WorkspaceLifecycleLimits {
  /** `WORKSPACE_TOTAL_LIMIT_BYTES`; 0 means "use the filesystem capacity". */
  totalLimitBytes: number
  /** `WORKSPACE_MAX_COUNT`; 0 means unlimited. */
  maxCount: number
  /** `JOB_LOG_MAX_TOTAL_BYTES`; default 256 MiB. */
  jobLogMaxTotalBytes: number
  /** `JOB_LOG_MAX_AGE_DAYS`; default 14. */
  jobLogMaxAgeDays: number
  /** `WORKSPACE_MAX_AGE_DAYS`; default 30. Idle workspaces older than this are preview candidates. */
  workspaceMaxAgeDays: number
}

function nonNegativeInt(name: string, fallback: number, env: NodeJS.ProcessEnv): number {
  const raw = env[name]?.trim()
  if (!raw) return fallback
  const value = Number.parseInt(raw, 10)
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

/**
 * Reads the workspace-lifecycle limits from the environment. Every limit is optional and the
 * service keeps its previous behaviour when they are unset.
 */
export function loadWorkspaceLifecycleLimits(env: NodeJS.ProcessEnv = process.env): WorkspaceLifecycleLimits {
  return {
    totalLimitBytes: nonNegativeInt('WORKSPACE_TOTAL_LIMIT_BYTES', 0, env),
    maxCount: nonNegativeInt('WORKSPACE_MAX_COUNT', 0, env),
    jobLogMaxTotalBytes: nonNegativeInt('JOB_LOG_MAX_TOTAL_BYTES', 256 * 1024 * 1024, env),
    jobLogMaxAgeDays: nonNegativeInt('JOB_LOG_MAX_AGE_DAYS', 14, env),
    workspaceMaxAgeDays: nonNegativeInt('WORKSPACE_MAX_AGE_DAYS', 30, env),
  }
}

export interface LifecycleContext {
  config: ServerConfig
  store: StateStore
  workspaces: WorkspaceManager
}

/** Raised when the lifecycle layer refuses an operation; `code` is stable for scripting. */
export class LifecycleRefusal extends Error {
  constructor(message: string, readonly code: string, readonly details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'LifecycleRefusal'
  }
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return 'unknown'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`
}

function toDays(ms: number): number {
  return Math.max(0, Math.round((ms / DAY_MS) * 100) / 100)
}

function isRunning(job: JobRecord): boolean {
  return job.status === 'running'
}

function jobLogPath(config: ServerConfig, jobId: string): string {
  return path.join(config.dataDir, 'logs', 'jobs', `${jobId}.log`)
}

// ── Tree measurement ────────────────────────────────────────────────────────

export interface TreeUsage {
  bytes: number
  inodes: number
  /** True when the walk hit its entry or time budget; the numbers are then a lower bound. */
  truncated: boolean
}

/**
 * `du -sb`-equivalent walk: apparent size of every directory entry plus its inode, never
 * following symbolic links. Bounded by entry count and wall clock so a huge or hostile tree
 * cannot stall the control plane.
 */
export async function measureTreeUsage(
  root: string,
  budget: { maxEntries?: number; maxMs?: number } = {},
): Promise<TreeUsage> {
  const maxEntries = budget.maxEntries ?? 250_000
  const maxMs = budget.maxMs ?? 5_000
  const deadline = Date.now() + maxMs
  const usage: TreeUsage = { bytes: 0, inodes: 0, truncated: false }
  const stack: string[] = [root]
  let entries = 0

  while (stack.length > 0) {
    if (entries >= maxEntries || Date.now() > deadline) {
      usage.truncated = true
      break
    }
    const dir = stack.pop() as string
    let children: import('node:fs').Dirent[]
    try {
      children = await fs.readdir(dir, { withFileTypes: true })
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      // Missing parts are normal during cleanup; anything else means the total is unknown.
      if (code !== 'ENOENT') usage.truncated = true
      continue
    }
    for (const child of children) {
      entries += 1
      if (entries > maxEntries || Date.now() > deadline) {
        usage.truncated = true
        break
      }
      const full = path.join(dir, child.name)
      let stat: import('node:fs').Stats
      try {
        // lstat: a worker-writable checkout may contain symlinks pointing anywhere.
        stat = await fs.lstat(full)
      } catch {
        usage.truncated = true
        continue
      }
      usage.inodes += 1
      usage.bytes += stat.size
      if (stat.isSymbolicLink()) continue
      if (stat.isDirectory()) stack.push(full)
    }
  }
  return usage
}

// ── Usage listing ───────────────────────────────────────────────────────────

export interface WorkspaceJobUsage {
  total: number
  running: number
  /** Latest job start, or null when the workspace never ran a job. */
  lastStartedAt: number | null
  lastEndedAt: number | null
  /** Sum of the workspace's job log files that still exist. */
  logBytes: number
}

export interface WorkspaceUsage {
  id: string
  repository: string
  task: string
  branch: string
  assignedBranch?: string
  principal?: string
  createdAt: number
  updatedAt: number
  lastActivityAt: number
  idleDays: number
  ageDays: number
  /** `null` when Git status could not be read; treat it as dirty for destructive decisions. */
  dirty: boolean | null
  currentBranch: string | null
  headCommit: string | null
  baseCommit: string
  ahead: number | null
  behind: number | null
  bytes: number
  inodes: number
  usageTruncated: boolean
  checkoutPresent: boolean
  /** Set when the recorded checkout directory is not the canonical workspace path. */
  pathIssue?: string
  jobs: WorkspaceJobUsage
}

export interface WorkspaceUsageReport {
  generatedAt: number
  workspaceRoot: string
  workspaces: WorkspaceUsage[]
  workspaceCount: number
  totalBytes: number
  totalInodes: number
  /** Effective limit: `WORKSPACE_TOTAL_LIMIT_BYTES`, or the filesystem capacity when unset. */
  totalLimitBytes: number
  totalLimitSource: 'env' | 'filesystem' | 'unknown'
  filesystemFreeBytes: number | null
  overLimit: boolean
  usageTruncated: boolean
  limits: WorkspaceLifecycleLimits
}

export interface UsageOptions extends LifecycleContext {
  now?: number
  maxEntries?: number
  maxMs?: number
  concurrency?: number
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const index = next
      next += 1
      if (index >= items.length) return
      results[index] = await fn(items[index], index)
    }
  })
  await Promise.all(workers)
  return results
}

async function filesystemCapacity(dir: string): Promise<{ capacity: number | null; free: number | null }> {
  try {
    const stats = await fs.statfs(dir)
    const capacity = Number(stats.bsize) * Number(stats.blocks)
    const free = Number(stats.bsize) * Number(stats.bavail)
    return {
      capacity: Number.isFinite(capacity) ? capacity : null,
      free: Number.isFinite(free) ? free : null,
    }
  } catch {
    return { capacity: null, free: null }
  }
}

/** Canonical workspace directory for a record, or a path issue describing the deviation. */
function canonicalPaths(config: ServerConfig, record: WorkspaceRecord): {
  wsRoot: string
  checkout: string
  checkoutMatchesRecord: boolean
} {
  const wsRoot = path.join(config.workspaceDir, record.id)
  const checkout = path.join(wsRoot, 'checkout')
  return { wsRoot, checkout, checkoutMatchesRecord: path.resolve(record.checkoutDir) === path.resolve(checkout) }
}

async function jobUsageByWorkspace(
  config: ServerConfig,
  jobs: readonly JobRecord[],
): Promise<Map<string, WorkspaceJobUsage>> {
  const grouped = new Map<string, WorkspaceJobUsage>()
  await mapWithConcurrency(jobs, 8, async (job) => {
    let usage = grouped.get(job.workspaceId)
    if (!usage) {
      usage = { total: 0, running: 0, lastStartedAt: null, lastEndedAt: null, logBytes: 0 }
      grouped.set(job.workspaceId, usage)
    }
    usage.total += 1
    if (isRunning(job)) usage.running += 1
    usage.lastStartedAt = usage.lastStartedAt === null ? job.startedAt : Math.max(usage.lastStartedAt, job.startedAt)
    if (job.endedAt !== null) {
      usage.lastEndedAt = usage.lastEndedAt === null ? job.endedAt : Math.max(usage.lastEndedAt, job.endedAt)
    }
    if (!JOB_LOG_PATTERN.test(`${job.id}.log`)) return
    try {
      const stat = await fs.lstat(jobLogPath(config, job.id))
      if (stat.isFile() && !stat.isSymbolicLink()) usage.logBytes += stat.size
    } catch {
      // A missing log is normal after pruning.
    }
  })
  return grouped
}

/**
 * Per-workspace usage plus the aggregate totals consumed by the `workspace list` CLI and the
 * cleanup preview. Returns a report object whose `workspaces` array holds one row per
 * workspace, with `totalBytes`, `totalLimitBytes` and `workspaceCount` alongside it (an array
 * with extra properties would lose the totals when serialised to JSON).
 */
export async function listWorkspacesWithUsage(opts: UsageOptions): Promise<WorkspaceUsageReport> {
  const now = opts.now ?? Date.now()
  const limits = loadWorkspaceLifecycleLimits()
  const records = await opts.store.listWorkspaces()
  const jobs = await opts.store.listJobs()
  const jobsByWorkspace = await jobUsageByWorkspace(opts.config, jobs)

  const workspaces = await mapWithConcurrency(records, opts.concurrency ?? 4, async (record) => {
    const { wsRoot, checkout, checkoutMatchesRecord } = canonicalPaths(opts.config, record)
    const idValid = WORKSPACE_ID_PATTERN.test(record.id)

    let checkoutPresent = false
    let pathIssue: string | undefined
    try {
      const rootStat = await fs.lstat(wsRoot)
      if (rootStat.isSymbolicLink()) pathIssue = 'the workspace directory is a symbolic link'
      else if (!rootStat.isDirectory()) pathIssue = 'the workspace directory is not a directory'
      else {
        const checkoutStat = await fs.lstat(checkout)
        if (checkoutStat.isSymbolicLink()) pathIssue = 'the checkout directory is a symbolic link'
        else if (!checkoutStat.isDirectory()) pathIssue = 'the checkout is not a directory'
        else checkoutPresent = true
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') pathIssue = 'the workspace directory could not be inspected'
    }
    if (!idValid) pathIssue = pathIssue ?? 'the workspace id is not in the expected format'
    if (!checkoutMatchesRecord) pathIssue = pathIssue ?? 'the recorded checkout directory is not the canonical path'

    const tree = checkoutPresent
      ? await measureTreeUsage(wsRoot, { maxEntries: opts.maxEntries, maxMs: opts.maxMs })
      : { bytes: 0, inodes: 0, truncated: false }

    let dirty: boolean | null = null
    let currentBranch: string | null = null
    let headCommit: string | null = null
    let ahead: number | null = null
    let behind: number | null = null

    if (checkoutPresent && checkoutMatchesRecord) {
      const git = (args: string[]) => opts.workspaces.runWorkspaceGit(record, args, { maxOutputBytes: 64 * 1024, timeoutMs: 15_000 })
      const [statusRes, branchRes, headRes] = await Promise.all([
        git(['status', '--porcelain=v1', '--untracked-files=normal']),
        git(['rev-parse', '--abbrev-ref', 'HEAD']),
        git(['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}']),
      ])
      if (statusRes.code === 0) dirty = statusRes.stdout.trim().length > 0
      if (branchRes.code === 0) currentBranch = branchRes.stdout.trim() || null
      if (headRes.code === 0 && COMMIT_OID.test(headRes.stdout.trim())) headCommit = headRes.stdout.trim()
      if (headCommit !== null && COMMIT_OID.test(record.baseCommit)) {
        const counts = await git(['rev-list', '--left-right', '--count', `${record.baseCommit}...HEAD`])
        if (counts.code === 0) {
          const [left, right] = counts.stdout.trim().split(/\s+/)
          const parsedBehind = Number.parseInt(left, 10)
          const parsedAhead = Number.parseInt(right, 10)
          if (Number.isFinite(parsedBehind) && Number.isFinite(parsedAhead)) {
            behind = parsedBehind
            ahead = parsedAhead
          }
        }
      }
    }

    const jobUsage = jobsByWorkspace.get(record.id)
      ?? { total: 0, running: 0, lastStartedAt: null, lastEndedAt: null, logBytes: 0 }
    const lastActivityAt = Math.max(
      record.updatedAt,
      jobUsage.lastStartedAt ?? 0,
      jobUsage.lastEndedAt ?? 0,
    )

    const usage: WorkspaceUsage = {
      id: record.id,
      repository: record.repository,
      task: record.task,
      branch: record.branch,
      assignedBranch: record.assignedBranch,
      principal: record.principal,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      lastActivityAt,
      idleDays: toDays(now - lastActivityAt),
      ageDays: toDays(now - record.createdAt),
      dirty,
      currentBranch,
      headCommit,
      baseCommit: record.baseCommit,
      ahead,
      behind,
      bytes: tree.bytes,
      inodes: tree.inodes,
      usageTruncated: tree.truncated,
      checkoutPresent,
      pathIssue,
      jobs: jobUsage,
    }
    return usage
  })

  const totalBytes = workspaces.reduce((sum, ws) => sum + ws.bytes, 0)
  const filesystem = await filesystemCapacity(opts.config.workspaceDir)
  const configured = limits.totalLimitBytes
  const totalLimitBytes = configured > 0 ? configured : (filesystem.capacity ?? 0)

  return {
    generatedAt: now,
    workspaceRoot: opts.config.workspaceDir,
    workspaces,
    workspaceCount: workspaces.length,
    totalBytes,
    totalInodes: workspaces.reduce((sum, ws) => sum + ws.inodes, 0),
    totalLimitBytes,
    totalLimitSource: configured > 0 ? 'env' : (filesystem.capacity === null ? 'unknown' : 'filesystem'),
    filesystemFreeBytes: filesystem.free,
    overLimit: totalLimitBytes > 0 && totalBytes > totalLimitBytes,
    usageTruncated: workspaces.some(ws => ws.usageTruncated),
    limits,
  }
}

// ── Job log planning (shared by preview, purge and prune) ────────────────────

interface JobLogEntry {
  job: JobRecord
  path: string
  bytes: number
  mtimeMs: number
  ageDays: number
}

async function scanJobLogs(opts: LifecycleContext, now: number): Promise<JobLogEntry[]> {
  const jobs = await opts.store.listJobs()
  const entries: JobLogEntry[] = []
  await mapWithConcurrency(jobs, 8, async (job) => {
    if (!JOB_LOG_PATTERN.test(`${job.id}.log`)) return
    const logPath = jobLogPath(opts.config, job.id)
    try {
      const stat = await fs.lstat(logPath)
      if (!stat.isFile() || stat.isSymbolicLink()) return
      entries.push({
        job,
        path: logPath,
        bytes: stat.size,
        mtimeMs: stat.mtimeMs,
        ageDays: toDays(now - stat.mtimeMs),
      })
    } catch {
      // Already pruned or never created.
    }
  })
  return entries.sort((a, b) => a.mtimeMs - b.mtimeMs)
}

interface PlannedLog {
  entry: JobLogEntry
  reasons: string[]
}

function planJobLogs(
  entries: readonly JobLogEntry[],
  now: number,
  maxAgeDays: number,
  maxTotalBytes: number,
): { planned: PlannedLog[]; skippedRunning: number; totalBytes: number } {
  const planned = new Map<string, PlannedLog>()
  let skippedRunning = 0
  let totalBytes = 0
  for (const entry of entries) totalBytes += entry.bytes

  const add = (entry: JobLogEntry, reason: string): void => {
    const existing = planned.get(entry.job.id)
    if (existing) {
      if (!existing.reasons.includes(reason)) existing.reasons.push(reason)
      return
    }
    planned.set(entry.job.id, { entry, reasons: [reason] })
  }

  const ageThresholdMs = maxAgeDays > 0 ? maxAgeDays * DAY_MS : 0
  for (const entry of entries) {
    if (isRunning(entry.job)) {
      skippedRunning += 1
      continue
    }
    if (ageThresholdMs > 0 && now - entry.mtimeMs > ageThresholdMs) {
      add(entry, `log is older than ${maxAgeDays} days`)
    }
  }

  if (maxTotalBytes > 0) {
    let projected = totalBytes
    for (const entry of entries) {
      if (projected <= maxTotalBytes) break
      if (isRunning(entry.job)) continue
      add(entry, `job log total exceeds the ${formatBytes(maxTotalBytes)} cap`)
      projected -= entry.bytes
    }
  }

  return { planned: [...planned.values()], skippedRunning, totalBytes }
}

// ── Cleanup preview ─────────────────────────────────────────────────────────

export type PublishedResolver = (
  record: WorkspaceRecord,
  headCommit: string,
) => Promise<{ contained: boolean; tip: string | null }>

export interface CleanupOptions extends LifecycleContext {
  now?: number
  force?: boolean
  maxAgeDays?: number
  maxCount?: number
  totalLimitBytes?: number
  maxEntries?: number
  maxMs?: number
  resolvePublished?: PublishedResolver
}

export interface CleanupWorkspaceCandidate {
  id: string
  repository: string
  task: string
  branch: string
  principal?: string
  createdAt: number
  updatedAt: number
  lastActivityAt: number
  idleDays: number
  bytes: number
  inodes: number
  dirty: boolean | null
  publishable: boolean
  headCommit: string | null
  publishedTip: string | null
  runningJobs: number
  jobLogBytes: number
  reasons: string[]
}

export interface CleanupJobCandidate {
  jobId: string
  workspaceId: string
  status: JobStatus
  logPath: string
  bytes: number
  ageDays: number
  reasons: string[]
}

export interface CleanupExcluded {
  id: string
  reasons: string[]
}

export interface CleanupPlan {
  generatedAt: number
  workspaceRoot: string
  force: boolean
  limits: WorkspaceLifecycleLimits
  effective: { maxAgeDays: number; maxCount: number; totalLimitBytes: number }
  workspaceCount: number
  totalBytes: number
  totalLimitBytes: number
  overLimitBytes: number
  overCount: number
  workspaces: CleanupWorkspaceCandidate[]
  jobs: CleanupJobCandidate[]
  excluded: CleanupExcluded[]
  reclaimableWorkspaceBytes: number
  reclaimableJobLogBytes: number
  reclaimableBytes: number
  skippedRunningJobs: number
}

async function defaultPublishedResolver(
  workspaces: WorkspaceManager,
  record: WorkspaceRecord,
  headCommit: string,
): Promise<{ contained: boolean; tip: string | null }> {
  return workspaces.isCommitPublished(record, headCommit)
}

/**
 * Previews which workspaces and job logs may be removed.
 *
 * A workspace is only ever a candidate when no job is running and, unless `force` is set, when
 * its working tree is clean and every commit at HEAD is contained in the published tip of the
 * assigned branch. Anything that cannot be verified (Git unreadable, remote unreachable) is
 * treated as unpublished, so the safe answer is to keep it.
 */
export async function cleanupPreview(opts: CleanupOptions): Promise<CleanupPlan> {
  const now = opts.now ?? Date.now()
  const force = opts.force === true
  const usage = await listWorkspacesWithUsage({
    config: opts.config,
    store: opts.store,
    workspaces: opts.workspaces,
    now,
    maxEntries: opts.maxEntries,
    maxMs: opts.maxMs,
  })
  const limits = usage.limits
  const maxAgeDays = opts.maxAgeDays ?? limits.workspaceMaxAgeDays
  const maxCount = opts.maxCount ?? limits.maxCount
  const totalLimitBytes = opts.totalLimitBytes ?? usage.totalLimitBytes

  const records = new Map<string, WorkspaceRecord>()
  for (const record of await opts.store.listWorkspaces()) records.set(record.id, record)

  const byIdle = [...usage.workspaces].sort((a, b) => a.lastActivityAt - b.lastActivityAt)
  const reasons = new Map<string, string[]>()
  const addReason = (id: string, reason: string): void => {
    const list = reasons.get(id)
    if (!list) reasons.set(id, [reason])
    else if (!list.includes(reason)) list.push(reason)
  }

  if (maxCount > 0 && usage.workspaceCount > maxCount) {
    let excess = usage.workspaceCount - maxCount
    for (const ws of byIdle) {
      if (excess <= 0) break
      if (ws.jobs.running > 0) continue
      addReason(ws.id, `workspace count ${usage.workspaceCount} exceeds WORKSPACE_MAX_COUNT=${maxCount}`)
      excess -= 1
    }
  }

  const overLimitBytes = totalLimitBytes > 0 ? Math.max(0, usage.totalBytes - totalLimitBytes) : 0
  if (overLimitBytes > 0) {
    let projected = usage.totalBytes
    for (const ws of byIdle) {
      if (projected <= totalLimitBytes) break
      if (ws.jobs.running > 0) continue
      addReason(ws.id,
        `total usage ${formatBytes(usage.totalBytes)} exceeds the ${formatBytes(totalLimitBytes)} limit`)
      projected -= ws.bytes
    }
  }

  if (maxAgeDays > 0) {
    for (const ws of usage.workspaces) {
      if (ws.idleDays >= maxAgeDays) addReason(ws.id, `idle for ${ws.idleDays} days (threshold ${maxAgeDays})`)
    }
  }

  const resolvePublished = opts.resolvePublished
    ?? ((record, head) => defaultPublishedResolver(opts.workspaces, record, head))

  const candidates: CleanupWorkspaceCandidate[] = []
  const excluded: CleanupExcluded[] = []

  for (const ws of usage.workspaces) {
    const planned = reasons.get(ws.id)
    if (!planned) continue
    const record = records.get(ws.id)
    if (!record) continue

    if (ws.jobs.running > 0) {
      excluded.push({ id: ws.id, reasons: [`${ws.jobs.running} job(s) are still running`] })
      continue
    }
    if (ws.pathIssue) {
      excluded.push({ id: ws.id, reasons: [ws.pathIssue] })
      continue
    }

    const blockers: string[] = []
    if (ws.checkoutPresent && ws.dirty === null) blockers.push('the working tree state could not be read')
    else if (ws.checkoutPresent && ws.dirty === true) blockers.push('the working tree has uncommitted or untracked changes')

    let publishable = true
    let publishedTip: string | null = null
    if (ws.checkoutPresent && ws.headCommit !== null) {
      if (ws.headCommit === record.baseCommit) {
        publishable = true
      } else {
        try {
          const state = await resolvePublished(record, ws.headCommit)
          publishedTip = state.tip
          publishable = state.contained
        } catch {
          publishable = false
        }
        if (!publishable) blockers.push('HEAD has commits that are not on the published branch')
      }
    }

    if (blockers.length > 0 && !force) {
      excluded.push({ id: ws.id, reasons: blockers })
      continue
    }

    candidates.push({
      id: ws.id,
      repository: ws.repository,
      task: ws.task,
      branch: ws.branch,
      principal: ws.principal,
      createdAt: ws.createdAt,
      updatedAt: ws.updatedAt,
      lastActivityAt: ws.lastActivityAt,
      idleDays: ws.idleDays,
      bytes: ws.bytes,
      inodes: ws.inodes,
      dirty: ws.dirty,
      publishable,
      headCommit: ws.headCommit,
      publishedTip,
      runningJobs: ws.jobs.running,
      jobLogBytes: ws.jobs.logBytes,
      reasons: force ? [...planned, 'forced', ...blockers.map(blocker => `forced past: ${blocker}`)] : planned,
    })
  }

  const logEntries = await scanJobLogs(opts, now)
  const logPlan = planJobLogs(logEntries, now, limits.jobLogMaxAgeDays, limits.jobLogMaxTotalBytes)
  const jobCandidates: CleanupJobCandidate[] = logPlan.planned.map(({ entry, reasons: logReasons }) => ({
    jobId: entry.job.id,
    workspaceId: entry.job.workspaceId,
    status: entry.job.status,
    logPath: entry.path,
    bytes: entry.bytes,
    ageDays: entry.ageDays,
    reasons: logReasons,
  }))

  const purgedWorkspaceIds = new Set(candidates.map(ws => ws.id))
  const reclaimableWorkspaceBytes = candidates.reduce((sum, ws) => sum + ws.bytes, 0)
  const reclaimableJobLogBytes = jobCandidates.reduce((sum, job) => sum + job.bytes, 0)
  const reclaimableBytes = reclaimableWorkspaceBytes
    + jobCandidates.filter(job => !purgedWorkspaceIds.has(job.workspaceId)).reduce((sum, job) => sum + job.bytes, 0)

  return {
    generatedAt: now,
    workspaceRoot: opts.config.workspaceDir,
    force,
    limits,
    effective: { maxAgeDays, maxCount, totalLimitBytes },
    workspaceCount: usage.workspaceCount,
    totalBytes: usage.totalBytes,
    totalLimitBytes,
    overLimitBytes,
    overCount: maxCount > 0 ? Math.max(0, usage.workspaceCount - maxCount) : 0,
    workspaces: candidates,
    jobs: jobCandidates,
    excluded,
    reclaimableWorkspaceBytes,
    reclaimableJobLogBytes,
    reclaimableBytes,
    skippedRunningJobs: logPlan.skippedRunning,
  }
}

// ── Verified paths and purge ────────────────────────────────────────────────

interface VerifiedWorkspacePath {
  rootReal: string
  wsRoot: string
  checkout: string
  exists: boolean
  checkoutExists: boolean
}

async function verifyWorkspacePath(config: ServerConfig, id: string): Promise<VerifiedWorkspacePath> {
  if (!WORKSPACE_ID_PATTERN.test(id)) {
    throw new LifecycleRefusal(`Refusing to touch "${id}": not a valid workspace id.`, 'invalid_id')
  }
  let rootReal: string
  try {
    rootReal = await fs.realpath(config.workspaceDir)
  } catch {
    throw new LifecycleRefusal(
      `Refusing to touch "${id}": the workspace root "${config.workspaceDir}" does not exist.`,
      'workspace_root_missing',
    )
  }
  const wsRoot = path.join(rootReal, id)
  const checkout = path.join(wsRoot, 'checkout')

  const verifyDirectory = async (target: string, label: string): Promise<boolean> => {
    let stat: import('node:fs').Stats
    try {
      stat = await fs.lstat(target)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw new LifecycleRefusal(`Refusing to touch "${id}": ${label} could not be inspected.`, 'inspect_failed')
    }
    if (stat.isSymbolicLink()) {
      throw new LifecycleRefusal(`Refusing to touch "${id}": ${label} is a symbolic link.`, 'symlink_refused')
    }
    if (!stat.isDirectory()) {
      throw new LifecycleRefusal(`Refusing to touch "${id}": ${label} is not a directory.`, 'not_a_directory')
    }
    const real = await fs.realpath(target).catch(() => '')
    if (real !== target) {
      throw new LifecycleRefusal(
        `Refusing to touch "${id}": ${label} does not resolve to the expected path.`,
        'path_escape',
      )
    }
    return true
  }

  const exists = await verifyDirectory(wsRoot, 'the workspace directory')
  const checkoutExists = exists ? await verifyDirectory(checkout, 'the checkout directory') : false
  return { rootReal, wsRoot, checkout, exists, checkoutExists }
}

export interface PurgeOptions extends LifecycleContext {
  force?: boolean
  dryRun?: boolean
  now?: number
  principal?: string
  resolvePublished?: PublishedResolver
  timeoutMs?: number
}

export interface PurgeResult {
  id: string
  purged: boolean
  dryRun: boolean
  force: boolean
  repository: string
  task: string
  branch: string
  principal?: string
  workspaceBytes: number
  jobLogBytes: number
  bytesFreed: number
  jobLogsRemoved: number
  jobRecordsRemoved: number
  stateRecordRemoved: boolean
  blockers: string[]
  warnings: string[]
}

async function loadRecord(opts: LifecycleContext, id: string, principal?: string): Promise<WorkspaceRecord> {
  if (!WORKSPACE_ID_PATTERN.test(id)) {
    throw new LifecycleRefusal(`Refusing to touch "${id}": not a valid workspace id.`, 'invalid_id')
  }
  const record = await opts.store.getWorkspace(id)
  if (!record) throw new LifecycleRefusal(`Workspace "${id}" not found.`, 'not_found')
  if (principal !== undefined && record.principal !== principal) {
    throw new LifecycleRefusal(`Workspace "${id}" not found.`, 'not_found')
  }
  return record
}

/**
 * Removes one workspace: its checkout, its parent workspace directory, its state record and
 * its job logs. Refuses to run when a job is still running, the tree is dirty or HEAD is not
 * on the published branch, unless `force` is set. `dryRun` performs the same checks and
 * reports what would happen without deleting anything.
 */
export async function purgeWorkspace(id: string, opts: PurgeOptions): Promise<PurgeResult> {
  const record = await loadRecord(opts, id, opts.principal)
  const force = opts.force === true
  const dryRun = opts.dryRun === true
  const canonical = canonicalPaths(opts.config, record)
  if (!canonical.checkoutMatchesRecord && !force) {
    throw new LifecycleRefusal(
      `Refusing to purge "${id}": the recorded checkout directory is not "${canonical.checkout}".`,
      'path_mismatch',
    )
  }

  // Exclude any in-process reader/writer (job, publish, sync) before touching the filesystem.
  const lease = opts.workspaces.tryAcquireWorkspaceWriteLease(id)
  if (!lease) {
    throw new LifecycleRefusal(
      `Workspace "${id}" has an active operation; retry after it completes.`,
      'busy',
      { ...opts.workspaces.workspaceLeaseInfo(id) },
    )
  }

  try {
    const verified = await verifyWorkspacePath(opts.config, id)
    const jobs = (await opts.store.listJobs(id))
    const runningJobs = jobs.filter(isRunning)
    const warnings: string[] = []
    const blockers: string[] = []

    if (runningJobs.length > 0) {
      const reason = `${runningJobs.length} job(s) are still running`
      if (force) warnings.push(`${reason}; the workspace was removed while the job process still writes to its log`)
      else blockers.push(reason)
    }

    let dirty: boolean | null = null
    let headCommit: string | null = null
    if (verified.checkoutExists) {
      const statusRes = await opts.workspaces.runWorkspaceGit(record, ['status', '--porcelain=v1', '--untracked-files=normal'])
      dirty = statusRes.code === 0 ? statusRes.stdout.trim().length > 0 : null
      const headRes = await opts.workspaces.runWorkspaceGit(record, ['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}'])
      if (headRes.code === 0 && COMMIT_OID.test(headRes.stdout.trim())) headCommit = headRes.stdout.trim()

      if (dirty === null) blockers.push('the working tree state could not be read')
      else if (dirty) blockers.push('the working tree has uncommitted or untracked changes')

      if (headCommit !== null && headCommit !== record.baseCommit) {
        const resolvePublished = opts.resolvePublished
          ?? ((ws: WorkspaceRecord, head: string) => opts.workspaces.isCommitPublished(ws, head))
        let contained = false
        try {
          contained = (await resolvePublished(record, headCommit)).contained
        } catch {
          contained = false
        }
        if (!contained) blockers.push('HEAD has commits that are not on the published branch')
      }
    }

    const workspaceBytes = verified.exists
      ? (await measureTreeUsage(verified.wsRoot, { maxEntries: 500_000, maxMs: 10_000 })).bytes
      : 0
    const logTargets = jobs
      .filter(job => JOB_LOG_PATTERN.test(`${job.id}.log`))
      .map(job => ({ job, logPath: jobLogPath(opts.config, job.id) }))
    // Only canonical log paths are touched: the name is derived from the job id and the
    // directory must be the configured job log directory itself.
    const logsDir = path.resolve(path.join(opts.config.dataDir, 'logs', 'jobs'))
    const removableLogs = (await Promise.all(logTargets.map(async (target) => {
      if (path.resolve(path.dirname(target.logPath)) !== logsDir) return null
      try {
        const stat = await fs.lstat(target.logPath)
        if (!stat.isFile() || stat.isSymbolicLink()) return null
        return { ...target, bytes: stat.size }
      } catch {
        return null
      }
    }))).filter((entry): entry is { job: JobRecord; logPath: string; bytes: number } => entry !== null)

    const jobLogBytes = removableLogs.reduce((sum, entry) => sum + entry.bytes, 0)

    if (blockers.length > 0 && !force) {
      if (dryRun) {
        return {
          id, purged: false, dryRun, force, repository: record.repository, task: record.task, branch: record.branch,
          principal: record.principal, workspaceBytes, jobLogBytes, bytesFreed: workspaceBytes + jobLogBytes,
          jobLogsRemoved: removableLogs.length, jobRecordsRemoved: jobs.length,
          stateRecordRemoved: false, blockers, warnings,
        }
      }
      throw new LifecycleRefusal(
        `Refusing to purge workspace "${id}": ${blockers.join('; ')}. Re-run with force to override.`,
        'refused',
        { blockers },
      )
    }

    if (dryRun) {
      return {
        id, purged: false, dryRun, force, repository: record.repository, task: record.task, branch: record.branch,
        principal: record.principal,
        workspaceBytes,
        jobLogBytes,
        bytesFreed: workspaceBytes + jobLogBytes,
        jobLogsRemoved: removableLogs.length,
        jobRecordsRemoved: jobs.length,
        stateRecordRemoved: false,
        blockers: [],
        warnings,
      }
    }

    if (verified.exists) await fs.rm(verified.wsRoot, { recursive: true, force: false })
    let freedLogBytes = 0
    let jobLogsRemoved = 0
    for (const entry of removableLogs) {
      try {
        await fs.rm(entry.logPath, { force: false })
        freedLogBytes += entry.bytes
        jobLogsRemoved += 1
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      }
    }
    const jobRecordsRemoved = await opts.store.deleteJobs(jobs.map(job => job.id))
    const stateRecordRemoved = await opts.store.deleteWorkspace(id)

    return {
      id, purged: true, dryRun: false, force, repository: record.repository, task: record.task, branch: record.branch,
      principal: record.principal,
      workspaceBytes,
      jobLogBytes: freedLogBytes,
      bytesFreed: workspaceBytes + freedLogBytes,
      jobLogsRemoved,
      jobRecordsRemoved,
      stateRecordRemoved,
      blockers: [],
      warnings,
    }
  } finally {
    lease.release()
  }
}

// ── Job log pruning and orphan cleanup ─────────────────────────────────────

export interface PruneJobLogsOptions extends LifecycleContext {
  /** `JOB_LOG_MAX_AGE_DAYS` when omitted. 0 disables the age rule. */
  maxAgeDays?: number
  /** `JOB_LOG_MAX_TOTAL_BYTES` when omitted. 0 disables the size cap. */
  maxTotalBytes?: number
  now?: number
  dryRun?: boolean
}

export interface PruneJobLogsResult {
  dryRun: boolean
  maxAgeDays: number
  maxTotalBytes: number
  scannedJobLogs: number
  totalJobLogBytes: number
  removedJobLogs: Array<{ jobId: string; path: string; bytes: number; reasons: string[] }>
  skippedRunningJobLogs: number
  removedWorkspaceDirs: Array<{ path: string; bytes: number; inodes: number; reason: string }>
  freedBytes: number
  remainingJobLogBytes: number
}

/**
 * Deletes job log files beyond the age or total-size budget and removes failed-creation
 * residue: workspace directories without a state record and leftover `.probe-*` directories.
 * A log belonging to a running job is never deleted. Only canonical log paths and
 * pattern-matching directories directly under the workspace root are touched.
 */
export async function pruneJobLogs(opts: PruneJobLogsOptions): Promise<PruneJobLogsResult> {
  const now = opts.now ?? Date.now()
  const limits = loadWorkspaceLifecycleLimits()
  const maxAgeDays = opts.maxAgeDays ?? limits.jobLogMaxAgeDays
  const maxTotalBytes = opts.maxTotalBytes ?? limits.jobLogMaxTotalBytes
  const dryRun = opts.dryRun === true

  const entries = await scanJobLogs(opts, now)
  const plan = planJobLogs(entries, now, maxAgeDays, maxTotalBytes)

  let freedBytes = 0
  const removedJobLogs: PruneJobLogsResult['removedJobLogs'] = []
  for (const { entry, reasons } of plan.planned) {
    if (!dryRun) {
      try {
        await fs.rm(entry.path, { force: false })
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
        continue
      }
    }
    freedBytes += entry.bytes
    removedJobLogs.push({ jobId: entry.job.id, path: entry.path, bytes: entry.bytes, reasons })
  }

  // Orphaned workspace directories (failed creation or crashed purge) and sandbox probes.
  const removedWorkspaceDirs: PruneJobLogsResult['removedWorkspaceDirs'] = []
  let workspaceRootReal: string | null = null
  try {
    workspaceRootReal = await fs.realpath(opts.config.workspaceDir)
  } catch {
    workspaceRootReal = null
  }
  if (workspaceRootReal !== null) {
    const known = new Set((await opts.store.listWorkspaces()).map(record => record.id))
    let children: import('node:fs').Dirent[] = []
    try {
      children = await fs.readdir(workspaceRootReal, { withFileTypes: true })
    } catch {
      children = []
    }
    for (const child of children) {
      const name = child.name
      let reason: string | null = null
      if (PROBE_DIR_PATTERN.test(name)) reason = 'leftover sandbox probe directory'
      else if (WORKSPACE_ID_PATTERN.test(name) && !known.has(name)) reason = 'workspace directory without a state record'
      if (reason === null || !child.isDirectory()) continue

      const target = path.join(workspaceRootReal, name)
      let stat: import('node:fs').Stats
      try {
        stat = await fs.lstat(target)
      } catch {
        continue
      }
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue
      if ((await fs.realpath(target).catch(() => '')) !== target) continue

      const tree = await measureTreeUsage(target, { maxEntries: 250_000, maxMs: 5_000 })
      if (!dryRun) {
        try {
          await fs.rm(target, { recursive: true, force: false })
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
          continue
        }
      }
      freedBytes += tree.bytes
      removedWorkspaceDirs.push({ path: target, bytes: tree.bytes, inodes: tree.inodes, reason })
    }
  }

  const remaining = dryRun
    ? plan.totalBytes - removedJobLogs.reduce((sum, log) => sum + log.bytes, 0)
    : (await scanJobLogs(opts, now)).reduce((sum, entry) => sum + entry.bytes, 0)

  return {
    dryRun,
    maxAgeDays,
    maxTotalBytes,
    scannedJobLogs: entries.length,
    totalJobLogBytes: plan.totalBytes,
    removedJobLogs,
    skippedRunningJobLogs: plan.skippedRunning,
    removedWorkspaceDirs,
    freedBytes,
    remainingJobLogBytes: remaining,
  }
}

// ── Fast-forward sync ──────────────────────────────────────────────────────

export interface SyncWorkspaceOptions extends LifecycleContext {
  id: string
  principal?: string
  timeoutMs?: number
}

export interface SyncWorkspaceResult {
  workspaceId: string
  updated: boolean
  /** `updated`, `up_to_date` (no error) or `refused` (a precondition failed). */
  status: 'updated' | 'up_to_date' | 'refused'
  reason?: string
  branch: string
  previousHead: string | null
  headCommit: string | null
  publishedTip: string | null
}

/**
 * Fast-forwards a workspace checkout to the published assigned branch. Refuses (with a
 * reason) when the tree is dirty, the checkout is on another branch, HEAD is not contained in
 * the published tip, or the remote cannot be verified. Never resets, rebases or forces.
 */
export async function syncWorkspace(opts: SyncWorkspaceOptions): Promise<SyncWorkspaceResult> {
  const record = await loadRecord(opts, opts.id, opts.principal)
  const timeoutMs = opts.timeoutMs ?? 120_000
  return opts.workspaces.withWorkspaceLease(record.id, 'write', async () => {
    const headRes = await opts.workspaces.runWorkspaceGit(record, ['rev-parse', 'HEAD'])
      .catch(() => null)
    const previousHead = headRes && headRes.code === 0 && COMMIT_OID.test(headRes.stdout.trim())
      ? headRes.stdout.trim()
      : null
    const result = await opts.workspaces.syncAssignedBranch(record, { timeoutMs })
    if (result.updated) {
      await opts.store.saveWorkspace({ ...record, updatedAt: Date.now() })
    }
    return {
      workspaceId: record.id,
      updated: result.updated,
      status: result.updated ? 'updated' : result.upToDate ? 'up_to_date' : 'refused',
      reason: result.reason,
      branch: result.branch,
      previousHead,
      headCommit: result.headCommit,
      publishedTip: result.remoteTip,
    }
  }, { timeoutMs })
}

// ── CLI ────────────────────────────────────────────────────────────────────

export const WORKSPACE_CLI_USAGE = [
  'usage:',
  '  node dist/src/index.js workspace list [--json]',
  '  node dist/src/index.js workspace clean [--json] [--yes] [--force]',
  '  node dist/src/index.js workspace purge <workspace-id> [--json] [--yes] [--force]',
  '  node dist/src/index.js workspace sync <workspace-id> [--json]',
  '  node dist/src/index.js workspace prune-logs [--json] [--yes]',
  '',
  'JSON goes to stdout; human-readable lines go to stderr.',
  'Destructive subcommands (clean, purge, prune-logs) preview without --yes.',
].join('\n')

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

function writeHuman(lines: readonly string[]): void {
  for (const line of lines) process.stderr.write(`${line}\n`)
}

function usageLines(report: WorkspaceUsageReport): string[] {
  const lines = [
    `workspaces: ${report.workspaceCount}  usage: ${formatBytes(report.totalBytes)} of ${formatBytes(report.totalLimitBytes)} (${report.totalLimitSource})`,
  ]
  for (const ws of report.workspaces) {
    const dirty = ws.dirty === null ? 'unknown' : ws.dirty ? 'dirty' : 'clean'
    lines.push(
      `  ${ws.id}  ${ws.repository}  ${ws.branch}  ${formatBytes(ws.bytes)}  ${dirty}  ` +
      `ahead/behind ${ws.ahead ?? '?'}/${ws.behind ?? '?'}  idle ${ws.idleDays}d  jobs ${ws.jobs.running}/${ws.jobs.total}`,
    )
  }
  return lines
}

/**
 * `workspace` subcommand: control-plane maintenance for the service host. Safe by default —
 * `clean`, `purge` and `prune-logs` only preview until `--yes` is passed.
 *
 * Exit codes: 0 success or preview, 1 refusal/error, 2 usage error.
 */
export async function runWorkspaceCommand(argv: readonly string[]): Promise<number> {
  const args = [...argv]
  const flags = new Set(args.filter(arg => arg.startsWith('--')))
  const positional = args.filter(arg => !arg.startsWith('--'))
  const subcommand = positional[0]
  const rest = positional.slice(1)

  if (!subcommand || subcommand === 'help' || flags.has('--help')) {
    writeHuman([WORKSPACE_CLI_USAGE])
    return subcommand ? 0 : 2
  }

  const json = flags.has('--json')
  const yes = flags.has('--yes')
  const force = flags.has('--force')

  try {
    const config = loadConfig()
    const store = new StateStore(config.dataDir)
    const workspaces = new WorkspaceManager(config, store)
    const context: LifecycleContext = { config, store, workspaces }

    switch (subcommand) {
      case 'list': {
        const report = await listWorkspacesWithUsage(context)
        writeJson(report)
        if (!json) writeHuman(usageLines(report))
        return 0
      }
      case 'clean': {
        const plan = await cleanupPreview({ ...context, force })
        if (!yes) {
          writeJson({ applied: false, dryRun: true, plan })
          if (!json) {
            writeHuman([
              `clean preview: ${plan.workspaces.length} workspace(s), ${plan.jobs.length} job log(s), ` +
              `reclaimable ${formatBytes(plan.reclaimableBytes)}`,
              ...plan.workspaces.map(ws => `  purge ${ws.id}  ${formatBytes(ws.bytes)}  (${ws.reasons.join('; ')})`),
              ...plan.jobs.map(job => `  prune ${job.jobId}.log  ${formatBytes(job.bytes)}  (${job.reasons.join('; ')})`),
              ...plan.excluded.map(item => `  keep ${item.id}  (${item.reasons.join('; ')})`),
              'nothing was deleted; re-run with --yes to apply',
            ])
          }
          return 0
        }
        const purged: Array<PurgeResult | { id: string; error: string; code: string }> = []
        let failed = false
        for (const candidate of plan.workspaces) {
          try {
            purged.push(await purgeWorkspace(candidate.id, { ...context, force }))
          } catch (err) {
            failed = true
            purged.push({
              id: candidate.id,
              error: err instanceof Error ? err.message : String(err),
              code: err instanceof LifecycleRefusal ? err.code : 'error',
            })
          }
        }
        const pruned = await pruneJobLogs({ ...context, dryRun: false })
        const freedBytes = purged.reduce((sum, entry) => sum + ('bytesFreed' in entry ? entry.bytesFreed : 0), 0) + pruned.freedBytes
        writeJson({ applied: true, dryRun: false, freedBytes, plan, purged, pruned })
        if (!json) {
          writeHuman([
            `cleaned ${purged.filter(entry => 'purged' in entry && entry.purged).length} workspace(s), ` +
            `${pruned.removedJobLogs.length} job log(s), freed ${formatBytes(freedBytes)}`,
          ])
        }
        return failed ? 1 : 0
      }
      case 'purge': {
        const id = rest[0]
        if (!id) {
          writeHuman([`workspace purge requires a workspace id`, WORKSPACE_CLI_USAGE])
          return 2
        }
        const result = await purgeWorkspace(id, { ...context, force, dryRun: !yes })
        writeJson(result)
        if (!json) {
          if (result.dryRun) {
            writeHuman([
              `purge preview for ${id}: would free ${formatBytes(result.bytesFreed)}`,
              ...(result.blockers.length > 0
                ? [`would refuse: ${result.blockers.join('; ')}`, 'use --force to override']
                : []),
              'nothing was deleted; re-run with --yes to apply',
            ])
          } else {
            writeHuman([`purged ${id}: freed ${formatBytes(result.bytesFreed)}`])
          }
        }
        return 0
      }
      case 'sync': {
        const id = rest[0]
        if (!id) {
          writeHuman([`workspace sync requires a workspace id`, WORKSPACE_CLI_USAGE])
          return 2
        }
        const result = await syncWorkspace({ ...context, id })
        writeJson(result)
        if (!json) {
          writeHuman([
            result.updated
              ? `synced ${id} to ${result.publishedTip}`
              : `not updated: ${result.reason ?? 'unknown reason'}`,
          ])
        }
        return result.status === 'refused' ? 1 : 0
      }
      case 'prune-logs': {
        const result = await pruneJobLogs({ ...context, dryRun: !yes })
        writeJson(result)
        if (!json) {
          writeHuman([
            `${result.dryRun ? 'prune-logs preview' : 'pruned'}: ${result.removedJobLogs.length} job log(s), ` +
            `${result.removedWorkspaceDirs.length} orphan directory(ies), freed ${formatBytes(result.freedBytes)}` +
            (result.dryRun ? ' (nothing was deleted; re-run with --yes to apply)' : ''),
          ])
        }
        return 0
      }
      default:
        writeHuman([`unknown workspace subcommand "${subcommand}"`, WORKSPACE_CLI_USAGE])
        return 2
    }
  } catch (err) {
    const code = err instanceof LifecycleRefusal ? err.code : 'error'
    const message = err instanceof Error ? err.message : String(err)
    writeJson({ ok: false, subcommand, code, error: message })
    writeHuman([`error: ${message}`])
    return 1
  }
}
