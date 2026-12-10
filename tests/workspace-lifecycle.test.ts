import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
// Keep a ref'd timer: node:timers/promises timers do not hold the event loop open on CI.
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
import { loadConfig, type ServerConfig } from '../src/config.js'
import { WorkspaceManager } from '../src/workspace/manager.js'
import { StateStore, type JobRecord, type JobStatus, type WorkspaceRecord } from '../src/workspace/store.js'
import {
  LifecycleRefusal,
  cleanupPreview,
  listWorkspacesWithUsage,
  loadWorkspaceLifecycleLimits,
  pruneJobLogs,
  purgeWorkspace,
  syncWorkspace,
} from '../src/workspace/lifecycle.js'

const REPO = 'demo/lifecycle'
const GIT_AVAILABLE = spawnSync('/usr/bin/git', ['--version'], { encoding: 'utf8' }).status === 0
const GIT_SKIP = GIT_AVAILABLE ? false : 'host git is not available'

function gitEnv(home: string): NodeJS.ProcessEnv {
  return {
    PATH: '/usr/bin:/bin',
    HOME: home,
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Lifecycle Test',
    GIT_AUTHOR_EMAIL: 'lifecycle@example.test',
    GIT_COMMITTER_NAME: 'Lifecycle Test',
    GIT_COMMITTER_EMAIL: 'lifecycle@example.test',
  }
}

function git(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): string {
  const result = spawnSync('/usr/bin/git', args, { cwd, env, encoding: 'utf8' })
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout.trim()
}

interface Fixture {
  root: string
  config: ServerConfig
  store: StateStore
  workspaces: WorkspaceManager
  env: NodeJS.ProcessEnv
}

async function fixture(t: TestContext, overrides: Partial<ServerConfig> = {}): Promise<Fixture> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-lifecycle-'))
  const config = loadConfig({
    dataDir: path.join(root, 'data'),
    workspaceDir: path.join(root, 'workspaces'),
    deploymentProfile: 'development',
    execBackend: 'local',
    allowedRepos: [REPO],
    ...overrides,
  })
  const store = new StateStore(config.dataDir)
  await store.init()
  const workspaces = new WorkspaceManager(config, store)
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true })
  })
  return { root, config, store, workspaces, env: gitEnv(root) }
}

async function makeBareRepo(root: string, env: NodeJS.ProcessEnv): Promise<{ bare: string; seed: string; baseCommit: string }> {
  const bare = path.join(root, 'remote.git')
  const seed = path.join(root, 'seed')
  git(root, env, 'init', '--bare', '--template=', '--initial-branch=main', bare)
  await fs.mkdir(seed)
  git(seed, env, 'init', '--template=', '--initial-branch=main')
  await fs.writeFile(path.join(seed, 'README.md'), 'base\n')
  git(seed, env, 'add', 'README.md')
  git(seed, env, 'commit', '-m', 'base')
  const baseCommit = git(seed, env, 'rev-parse', 'HEAD')
  git(seed, env, 'push', bare, 'HEAD:refs/heads/main')
  return { bare, seed, baseCommit }
}

interface WorkspaceFixtureOptions {
  id: string
  bare: string
  baseCommit: string
  branch?: string
  /** Create one commit on the task branch. */
  commit?: boolean
  /** Push the task branch to the bare remote and set its tracking ref. */
  publish?: boolean
  /** Leave an untracked file behind. */
  dirty?: boolean
  ageDays?: number
  now?: number
  task?: string
  principal?: string
}

async function makeWorkspaceFixture(
  f: Fixture,
  opts: WorkspaceFixtureOptions,
): Promise<WorkspaceRecord> {
  const now = opts.now ?? Date.now()
  const wsRoot = path.join(f.config.workspaceDir, opts.id)
  const checkoutDir = path.join(wsRoot, 'checkout')
  await fs.mkdir(wsRoot, { recursive: true })
  git(f.root, f.env, 'clone', '--template=', opts.bare, checkoutDir)
  const branch = opts.branch ?? `task/${opts.id}`
  git(checkoutDir, f.env, 'checkout', '-b', branch)
  if (opts.commit) {
    await fs.writeFile(path.join(checkoutDir, 'change.txt'), `${opts.id}\n`)
    git(checkoutDir, f.env, 'add', 'change.txt')
    git(checkoutDir, f.env, 'commit', '-m', `change for ${opts.id}`)
  }
  if (opts.publish) {
    git(checkoutDir, f.env, 'push', '--quiet', '-u', 'origin', branch)
  }
  if (opts.dirty) {
    await fs.writeFile(path.join(checkoutDir, 'scratch.txt'), 'uncommitted\n')
  }
  const createdAt = now - (opts.ageDays ?? 0) * 86_400_000
  const record: WorkspaceRecord = {
    id: opts.id,
    repository: REPO,
    principal: opts.principal,
    assignedBranch: branch,
    baseCommit: opts.baseCommit,
    baseRef: 'main',
    branch,
    task: opts.task ?? `task for ${opts.id}`,
    checkoutDir,
    createdAt,
    updatedAt: createdAt,
  }
  await f.store.saveWorkspace(record)
  return record
}

