import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { assertSafeStartup, loadConfig } from '../src/config.js'
import { createDshAgentAdapter } from '../src/delegation/dsh.js'
import { DshEvents } from '../src/delegation/dsh.js'
import { AgentManager, type AgentAdapter } from '../src/delegation/manager.js'
import { WorkspaceManager } from '../src/workspace/manager.js'
import { StateStore } from '../src/workspace/store.js'

const owner = 'fixture-owner'
const nativeId = 'session-12345678-abcd-abcd-abcd-000000000001'

async function fixture(t: TestContext, adapter: AgentAdapter) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-agent-manager-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const config = loadConfig({ dataDir: path.join(root, 'control'), workspaceDir: path.join(root, 'workspaces'),
    oauthClientRegistry: '', githubToken: 'fixture-private-github-key', authMode: 'oauth21', deploymentProfile: 'development',
    allowedRepos: ['demo/repo'], maxConcurrentJobs: 2, maxJobTimeoutMs: 12000, workspaceSharing: 'explicit' })
  const store = new StateStore(config.dataDir)
  await store.init()
  const workspaces = new WorkspaceManager(config, store)
  await workspaces.init()
  const setupWorkspace = async (suffix: string) => {
    const id = `ws_${suffix.repeat(24)}`
    const checkoutDir = path.join(config.workspaceDir, id, 'checkout')
    await fs.mkdir(checkoutDir, { recursive: true })
    await store.saveWorkspace({ id, repository: 'demo/repo', baseRef: 'main', baseCommit: 'fixture', branch: 'task/fixture', task: 'fixture',
      checkoutDir, createdAt: Date.now(), updatedAt: Date.now(), principal: owner })
    return id
  }
  const start = async () => {
    const manager = new AgentManager(config, workspaces, adapter)
    await manager.init()
    return manager
  }
  return { config, workspaces, setupWorkspace, start }
}

async function eventually<T>(read: () => Promise<T>, ready: (value: T) => boolean) {
  const end = Date.now() + 4000
  for (;;) {
    const result = await read()
    if (ready(result)) return result
    assert.ok(Date.now() < end, 'agent task did not settle')
    await delay(20)
  }
}

test('agent queue, permissions, run ownership, pagination and persisted native continuation', async t => {
  let allowHeld!: () => void
  let aborted = false
  const held = new Promise<void>(resolve => { allowHeld = resolve })
  const setup = await fixture(t, {
    id: 'dsh', models: ['fixture'], defaultModel: 'fixture',
    async run({ prompt, nativeSessionId, signal, emit }) {
      if (prompt === 'resume') assert.equal(nativeSessionId, nativeId)
      await emit({ kind: 'session', nativeSessionId: nativeId })
      await emit({ kind: 'tool', name: 'bash', command: 'test fixture', exitCode: 7 })
      await emit({ kind: 'progress', text: 'next' })
      if (prompt === 'hold') {
        const stop = () => { aborted = true }
        signal.addEventListener('abort', stop, { once: true })
        if (signal.aborted) stop()
        await held
        signal.removeEventListener('abort', stop)
      }
      return { exitCode: prompt === 'fail' ? 9 : 0, finalReport: `Final report ${nativeId} fixture-private-github-key` }
    },
  })
  const a = await setup.setupWorkspace('a'), b = await setup.setupWorkspace('b')
  let manager = await setup.start()
  t.after(async () => { allowHeld(); await manager.close() })
  const lock = await setup.workspaces.acquireWorkspaceLease(a, 'write')
  t.after(() => lock.release())
  const args = { workspaceId: a, prompt: 'hold', requestId: 'one' }
  const [submitted, retry] = await Promise.all([manager.submit(owner, args), manager.submit(owner, args)])
  assert.equal(submitted.task_id, retry.task_id)
  await assert.rejects(manager.submit(owner, { ...args, prompt: 'different' }), /different agent request/)
  await assert.rejects(manager.submit('other', args), /Owned workspace not found/)
  await assert.rejects(manager.status('other', submitted.task_id), /not found/)
  assert.equal((await manager.status(owner, submitted.task_id)).status, 'queued')
  const failed = await manager.submit(owner, { workspaceId: b, prompt: 'fail' })
  const fail = await eventually(() => manager.status(owner, failed.task_id), item => item.status === 'failed')
  assert.equal(fail.exit_code, 9)
  lock.release()
  const status = await eventually(() => manager.status(owner, submitted.task_id, { limit: 1 }), item => item.events.length > 0)
  assert.equal(status.has_more || status.total_events === 1, true)
  assert.equal(status.events[0].kind, 'tool')
  assert.equal('exit_code' in status.events[0] && status.events[0].exit_code, 7)
  await assert.rejects(manager.message(owner, submitted.session_id, 'resume'), /already active/)
  const cancel = await manager.cancel(owner, submitted.task_id)
  assert.equal(cancel.status, 'running')
  assert.equal(cancel.stop_requested, 'cancelled')
  assert.equal(aborted, true)
  assert.equal(setup.workspaces.tryAcquireWorkspaceWriteLease(a), null)
  allowHeld()
  const finished = await eventually(() => manager.status(owner, submitted.task_id, { cursor: 1 }), item => item.status === 'cancelled')
  assert.equal(finished.events[0].kind, 'progress')
  assert.equal(finished.exit_code, 0)
  assert.ok(!JSON.stringify(finished).includes(nativeId))
  assert.ok(!JSON.stringify(finished).includes('fixture-private-github-key'))
  await manager.close()
  manager = await setup.start()
  assert.equal((await manager.submit(owner, args)).task_id, submitted.task_id)
  const next = await manager.message(owner, submitted.session_id, 'resume')
  assert.equal(next.session_id, submitted.session_id)
  await eventually(() => manager.status(owner, next.task_id), v => v.status === 'completed')
  assert.ok((await manager.list(owner, a)).sessions.some(item => item.session_id === next.session_id && item.resumable))
})

