import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { readPiFrames } from '../src/runtime/pi-ipc.js'
import { PiRuntimeProvider } from '../src/runtime/pi-provider.js'
import type { RuntimeHandle, RuntimeResult } from '../src/runtime/provider.js'

const fixtureModule = `
import fs from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export function createReadTool(cwd) {
  let uses = 0
  return {
    name: 'read', description: 'fixture', parameters: { type: 'object' },
    execute: async (_id, args) => {
      if (args.mode === 'large') return { content: [{ type: 'text', text: 'x'.repeat(2 * 1024 * 1024) }] }
      if (args.mode === 'bad-frame') process.stdout.write('null\\n')
      if (args.mode === 'oversize-unframed') process.stdout.write('z'.repeat(2 * 1024 * 1024 + 1))
      if (args.mode === 'crash') process.exit(1)
      return { content: [{ type: 'text', text: JSON.stringify({
        pid: process.pid, uses: ++uses, cwd: process.cwd(), home: process.env.HOME,
        secretPresent: 'RCM_PI_TEST_SECRET' in process.env,
      }) }] }
    },
  }
}

export function createBashTool(cwd) {
  return {
    name: 'bash', description: 'fixture', parameters: { type: 'object' },
    execute: async (_id, _args, signal) => {
      signal.throwIfAborted()
      const aborted = new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
      await fs.writeFile(path.join(cwd, 'started'), String(process.pid))
      await aborted
      await delay(25)
      await fs.writeFile(path.join(cwd, 'settled'), 'clean')
      return { content: [{ type: 'text', text: 'finished' }] }
    },
  }
}
`

async function setup(t: TestContext, options?: ConstructorParameters<typeof PiRuntimeProvider>[1], maxJobTimeoutMs = 10_000) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-pi-worker-'))
  const sdk = path.join(root, 'sdk')
  await fs.mkdir(sdk)
  await fs.writeFile(path.join(sdk, 'package.json'), JSON.stringify({ name: 'rcm-test-pi-sdk', main: 'index.mjs' }))
  await fs.writeFile(path.join(sdk, 'index.mjs'), fixtureModule)
  const provider = new PiRuntimeProvider({
    runtimeInstallPath: sdk,
    deploymentProfile: 'development',
    execBackend: 'local',
    maxJobTimeoutMs,
  }, options)
  t.after(async () => {
    await provider.shutdown()
    await fs.rm(root, { recursive: true, force: true })
  })

  async function open(id: string, readOnly = false): Promise<RuntimeHandle> {
    const checkoutDir = path.join(root, id)
    await fs.mkdir(checkoutDir, { recursive: true })
    return provider.openWorkspace({ workspaceId: id, checkoutDir, readOnly })
  }
  return { provider, open }
}

function text(result: RuntimeResult): string {
  const first = result.content[0]
  assert.ok(first?.type === 'text')
  return first.text
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw error
  }
}

async function until<T>(check: () => T | Promise<T>, failMessage: string): Promise<NonNullable<T>> {
  for (const end = Date.now() + 3000; Date.now() < end;) {
    const value = await check()
    if (value) return value
    await delay(10)
  }
  throw new Error(failMessage)
}

function startedPid(workspace: RuntimeHandle): Promise<number> {
  return until(async () => {
    try { return Number(await fs.readFile(path.join(workspace.checkoutDir, 'started'), 'utf8')) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
      throw error
    }
  }, 'Pi fixture never started')
}

test('Pi IPC framing preserves split UTF-8 and rejects oversize without a newline', () => {
  const stream = new PassThrough()
  const frames: string[] = []
  let oversize = false
  readPiFrames(stream, 4, (frame) => frames.push(frame), () => { oversize = true })
  const buffer = Buffer.from('é\na\n')
  stream.write(buffer.subarray(0, 1))
  stream.write(buffer.subarray(1))
  assert.deepEqual(frames, ['é', 'a'])
  stream.write('1234')
  assert.equal(oversize, false)
  stream.write('5')
  assert.equal(oversize, true)
  stream.end('\nignored\n')
  assert.deepEqual(frames, ['é', 'a'])
})