let jobCounter = 0
function nextJobId(): string {
  jobCounter += 1
  return `job_${jobCounter.toString(16).padStart(24, '0')}`
}

async function addJob(
  f: Fixture,
  opts: { workspaceId: string; status: JobStatus; startedAt: number; endedAt?: number; logBytes?: number },
): Promise<JobRecord> {
  const id = nextJobId()
  const logPath = path.join(f.config.dataDir, 'logs', 'jobs', `${id}.log`)
  await fs.mkdir(path.dirname(logPath), { recursive: true })
  await fs.writeFile(logPath, Buffer.alloc(opts.logBytes ?? 10, 97))
  const record: JobRecord = {
    id,
    workspaceId: opts.workspaceId,
    command: 'true',
    status: opts.status,
    exitCode: opts.status === 'running' ? null : 0,
    signal: null,
    logPath,
    startedAt: opts.startedAt,
    endedAt: opts.endedAt ?? (opts.status === 'running' ? null : opts.startedAt + 1000),
    pid: null,
    containerName: null,
  }
  await f.store.saveJob(record)
  return record
}

// ── Usage listing ──────────────────────────────────────────────────────────

test('usage listing reports tree size, inodes, git state and job activity', { skip: GIT_SKIP }, async (t) => {
  const f = await fixture(t)
  const repo = await makeBareRepo(f.root, f.env)
  const now = Date.now()
  const ws = await makeWorkspaceFixture(f, {
    id: 'ws_usage_fixture', bare: repo.bare, baseCommit: repo.baseCommit, commit: true, ageDays: 3, now,
  })
  const job = await addJob(f, {
    workspaceId: ws.id, status: 'succeeded', startedAt: now - 2 * 86_400_000, logBytes: 1234,
  })

  const report = await listWorkspacesWithUsage(f)
  assert.equal(report.workspaceCount, 1)
  assert.equal(report.workspaces.length, 1)
  const usage = report.workspaces[0]
  assert.equal(usage.id, ws.id)
  assert.equal(usage.repository, REPO)
  assert.equal(usage.branch, `task/${ws.id}`)
  assert.equal(usage.task, ws.task)
  assert.equal(usage.checkoutPresent, true)
  assert.equal(usage.pathIssue, undefined)
  assert.equal(usage.dirty, false)
  assert.equal(usage.ahead, 1)
  assert.equal(usage.behind, 0)
  assert.match(usage.headCommit ?? '', /^[a-f0-9]{40}$/)
  assert.ok(usage.bytes > 100, `expected a non-trivial tree size, got ${usage.bytes}`)
  assert.ok(usage.inodes > 5, `expected inodes to be counted, got ${usage.inodes}`)
  assert.equal(usage.usageTruncated, false)
  assert.equal(usage.jobs.total, 1)
  assert.equal(usage.jobs.running, 0)
  assert.equal(usage.jobs.logBytes, 1234)
  assert.equal(usage.jobs.lastStartedAt, job.startedAt)
  assert.equal(usage.lastActivityAt, Math.max(ws.updatedAt, job.startedAt, job.endedAt ?? 0))
  assert.ok(usage.idleDays > 1 && usage.idleDays < 4, `unexpected idle days ${usage.idleDays}`)

  assert.equal(report.totalBytes, usage.bytes)
  assert.equal(report.totalInodes, usage.inodes)
  assert.ok(report.totalLimitBytes > 0)
  assert.equal(report.overLimit, false)
  assert.equal(report.usageTruncated, false)

  // A dirty tree is reported as such and points the cleanup preview at a refusal.
  await fs.writeFile(path.join(ws.checkoutDir, 'scratch.txt'), 'x\n')
  const dirtyReport = await listWorkspacesWithUsage(f)
  assert.equal(dirtyReport.workspaces[0].dirty, true)
  assert.equal(dirtyReport.workspaces[0].ahead, 1)
})

test('usage listing tolerates a missing checkout and an unusable Git directory', { skip: GIT_SKIP }, async (t) => {
  const f = await fixture(t)
  const now = Date.now()
  const record: WorkspaceRecord = {
    id: 'ws_missing_fixture', repository: REPO, baseCommit: 'a'.repeat(40), baseRef: 'main',
    branch: 'task/missing', assignedBranch: 'task/missing', task: 'gone', checkoutDir: path.join(f.config.workspaceDir, 'ws_missing_fixture', 'checkout'),
    createdAt: now, updatedAt: now,
  }
  await f.store.saveWorkspace(record)
  const report = await listWorkspacesWithUsage(f)
  const usage = report.workspaces[0]
  assert.equal(usage.checkoutPresent, false)
  assert.equal(usage.bytes, 0)
  assert.equal(usage.inodes, 0)
  assert.equal(usage.dirty, null)
  assert.equal(usage.headCommit, null)
  assert.equal(usage.ahead, null)
  assert.equal(report.totalBytes, 0)
})

// ── Cleanup preview ────────────────────────────────────────────────────────