test('headless completion requires both matching final event and a zero process exit', () => {
  const dsh = new DshEvents(undefined, 'fixture-upstream-secret')
  const push = (event: object) => dsh.event(JSON.stringify(event))
  assert.equal(push({ type: 'thinking', text: 'internal rationale' }), undefined)
  assert.equal(push({ type: 'session', sessionId: nativeId })?.kind, 'session')
  assert.match(dsh.outcome(0, null).failure ?? '', /without a final/)
  assert.equal(push({ type: 'tool_call', tool: 'bash', callId: 'abc', input: { command: 'fixture', sandbox_permissions: 'extra' } })?.kind, 'approval')
  assert.equal(push({ type: 'final', sessionId: nativeId, text: 'fixture-upstream-secret', reason: { kind: 'completed' } }), undefined)
  assert.ok(dsh.outcome(1, null).failure)
  assert.equal(dsh.outcome(0, null).finalReport, '[redacted]')
  assert.equal(dsh.outcome(0, null).failure, undefined)
  const spoof = new DshEvents(nativeId)
  spoof.event(JSON.stringify({ type: 'session', sessionId: 'session-12345678-abcd-abcd-abcd-000000000002' }))
  assert.ok(spoof.outcome(0, null).failure)
})


test('agent startup refuses ordinary full-access unless independently configured', async () => {
  const config = loadConfig({ deploymentProfile: 'isolated', execBackend: 'local', allowUnsandboxedExec: true,
    githubToken: 'fixture', allowedRepos: ['demo/repo'], githubApiBaseUrl: 'https://api.github.com', authMode: 'oauth21',
    oauthClientRegistry: '/var/rcm-fixture/clients', publicBaseUrl: 'http://127.0.0.1', host: '127.0.0.1',
    runtimeProvider: 'native', runtimeToolMode: 'compatible', modelBrokerSocket: '',
    agentDsh: { runtimeDir: '/opt/example-dsh', nodePath: '/opt/example-dsh/node', modelKeyFile: '/var/rcm-fixture/key',
      messagesUrl: 'https://example.test/v1/messages', models: ['fixture'] } })
  await assert.rejects(createDshAgentAdapter(config, {} as WorkspaceManager), /non-root isolated Linux|separate worker identity/)
  const invalidUid = { workspaceDir: config.workspaceDir, socketPath: '/run/test/worker.sock', scratchDir: '/var/rcm-fixture/scratch', uid: process.getuid?.() ?? 0 }
  assert.throws(() => assertSafeStartup({ ...config, workerIdentity: invalidUid }), /distinct identities/)
})