test('Pi reuses SDK tools only within a workspace, preserves per-call scope and reaps idle workers', { timeout: 10_000 }, async (t) => {
  const { provider, open } = await setup(t, { maxWorkers: 2, idleMs: 450 })
  const priorSecret = process.env.RCM_PI_TEST_SECRET
  process.env.RCM_PI_TEST_SECRET = 'fixture-only'
  t.after(() => {
    if (priorSecret === undefined) delete process.env.RCM_PI_TEST_SECRET
    else process.env.RCM_PI_TEST_SECRET = priorSecret
  })
  const first = await open('first')
  const readOnlyFirst = await open('first', true)
  const second = await open('second')
  const info = async (handle: RuntimeHandle) => JSON.parse(text(await provider.call(handle, { name: 'read', arguments: {} })))
  const a = await info(first)
  assert.deepEqual(a, {
    pid: a.pid, uses: 1, cwd: await fs.realpath(first.checkoutDir), home: first.checkoutDir, secretPresent: false,
  })
  const denied = await provider.call(readOnlyFirst, { name: 'bash', arguments: {} })
  assert.equal(denied.isError, true)
  assert.match(text(denied), /requires write scope/)
  assert.deepEqual(await info(readOnlyFirst), { ...a, uses: 2 })
  const b = await info(second)
  assert.notEqual(a.pid, b.pid)
  assert.equal(b.uses, 1)
  await until(() => !pidAlive(a.pid) && !pidAlive(b.pid), 'idle Pi workers did not exit')
  assert.equal((await info(first)).uses, 1)
})

test('Pi bounds active workers, reuses a cooperatively cancelled worker, and awaits abort settlement', { timeout: 10_000 }, async (t) => {
  const { provider, open } = await setup(t, { maxWorkers: 1 })
  const first = await open('first')
  const second = await open('second')
  const abort = new AbortController()
  const running = provider.call(first, { name: 'bash', arguments: {} }, abort.signal)
  const pid = await startedPid(first)
  const capacity = await provider.call(second, { name: 'read', arguments: {} })
  assert.equal(capacity.isError, true)
  assert.match(text(capacity), /pool is full/)
  abort.abort()
  const cancelled = await running
  assert.equal(cancelled.isError, true)
  assert.match(text(cancelled), /aborted/)
  assert.equal(await fs.readFile(path.join(first.checkoutDir, 'settled'), 'utf8'), 'clean')
  const recovered = JSON.parse(text(await provider.call(first, { name: 'read', arguments: {} })))
  assert.equal(recovered.pid, pid)
  const newWorker = JSON.parse(text(await provider.call(second, { name: 'read', arguments: {} })))
  assert.notEqual(newWorker.pid, pid)
  assert.equal(pidAlive(pid), false)
})

test('Pi shutdown is terminal, aborts an active SDK tool and reaps the worker', { timeout: 10_000 }, async (t) => {
  const { provider, open } = await setup(t)
  const first = await open('first')
  const second = await open('second')
  const running = provider.call(first, { name: 'bash', arguments: {} })
  const pid = await startedPid(first)
  const shutdown = provider.shutdown()
  assert.strictEqual(provider.shutdown(), shutdown)
  const late = await provider.call(second, { name: 'read', arguments: {} })
  assert.equal(late.isError, true)
  assert.match(text(late), /shutting down/)
  assert.match(text(await running), /shut down/)
  await shutdown
  assert.equal(await fs.readFile(path.join(first.checkoutDir, 'settled'), 'utf8'), 'clean')
  assert.equal(pidAlive(pid), false)
})

test('Pi correlates oversize input and output without hanging; broken replies do not crash the host', { timeout: 10_000 }, async (t) => {
  const { provider, open } = await setup(t)
  const workspace = await open('first')
  const call = (mode: string) => provider.call(workspace, { name: 'read', arguments: { mode } })
  const good = JSON.parse(text(await call('ok')))
  assert.match(text(await call('x'.repeat(4 * 1024 * 1024))), /input exceeded/)
  assert.match(text(await call('large')), /output exceeded/)
  assert.equal(JSON.parse(text(await call('ok'))).pid, good.pid)
  assert.match(text(await call('bad-frame')), /invalid response frame/)
  assert.equal(pidAlive(good.pid), false)
  const replacement = JSON.parse(text(await call('ok')))
  assert.notEqual(replacement.pid, good.pid)
  assert.match(text(await call('oversize-unframed')), /output exceeded/)
  assert.equal(pidAlive(replacement.pid), false)
  assert.match(text(await call('crash')), /exited unexpectedly/)
  assert.equal(JSON.parse(text(await call('ok'))).uses, 1)
})

test('Pi timeout signals the SDK and does not return before cooperative cleanup', { timeout: 10_000 }, async (t) => {
  const { provider, open } = await setup(t, undefined, 750)
  const workspace = await open('first')
  // Warm the worker, so the deadline tests tool cancellation rather than startup latency.
  const warm = await provider.call(workspace, { name: 'read', arguments: {} })
  assert.equal(warm.isError, undefined)
  const running = provider.call(workspace, { name: 'bash', arguments: {} })
  await startedPid(workspace)
  const timedOut = await running
  assert.equal(timedOut.isError, true)
  assert.match(text(timedOut), /timed out/)
  assert.equal(await fs.readFile(path.join(workspace.checkoutDir, 'settled'), 'utf8'), 'clean')
})