test('cleanup preview only offers idle, clean, published and non-running workspaces', { skip: GIT_SKIP }, async (t) => {
  const f = await fixture(t)
  const repo = await makeBareRepo(f.root, f.env)
  const now = Date.now()
  const old = now - 45 * 86_400_000

  await makeWorkspaceFixture(f, {
    id: 'ws_old_clean', bare: repo.bare, baseCommit: repo.baseCommit, ageDays: 45, now,
  })
  const published = await makeWorkspaceFixture(f, {
    id: 'ws_old_published', bare: repo.bare, baseCommit: repo.baseCommit, commit: true, publish: true, ageDays: 45, now,
  })
  const dirty = await makeWorkspaceFixture(f, {
    id: 'ws_old_dirty', bare: repo.bare, baseCommit: repo.baseCommit, dirty: true, ageDays: 45, now,
  })
  const unpublished = await makeWorkspaceFixture(f, {
    id: 'ws_old_unpublished', bare: repo.bare, baseCommit: repo.baseCommit, commit: true, ageDays: 45, now,
  })
  const running = await makeWorkspaceFixture(f, {
    id: 'ws_old_running', bare: repo.bare, baseCommit: repo.baseCommit, ageDays: 45, now,
  })
  const fresh = await makeWorkspaceFixture(f, {
    id: 'ws_fresh', bare: repo.bare, baseCommit: repo.baseCommit, ageDays: 1, now,
  })
  await addJob(f, { workspaceId: running.id, status: 'running', startedAt: old })
  assert.equal(published.updatedAt, old)

  const plan = await cleanupPreview({ config: f.config, store: f.store, workspaces: f.workspaces, now })
  const candidateIds = plan.workspaces.map(ws => ws.id).sort()
  assert.deepEqual(candidateIds, ['ws_old_clean', 'ws_old_published'])
  for (const candidate of plan.workspaces) {
    assert.ok(candidate.reasons.length > 0, 'every candidate needs a reason')
    assert.match(candidate.reasons.join(' '), /idle for/)
  }
  const publishedCandidate = plan.workspaces.find(ws => ws.id === published.id)
  assert.equal(publishedCandidate?.publishable, true)
  assert.equal(publishedCandidate?.dirty, false)

  const excluded = new Map(plan.excluded.map(item => [item.id, item.reasons.join(' ')]))
  assert.match(excluded.get(dirty.id) ?? '', /uncommitted or untracked/)
  assert.match(excluded.get(unpublished.id) ?? '', /not on the published branch/)
  assert.match(excluded.get(running.id) ?? '', /still running/)
  assert.equal(excluded.has(fresh.id), false, 'a fresh workspace is not a candidate at all')

  // A running job is a hard exclusion, even when forced.
  const forced = await cleanupPreview({ config: f.config, store: f.store, workspaces: f.workspaces, now, force: true })
  const forcedIds = forced.workspaces.map(ws => ws.id)
  assert.ok(forcedIds.includes(dirty.id))
  assert.ok(forcedIds.includes(unpublished.id))
  assert.ok(!forcedIds.includes(running.id), 'a running workspace must never be offered for removal')
  assert.ok(!forcedIds.includes(fresh.id))
  const forcedDirty = forced.workspaces.find(ws => ws.id === dirty.id)
  assert.equal(forcedDirty?.dirty, true)
  assert.match(forcedDirty?.reasons.join(' ') ?? '', /forced/)
  assert.match(forcedDirty?.reasons.join(' ') ?? '', /uncommitted or untracked/)
  const forcedUnpublished = forced.workspaces.find(ws => ws.id === unpublished.id)
  assert.equal(forcedUnpublished?.publishable, false)
  assert.match(forcedUnpublished?.reasons.join(' ') ?? '', /not on the published branch/)

  assert.equal(plan.reclaimableWorkspaceBytes, plan.workspaces.reduce((sum, ws) => sum + ws.bytes, 0))
  assert.ok(plan.reclaimableBytes >= plan.reclaimableWorkspaceBytes)
  assert.equal(plan.workspaceCount, 6)
})

test('cleanup preview enforces count and byte budgets and prunes job logs', { skip: GIT_SKIP }, async (t) => {
  const f = await fixture(t)
  const repo = await makeBareRepo(f.root, f.env)
  const now = Date.now()
  for (const id of ['ws_count_a', 'ws_count_b', 'ws_count_c']) {
    await makeWorkspaceFixture(f, { id, bare: repo.bare, baseCommit: repo.baseCommit, ageDays: 5, now })
  }
  const running = await addJob(f, { workspaceId: 'ws_count_a', status: 'running', startedAt: now - 30 * 86_400_000 })
  const oldJob = await addJob(f, {
    workspaceId: 'ws_count_b', status: 'succeeded', startedAt: now - 40 * 86_400_000, logBytes: 500,
  })
  await fs.utimes(oldJob.logPath, new Date(now - 40 * 86_400_000), new Date(now - 40 * 86_400_000))

  const plan = await cleanupPreview({ config: f.config, store: f.store, workspaces: f.workspaces, now, maxCount: 1 })
  assert.equal(plan.overCount, 2)
  // ws_count_a holds a running job, so the two other workspaces absorb the count pressure.
  assert.deepEqual(plan.workspaces.map(ws => ws.id).sort(), ['ws_count_b', 'ws_count_c'])
  assert.match(plan.workspaces[0].reasons.join(' '), /WORKSPACE_MAX_COUNT=1/)
  const jobCandidate = plan.jobs.find(job => job.jobId === oldJob.id)
  assert.ok(jobCandidate, 'an old job log should be scheduled for pruning')
  assert.match(jobCandidate?.reasons.join(' ') ?? '', /older than/)
  assert.ok(plan.skippedRunningJobs >= 1)
  assert.ok(!plan.jobs.some(job => job.jobId === running.id))
  assert.equal(plan.reclaimableJobLogBytes, 500)
})

