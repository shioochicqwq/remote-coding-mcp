import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { loadConfig } from '../src/config.js'
import { JobManager } from '../src/runtime/job-manager.js'
import { WorkspaceManager } from '../src/workspace/manager.js'
import { StateStore, type WorkspaceRecord } from '../src/workspace/store.js'

const LOG_LIMIT = 2 * 1024 * 1024

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-job-runtime-'))
  const config = loadConfig({ dataDir: path.join(root, 'data'), workspaceDir: path.join(root, 'workspaces'),
    deploymentProfile: 'development', execBackend: 'local', allowedRepos: ['demo/logs'], maxOutputBytes: 1024,
    syncWaitMs: 3000, maxJobTimeoutMs: 5000, maxConcurrentJobs: 1 })
  const store = new StateStore(config.dataDir)
  const workspaces = new WorkspaceManager(config, store)
  const jobs = new JobManager(config, store, workspaces)
  t.after(async () => {
    await jobs.shutdown()
    await fs.rm(root, { recursive: true, force: true })
  })
  const ws: WorkspaceRecord = { id: 'ws_logs_fixture', repository: 'demo/logs', baseRef: 'main', baseCommit: 'base',
    branch: 'task/logs', task: 'runtime tests', checkoutDir: path.join(config.workspaceDir, 'checkout'),
    createdAt: Date.now(), updatedAt: Date.now() }
  await fs.mkdir(ws.checkoutDir, { recursive: true })
  await store.init()
  await jobs.init()
  await store.saveWorkspace(ws)
  return { config, store, workspaces, jobs, ws }
}

async function eventually<T>(sample: () => Promise<T>, ready: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 3000
  for (;;) {
    const value = await sample()
    if (ready(value)) return value
    assert.ok(Date.now() < deadline, 'timed out waiting for job condition')
    await delay(20)
  }
}

test('short and paged jobs keep byte offsets and do not split UTF-8 code points', async (t) => {
  const { jobs, ws } = await fixture(t)
  const short = await jobs.execCommand({ workspaceId: ws.id, command: "printf 'done\\n'" })
  assert.equal(short.job.status, 'succeeded')
  assert.equal(short.job.exitCode, 0)
  assert.equal(short.output, 'done\n')
  assert.equal(short.nextCursor, 5)
  assert.equal(short.truncated, false)
  assert.equal(short.outputCapped, false)

  const paged = await jobs.execCommand({ workspaceId: ws.id, maxBytes: 512,
    command: "node -e 'process.stdout.write(\"a\".repeat(510)+\"🙂\"+\"b\".repeat(1200))'" })
  assert.equal(paged.job.status, 'succeeded')
  assert.equal(paged.output, 'a'.repeat(510))
  assert.equal(paged.nextCursor, 510)
  assert.equal(paged.totalBytes, 1714)
  assert.equal(paged.truncated, true)
  assert.equal(paged.outputCapped, false)

  const second = await jobs.readJobWindow(paged.job.id, paged.nextCursor, 100_000)
  assert.equal(second.output, '🙂' + 'b'.repeat(1020))
  assert.equal(second.nextCursor, 1534)
  assert.equal(second.truncated, true)
  const last = await jobs.readJobWindow(paged.job.id, second.nextCursor)
  assert.equal(last.output, 'b'.repeat(180))
  assert.equal(last.nextCursor, paged.totalBytes)
  assert.equal(last.truncated, false)
  assert.equal(last.outputCapped, false)
})

test('a polling cursor waits for a partial character and continues without duplicates', async (t) => {
  const { jobs, ws } = await fixture(t)
  const start = await jobs.execCommand({ workspaceId: ws.id, syncWaitMs: 50,
    command: "printf 'a\\360\\237'; while [ ! -f resume ]; do sleep 0.02; done; printf '\\231\\202b'" })
  assert.equal(start.job.status, 'running')
  const prefix = await eventually(() => jobs.readJobWindow(start.job.id), page => page.totalBytes === 3)
  assert.equal(prefix.output, 'a')
  assert.equal(prefix.nextCursor, 1)
  assert.equal(prefix.truncated, true)
  const paused = await jobs.readJobWindow(start.job.id, prefix.nextCursor)
  assert.equal(paused.output, '')
  assert.equal(paused.nextCursor, prefix.nextCursor)

  await fs.writeFile(path.join(ws.checkoutDir, 'resume'), '')
  const suffix = await eventually(() => jobs.readJobWindow(start.job.id, paused.nextCursor), page => page.job.status !== 'running')
  assert.equal(suffix.job.status, 'succeeded')
  assert.equal(suffix.output, '🙂b')
  assert.equal(suffix.nextCursor, 6)
  assert.equal(suffix.truncated, false)
})