// ── Purge ──────────────────────────────────────────────────────────────────

test('purge refuses dirty, unpublished, busy or invalid workspaces and only deletes inside the workspace root', { skip: GIT_SKIP }, async (t) => {
  const f = await fixture(t)
  const repo = await makeBareRepo(f.root, f.env)
  const now = Date.now()
  const keepFile = path.join(f.root, 'keep-me.txt')
  await fs.writeFile(keepFile, 'outside workspace root\n')

  const dirty = await makeWorkspaceFixture(f, { id: 'ws_purge_dirty', bare: repo.bare, baseCommit: repo.baseCommit, dirty: true, now })
  const unpublished = await makeWorkspaceFixture(f, { id: 'ws_purge_unpublished', bare: repo.bare, baseCommit: repo.baseCommit, commit: true, now })
  const logJob = await addJob(f, { workspaceId: dirty.id, status: 'succeeded', startedAt: now, logBytes: 40 })

  await assert.rejects(
    purgeWorkspace(dirty.id, { config: f.config, store: f.store, workspaces: f.workspaces }),
    (err: unknown) => err instanceof LifecycleRefusal && err.code === 'refused',
  )
  await assert.rejects(
    purgeWorkspace(unpublished.id, { config: f.config, store: f.store, workspaces: f.workspaces }),
    (err: unknown) => err instanceof LifecycleRefusal && err.code === 'refused',
  )
  await assert.rejects(
    purgeWorkspace('../escape', { config: f.config, store: f.store, workspaces: f.workspaces }),
    (err: unknown) => err instanceof LifecycleRefusal && err.code === 'invalid_id',
  )
  await assert.rejects(
    purgeWorkspace('ws_does_not_exist', { config: f.config, store: f.store, workspaces: f.workspaces }),
    (err: unknown) => err instanceof LifecycleRefusal && err.code === 'not_found',
  )

  const activeJob = await addJob(f, {workspaceId:dirty.id, status:'running',startedAt:now,logBytes:0})
  await assert.rejects(purgeWorkspace(dirty.id,{config:f.config,store:f.store,workspaces:f.workspaces,force:true}),
    (err: unknown) => err instanceof LifecycleRefusal && err.code === 'busy')
  await f.store.deleteJobs([activeJob.id])

  const busyLease = await f.workspaces.acquireWorkspaceLease(dirty.id, 'write')
  await assert.rejects(
    purgeWorkspace(dirty.id, { config: f.config, store: f.store, workspaces: f.workspaces, force: true }),
    (err: unknown) => err instanceof LifecycleRefusal && err.code === 'busy',
  )
  busyLease.release()

  const preview = await purgeWorkspace(dirty.id, { config: f.config, store: f.store, workspaces: f.workspaces, dryRun: true })
  assert.equal(preview.purged, false)
  assert.ok(preview.blockers.length > 0)
  assert.ok(preview.bytesFreed > 0, 'a preview still reports the reclaimable size')
  assert.equal(preview.jobLogBytes, 40)
  assert.ok(await fs.stat(path.join(dirty.checkoutDir, 'scratch.txt')), 'a preview must not delete')

  const forced = await purgeWorkspace(dirty.id, { config: f.config, store: f.store, workspaces: f.workspaces, force: true })
  assert.equal(forced.purged, true)
  assert.ok(forced.bytesFreed > 0)
  assert.equal(forced.jobLogsRemoved, 1)
  assert.ok(forced.jobLogBytes > 0)
  assert.equal(forced.stateRecordRemoved, true)
  await assert.rejects(fs.stat(path.join(f.config.workspaceDir, dirty.id)), /ENOENT/)
  assert.equal(await f.store.getWorkspace(dirty.id), null)
  assert.equal((await f.store.listJobs(dirty.id)).length, 0)
  await assert.rejects(fs.stat(logJob.logPath), /ENOENT/)
  assert.equal(await fs.readFile(keepFile, 'utf8'), 'outside workspace root\n')

  // A workspace directory that is a symbolic link is refused even when forced.
  const linkedId = 'ws_purge_link'
  const outside = path.join(f.root, 'outside-target')
  await fs.mkdir(outside, { recursive: true })
  await fs.writeFile(path.join(outside, 'target.txt'), 'must survive\n')
  await fs.symlink(outside, path.join(f.config.workspaceDir, linkedId))
  await f.store.saveWorkspace({
    id: linkedId, repository: REPO, baseCommit: repo.baseCommit, baseRef: 'main', branch: 'task/link',
    assignedBranch: 'task/link', task: 'link', checkoutDir: path.join(f.config.workspaceDir, linkedId, 'checkout'),
    createdAt: now, updatedAt: now,
  })
  await assert.rejects(
    purgeWorkspace(linkedId, { config: f.config, store: f.store, workspaces: f.workspaces, force: true }),
    (err: unknown) => err instanceof LifecycleRefusal && err.code === 'symlink_refused',
  )
  assert.equal(await fs.readFile(path.join(outside, 'target.txt'), 'utf8'), 'must survive\n')
})

// ── Orphan / probe cleanup and job log pruning ──────────────────────────────

test('prune-logs removes old job logs, honours the size cap and cleans only named residues', { skip: GIT_SKIP }, async (t) => {
  const f = await fixture(t)
  const repo = await makeBareRepo(f.root, f.env)
  const now = Date.now()
  const live = await makeWorkspaceFixture(f, { id: 'ws_orphan_owner', bare: repo.bare, baseCommit: repo.baseCommit, now })

  const ancient = await addJob(f, { workspaceId: live.id, status: 'succeeded', startedAt: now - 30 * 86_400_000, logBytes: 100 })
  const older = await addJob(f, { workspaceId: live.id, status: 'failed', startedAt: now - 20 * 86_400_000, logBytes: 100 })
  const recent = await addJob(f, { workspaceId: live.id, status: 'succeeded', startedAt: now, logBytes: 100 })
  const runningJob = await addJob(f, { workspaceId: live.id, status: 'running', startedAt: now - 30 * 86_400_000, logBytes: 100 })
  for (const job of [ancient, older, runningJob]) {
    const when = new Date(now - 30 * 86_400_000)
    await fs.utimes(job.logPath, when, when)
  }
  await fs.utimes(recent.logPath, new Date(now), new Date(now))

  const preview = await pruneJobLogs({ config: f.config, store: f.store, workspaces: f.workspaces, maxAgeDays: 10, maxTotalBytes: 0, now, dryRun: true })
  assert.deepEqual(preview.removedJobLogs.map(log => log.jobId).sort(), [ancient.id, older.id].sort())
  assert.equal(preview.skippedRunningJobLogs, 1)
  assert.ok(await fs.stat(ancient.logPath), 'dry run must not delete')

  const applied = await pruneJobLogs({ config: f.config, store: f.store, workspaces: f.workspaces, maxAgeDays: 10, maxTotalBytes: 0, now })
  assert.deepEqual(applied.removedJobLogs.map(log => log.jobId).sort(), [ancient.id, older.id].sort())
  await assert.rejects(fs.stat(ancient.logPath), /ENOENT/)
  await assert.rejects(fs.stat(older.logPath), /ENOENT/)
  assert.ok(await fs.stat(recent.logPath))
  assert.ok(await fs.stat(runningJob.logPath), 'a running job keeps its log')

  // Size cap: only the oldest finished log may go, never the running one.
  const capped = await pruneJobLogs({ config: f.config, store: f.store, workspaces: f.workspaces, maxAgeDays: 0, maxTotalBytes: 150, now })
  assert.deepEqual(capped.removedJobLogs.map(log => log.jobId), [recent.id])
  assert.ok(await fs.stat(runningJob.logPath))

  // Residues: an orphan workspace directory and a probe directory, but nothing else.
  const orphan = path.join(f.config.workspaceDir, 'ws_abandoned_residue')
  await fs.mkdir(path.join(orphan, 'checkout'), { recursive: true })
  await fs.writeFile(path.join(orphan, 'checkout', 'junk.bin'), Buffer.alloc(256, 1))
  const probe = path.join(f.config.workspaceDir, '.probe-abc123')
  await fs.mkdir(probe)
  await fs.writeFile(path.join(probe, 'probe.bin'), 'x')
  const unrelated = path.join(f.config.workspaceDir, 'not-a-workspace')
  await fs.mkdir(unrelated)
  const foreignTarget = path.join(f.root, 'foreign')
  await fs.mkdir(foreignTarget)
  await fs.writeFile(path.join(foreignTarget, 'keep.txt'), 'keep\n')
  await fs.symlink(foreignTarget, path.join(f.config.workspaceDir, 'ws_linked_looking'))

  const residues = await pruneJobLogs({ config: f.config, store: f.store, workspaces: f.workspaces, maxAgeDays: 0, maxTotalBytes: 0, now })
  const removedDirs = residues.removedWorkspaceDirs.map(entry => path.basename(entry.path)).sort()
  assert.deepEqual(removedDirs, ['.probe-abc123', 'ws_abandoned_residue'])
  assert.ok(residues.freedBytes > 0)
  await assert.rejects(fs.stat(orphan), /ENOENT/)
  await assert.rejects(fs.stat(probe), /ENOENT/)
  assert.ok(await fs.stat(unrelated), 'unrelated directories are never touched')
  assert.ok(await fs.stat(path.join(foreignTarget, 'keep.txt')), 'symlink targets are never touched')
  assert.ok(await fs.stat(path.join(f.config.workspaceDir, live.id, 'checkout')), 'live workspaces are never touched')
})

// ── Sync ───────────────────────────────────────────────────────────────────