test('the cap requires discarded bytes, persists while running, and survives restart', async (t) => {
  const { jobs, ws, store, config, workspaces } = await fixture(t)
  const exact = await jobs.execCommand({ workspaceId: ws.id,
    command: `node -e 'process.stdout.write(Buffer.alloc(${LOG_LIMIT}, 97))'` })
  assert.equal(exact.job.status, 'succeeded')
  assert.equal(exact.totalBytes, LOG_LIMIT)
  assert.equal(exact.truncated, true)
  assert.equal(exact.outputCapped, false)
  assert.equal((await store.getJob(exact.job.id))?.outputCapped, undefined)

  const start = await jobs.execCommand({ workspaceId: ws.id, syncWaitMs: 50,
    command: `node -e 'process.stdout.write(Buffer.alloc(${LOG_LIMIT + 1}, 98))'; sleep 4` })
  const capped = await eventually(() => jobs.readJobWindow(start.job.id, LOG_LIMIT - 512),
    page => page.outputCapped && page.totalBytes === LOG_LIMIT)
  assert.equal(capped.job.status, 'running')
  assert.equal(capped.output, 'b'.repeat(512))
  assert.equal(capped.nextCursor, LOG_LIMIT)
  assert.equal(capped.truncated, false)
  const recorded = await eventually(() => store.getJob(start.job.id), job => job?.outputCapped === true)
  assert.equal(recorded?.status, 'running')

  const cancelled = await jobs.cancelJob(start.job.id, undefined, LOG_LIMIT - 513, 512)
  assert.equal(cancelled.job.status, 'cancelled')
  assert.equal(cancelled.cursor, LOG_LIMIT - 513)
  assert.equal(cancelled.output, 'b'.repeat(512))
  assert.equal(cancelled.nextCursor, LOG_LIMIT - 1)
  assert.equal(cancelled.outputCapped, true)
  assert.equal(cancelled.truncated, true)

  const restarted = new JobManager(config, new StateStore(config.dataDir), workspaces)
  assert.equal(await restarted.init(), 0)
  const resumed = await restarted.readJobWindow(start.job.id, cancelled.nextCursor)
  assert.equal(resumed.job.status, 'cancelled')
  assert.equal(resumed.output, 'b')
  assert.equal(resumed.outputCapped, true)
  assert.equal(resumed.truncated, false)
  const legacy = await restarted.readJobWindow(exact.job.id, LOG_LIMIT)
  assert.equal(legacy.outputCapped, false)
  assert.equal(legacy.truncated, false)
})

test('stdin_open enables pure piped stdin writes and EOF close without PTY', async (t) => {
  const { jobs, ws } = await fixture(t)
  const closed = await jobs.execCommand({ workspaceId: ws.id, syncWaitMs: 50, command: 'sleep 2' })
  assert.equal(closed.job.status, 'running')
  await assert.rejects(jobs.writeJobStdin({ jobId: closed.job.id, stdin: 'hi\n' }), /not started with stdin_open=true/)
  await jobs.cancelJob(closed.job.id)

  const interactive = await jobs.execCommand({
    workspaceId: ws.id,
    syncWaitMs: 50,
    stdinOpen: true,
    command: `node -e 'process.stdin.setEncoding("utf8"); process.stdin.on("data", d => process.stdout.write("GOT:" + d.trim() + "\\n")); process.stdin.on("end", () => process.stdout.write("EOF\\n"))'`,
  })
  assert.equal(interactive.job.status, 'running')
  const step1 = await jobs.writeJobStdin({ jobId: interactive.job.id, stdin: 'hello\n', waitMs: 300, cursor: interactive.nextCursor })
  assert.equal(step1.job.status, 'running')
  assert.match(step1.output, /GOT:hello/)

  const step2 = await jobs.writeJobStdin({ jobId: interactive.job.id, stdin: 'world\n', closeStdin: true, waitMs: 500, cursor: step1.nextCursor })
  assert.equal(step2.job.status, 'succeeded')
  assert.equal(step2.job.exitCode, 0)
  assert.match(step2.output, /GOT:world/)
  assert.match(step2.output, /EOF/)

  await assert.rejects(jobs.writeJobStdin({ jobId: interactive.job.id, stdin: 'late\n' }), /is not running/)
})


test('shutdown drains an admitted exec before it can spawn a late child', async (t) => {
  const { jobs, ws, workspaces } = await fixture(t)
  const requireWorkspace = workspaces.requireWorkspace.bind(workspaces)
  let authorize!: () => void
  let entered!: () => void
  const wait = new Promise<void>(resolve => { authorize = resolve })
  const paused = new Promise<void>(resolve => { entered = resolve })
  let count = 0
  t.mock.method(workspaces, 'requireWorkspace', async (id: string, principal?: string) => {
    if (++count === 2) { entered(); await wait }
    return requireWorkspace(id, principal)
  })
  const result = jobs.execCommand({ workspaceId: ws.id, command: 'echo should-not-run' })
  const refused = assert.rejects(result, /shutting down/)
  await paused
  let shut = false
  const shutdown = jobs.shutdown().then(() => { shut = true })
  await delay(20)
  assert.equal(shut, false)
  authorize()
  await Promise.all([refused, shutdown])
  await assert.rejects(jobs.execCommand({ workspaceId: ws.id, command: 'echo should-not-run' }), /shutting down/)
})