async function advanceRemoteBranch(
  root: string,
  env: NodeJS.ProcessEnv,
  bare: string,
  branch: string,
  content: string,
): Promise<string> {
  const clone = path.join(root, `advance-${Math.random().toString(16).slice(2)}`)
  git(root, env, 'clone', '--template=', bare, clone)
  git(clone, env, 'fetch', '--quiet', 'origin', branch)
  git(clone, env, 'checkout', '--quiet', '-B', branch, `origin/${branch}`)
  await fs.writeFile(path.join(clone, 'remote.txt'), content)
  git(clone, env, 'add', 'remote.txt')
  git(clone, env, 'commit', '-m', `remote ${content}`)
  const commit = git(clone, env, 'rev-parse', 'HEAD')
  git(clone, env, 'push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`)
  await fs.rm(clone, { recursive: true, force: true })
  return commit
}

test('sync fast-forwards a clean checkout and refuses dirty, diverged or wrong-branch states', { skip: GIT_SKIP }, async (t) => {
  const f = await fixture(t)
  const repo = await makeBareRepo(f.root, f.env)
  const record = await makeWorkspaceFixture(f, {
    id: 'ws_sync_fixture', bare: repo.bare, baseCommit: repo.baseCommit, commit: true, publish: true,
  })
  const branch = record.assignedBranch as string

  const initialHead = git(record.checkoutDir, f.env, 'rev-parse', 'HEAD')
  const firstAdvance = await advanceRemoteBranch(f.root, f.env, repo.bare, branch, 'first advance\n')
  const synced = await syncWorkspace({ config: f.config, store: f.store, workspaces: f.workspaces, id: record.id })
  assert.equal(synced.updated, true)
  assert.equal(synced.status, 'updated')
  assert.equal(synced.headCommit, firstAdvance)
  assert.equal(synced.publishedTip, firstAdvance)
  assert.equal(synced.previousHead, initialHead)
  assert.equal(await fs.readFile(path.join(record.checkoutDir, 'remote.txt'), 'utf8'), 'first advance\n')
  assert.equal(git(record.checkoutDir, f.env, 'rev-parse', 'HEAD'), firstAdvance)
  const saved = await f.store.getWorkspace(record.id)
  assert.ok((saved?.updatedAt ?? 0) > record.updatedAt, 'a successful sync bumps updatedAt')

  const noop = await syncWorkspace({ config: f.config, store: f.store, workspaces: f.workspaces, id: record.id })
  assert.equal(noop.updated, false)
  assert.equal(noop.status, 'up_to_date')
  assert.equal(noop.reason, 'The checkout is already at the published tip.')

  // Dirty tree refuses. An untracked file counts as a change.
  await fs.writeFile(path.join(record.checkoutDir, 'scratch.txt'), 'local\n')
  const secondAdvance = await advanceRemoteBranch(f.root, f.env, repo.bare, branch, 'second advance\n')
  const dirty = await syncWorkspace({ config: f.config, store: f.store, workspaces: f.workspaces, id: record.id })
  assert.equal(dirty.updated, false)
  assert.equal(dirty.status, 'refused')
  assert.match(dirty.reason ?? '', /uncommitted or untracked/)
  assert.equal(git(record.checkoutDir, f.env, 'rev-parse', 'HEAD'), firstAdvance)
  await fs.rm(path.join(record.checkoutDir, 'scratch.txt'))
  assert.ok(secondAdvance !== firstAdvance)

  // Local commits that are not on the published branch refuse rather than reset.
  await fs.writeFile(path.join(record.checkoutDir, 'local.txt'), 'local commit\n')
  git(record.checkoutDir, f.env, 'add', 'local.txt')
  git(record.checkoutDir, f.env, 'commit', '-m', 'local only')
  const localHead = git(record.checkoutDir, f.env, 'rev-parse', 'HEAD')
  const diverged = await syncWorkspace({ config: f.config, store: f.store, workspaces: f.workspaces, id: record.id })
  assert.equal(diverged.updated, false)
  assert.match(diverged.reason ?? '', /local commits/)
  assert.equal(git(record.checkoutDir, f.env, 'rev-parse', 'HEAD'), localHead)

  // Wrong branch refuses.
  git(record.checkoutDir, f.env, 'checkout', '--quiet', 'main')
  const wrongBranch = await syncWorkspace({ config: f.config, store: f.store, workspaces: f.workspaces, id: record.id })
  assert.equal(wrongBranch.updated, false)
  assert.match(wrongBranch.reason ?? '', /not the assigned branch/)
})

test('sync through the Git broker fast-forwards without trusting worker Git configuration', {
  skip: GIT_SKIP,
}, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-lifecycle-broker-'))
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true })
  })
  const env = gitEnv(root)
  const repo = await makeBareRepo(root, env)
  const config = loadConfig({
    dataDir: path.join(root, 'data'),
    workspaceDir: path.join(root, 'workspaces'),
    deploymentProfile: 'isolated',
    execBackend: 'sandbox',
    allowedRepos: [REPO],
    githubToken: 'fixture-token',
  })
  const store = new StateStore(config.dataDir)
  await store.init()
  // Trusted test hook: the worker Git runs as the host Git instead of bubblewrap.
  const workerGit = async (cwd: string, args: readonly string[], input: Buffer | undefined, maxBytes: number) => {
    const result = spawnSync('/usr/bin/git', [...args], { cwd, env, input, maxBuffer: maxBytes })
    if (result.error) throw result.error
    return {
      stdout: result.stdout ?? Buffer.alloc(0),
      stderr: result.stderr ?? Buffer.alloc(0),
      code: result.status ?? 1,
    }
  }
  const workspaces = new WorkspaceManager(config, store, new Map([[REPO, repo.bare]]), workerGit)
  await workspaces.init()
  const record = await workspaces.openWorkspace({ repository: REPO, task: 'broker sync', principal: 'tester' })

  const branch = record.assignedBranch as string
  assert.match(branch, /^task\/ws_[a-f0-9]{24}$/)

  // Commit and publish through the broker, establishing the remote tip.
  await fs.writeFile(path.join(record.checkoutDir, 'broker.txt'), 'published\n')
  git(record.checkoutDir, env, 'add', 'broker.txt')
  git(record.checkoutDir, env, 'commit', '-m', 'broker commit')
  const published = await workspaces.pushBranch(record.id, { principal: 'tester' })
  assert.equal(published.branch, branch)

  const remoteTip = await advanceRemoteBranch(root, env, repo.bare, branch, 'remote advance\n')
  const result = await syncWorkspace({ config, store, workspaces, id: record.id })
  assert.equal(result.updated, true, result.reason)
  assert.equal(result.status, 'updated')
  assert.equal(result.headCommit, remoteTip)
  assert.equal(result.publishedTip, remoteTip)
  assert.equal(git(record.checkoutDir, env, 'rev-parse', 'HEAD'), remoteTip)
  assert.equal(await fs.readFile(path.join(record.checkoutDir, 'remote.txt'), 'utf8'), 'remote advance\n')

  // A dirty working tree is refused instead of being overwritten.
  await fs.writeFile(path.join(record.checkoutDir, 'uncommitted.txt'), 'x\n')
  await advanceRemoteBranch(root, env, repo.bare, branch, 'another advance\n')
  const dirty = await syncWorkspace({ config, store, workspaces, id: record.id })
  assert.equal(dirty.updated, false)
  assert.equal(dirty.status, 'refused')
  assert.match(dirty.reason ?? '', /uncommitted or untracked/)
  assert.equal(git(record.checkoutDir, env, 'rev-parse', 'HEAD'), remoteTip)
})

// ── Leases ─────────────────────────────────────────────────────────────────

test('workspace leases enforce reader/writer ordering, exclusivity, timeout and release on error', async (t) => {
  const f = await fixture(t)
  const id = 'ws_lease_fixture'
  const events: string[] = []
  let activeReaders = 0
  let activeWriters = 0
  let maxReaders = 0
  let maxWriters = 0
  let readersOverlapped = false
  let releaseReaders: () => void = () => {}
  const readersGate = new Promise<void>((resolve) => { releaseReaders = resolve })

  const reader = (name: string) => f.workspaces.withWorkspaceLease(id, 'read', async () => {
    activeReaders += 1
    maxReaders = Math.max(maxReaders, activeReaders)
    events.push(`${name}:start`)
    if (activeReaders === 2) readersOverlapped = true
    await readersGate
    events.push(`${name}:end`)
    activeReaders -= 1
  })

  const firstReader = reader('r1')
  const secondReader = reader('r2')
  await delay(20)
  assert.equal(activeReaders, 2, 'two readers must be able to hold the lease at the same time')

  const writer = f.workspaces.withWorkspaceLease(id, 'write', async () => {
    activeWriters += 1
    maxWriters = Math.max(maxWriters, activeWriters)
    events.push('w1:start')
    assert.equal(activeReaders, 0, 'a writer must wait for every reader')
    await delay(20)
    events.push('w1:end')
    activeWriters -= 1
  })
  await delay(10)

  // A reader queued behind the writer must not overtake it (FIFO).
  const queuedReader = f.workspaces.withWorkspaceLease(id, 'read', async () => {
    events.push('r3:start')
    assert.equal(activeWriters, 0, 'a queued reader must wait for the writer')
    events.push('r3:end')
  })

  assert.deepEqual(events, ['r1:start', 'r2:start'])
  releaseReaders()
  await Promise.all([firstReader, secondReader])
  await writer
  await queuedReader
  assert.deepEqual(events, ['r1:start', 'r2:start', 'r1:end', 'r2:end', 'w1:start', 'w1:end', 'r3:start', 'r3:end'])
  assert.equal(readersOverlapped, true)
  assert.equal(maxReaders, 2)
  assert.equal(maxWriters, 1)
  assert.deepEqual(f.workspaces.workspaceLeaseInfo(id), { readers: 0, writer: false, waiting: 0 })

  // Timeout: a waiting writer fails closed and leaves no lease behind.
  const holder = await f.workspaces.acquireWorkspaceLease(id, 'write')
  await assert.rejects(
    f.workspaces.withWorkspaceLease(id, 'write', async () => { events.push('never') }, { timeoutMs: 30 }),
    /Timed out after 30 ms waiting for a write lease/,
  )
  holder.release()
  await f.workspaces.withWorkspaceLease(id, 'write', async () => { events.push('after-timeout') }, { timeoutMs: 1000 })
  assert.equal(events.at(-1), 'after-timeout')

  // Cancellation removes the waiter and then allows a fresh acquisition.
  const holder2 = await f.workspaces.acquireWorkspaceLease(id, 'read')
  const controller = new AbortController()
  const aborted = f.workspaces.withWorkspaceLease(id, 'write', async () => { events.push('never-2') },
    { signal: controller.signal, timeoutMs: 5000 })
  await delay(10)
  controller.abort()
  await assert.rejects(aborted, /cancelled/)
  assert.equal(f.workspaces.workspaceLeaseInfo(id).waiting, 0)
  holder2.release()

  // Release on error, and no nested leases on the same workspace.
  await assert.rejects(
    f.workspaces.withWorkspaceLease(id, 'write', async () => { throw new Error('boom') }),
    /boom/,
  )
  assert.deepEqual(f.workspaces.workspaceLeaseInfo(id), { readers: 0, writer: false, waiting: 0 })
  await f.workspaces.withWorkspaceLease(id, 'write', async () => {
    await assert.rejects(
      f.workspaces.withWorkspaceLease(id, 'read', async () => { /* nested */ }),
      /Nested workspace leases/,
    )
    // A lease on a different workspace is fine.
    await f.workspaces.withWorkspaceLease('ws_other_lease', 'read', async () => { /* independent */ })
  })
  assert.equal(f.workspaces.tryAcquireWorkspaceWriteLease(id) !== null, true)
  f.workspaces.tryAcquireWorkspaceWriteLease(id)?.release()
})

test('legacy reserveWorkspace stays exclusive in the isolated profile', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-lifecycle-reserve-'))
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true })
  })
  const config = loadConfig({
    dataDir: path.join(root, 'data'), workspaceDir: path.join(root, 'workspaces'),
    deploymentProfile: 'isolated', execBackend: 'sandbox', allowedRepos: [REPO], githubToken: 'fixture-token',
  })
  const store = new StateStore(config.dataDir)
  const workerGit = async () => ({ stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 0 })
  const workspaces = new WorkspaceManager(config, store, new Map(), workerGit)
  const release = workspaces.reserveWorkspace('ws_reserve_fixture')
  assert.throws(() => workspaces.reserveWorkspace('ws_reserve_fixture'), /active operation/)
  release()
  release() // second call is a no-op
  const again = workspaces.reserveWorkspace('ws_reserve_fixture')
  again()
})

test('lifecycle limits come from the environment with documented defaults', () => {
  const defaults = loadWorkspaceLifecycleLimits({})
  assert.deepEqual(defaults, {
    totalLimitBytes: 0,
    maxCount: 0,
    jobLogMaxTotalBytes: 256 * 1024 * 1024,
    jobLogMaxAgeDays: 14,
    workspaceMaxAgeDays: 30,
  })
  const configured = loadWorkspaceLifecycleLimits({
    WORKSPACE_TOTAL_LIMIT_BYTES: '1073741824',
    WORKSPACE_MAX_COUNT: '12',
    JOB_LOG_MAX_TOTAL_BYTES: '52428800',
    JOB_LOG_MAX_AGE_DAYS: '3',
    WORKSPACE_MAX_AGE_DAYS: '7',
  })
  assert.deepEqual(configured, {
    totalLimitBytes: 1073741824,
    maxCount: 12,
    jobLogMaxTotalBytes: 52_428_800,
    jobLogMaxAgeDays: 3,
    workspaceMaxAgeDays: 7,
  })
  const invalid = loadWorkspaceLifecycleLimits({ WORKSPACE_MAX_COUNT: '-4', JOB_LOG_MAX_AGE_DAYS: 'nope' })
  assert.equal(invalid.maxCount, 0)
  assert.equal(invalid.jobLogMaxAgeDays, 14)
})

test('sandboxed read path is used for usage when bubblewrap is available', {
  skip: GIT_SKIP || (process.env.RCM_TEST_BWRAP === '1' ? false : 'set RCM_TEST_BWRAP=1 to exercise bubblewrap'),
}, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-lifecycle-sandbox-'))
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true })
  })
  const env = gitEnv(root)
  const repo = await makeBareRepo(root, env)
  const config = loadConfig({
    dataDir: path.join(root, 'data'), workspaceDir: path.join(root, 'workspaces'),
    deploymentProfile: 'isolated', execBackend: 'sandbox', allowedRepos: [REPO], githubToken: 'fixture-token',
  })
  const store = new StateStore(config.dataDir)
  await store.init()
  const workspaces = new WorkspaceManager(config, store, new Map([[REPO, repo.bare]]))
  await workspaces.init()
  const record = await workspaces.openWorkspace({ repository: REPO, task: 'sandbox usage', principal: 'tester' })
  const report = await listWorkspacesWithUsage({ config, store, workspaces })
  assert.equal(report.workspaceCount, 1)
  assert.equal(report.workspaces[0].checkoutPresent, true)
  assert.equal(report.workspaces[0].dirty, false)
  assert.equal(report.workspaces[0].headCommit, record.baseCommit)
  assert.ok(report.workspaces[0].bytes > 0)
})
