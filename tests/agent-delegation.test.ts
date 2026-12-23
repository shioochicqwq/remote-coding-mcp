import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { assertSafeStartup, loadConfig } from '../src/config.js'
import { createManualClient } from '../src/auth/client-registry.js'
import { setWorkspaceGrant } from '../src/workspace/grants.js'
import { createDshAgentAdapter } from '../src/delegation/dsh.js'
import { DshEvents } from '../src/delegation/dsh.js'
import { AgentManager, type AgentAdapter } from '../src/delegation/manager.js'
import { DelegationStore } from '../src/delegation/store.js'
import { WorkspaceManager } from '../src/workspace/manager.js'
import { StateStore } from '../src/workspace/store.js'

const owner = 'fixture-owner'
const nativeId = 'session-12345678-abcd-abcd-abcd-000000000001'
const otherNativeId = 'session-12345678-abcd-abcd-abcd-000000000009'

async function fixture(t: TestContext, adapter: AgentAdapter, options: {
  devSessionClientIds?: string[]
  workspaceSharing?: 'all' | 'explicit'
} = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-agent-manager-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const config = loadConfig({ dataDir: path.join(root, 'control'), workspaceDir: path.join(root, 'workspaces'),
    oauthClientRegistry: '', githubToken: 'fixture-private-github-key', authMode: 'oauth21', deploymentProfile: 'development',
    allowedRepos: ['demo/repo'], maxConcurrentJobs: 2, maxJobTimeoutMs: 12000,
    workspaceSharing: options.workspaceSharing ?? 'explicit',
    agentDevBridge: { socketPath: '/run/rcm-fixture/dev-bridge.sock', models: ['fixture'], defaultModel: 'fixture' },
    devSessionClientIds: options.devSessionClientIds ?? [owner] })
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
  const start = async (activeAdapter = adapter) => {
    const manager = new AgentManager(config, workspaces, activeAdapter)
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
      await emit({ kind: 'session', nativeSessionId: prompt === 'fail' ? otherNativeId : nativeId })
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
  await manager.close()
  manager = await setup.start({ id: 'dsh', isolation: 'rcm_full_access_worker', models: ['fixture'], defaultModel: 'fixture',
    async run() { throw new Error('Session cannot be launched in a different execution mode') } })
  assert.equal((await manager.status(owner, next.task_id)).isolation, 'rcm_linux_bubblewrap')
  assert.ok((await manager.list(owner, a)).sessions.some(item => item.session_id === next.session_id && !item.resumable))
  await assert.rejects(manager.message(owner, next.session_id, 'resume'), /different execution mode/)
})

test('existing native sessions are explicitly bound, persisted and resumed without copying', async t => {
  const bareNativeId = 'f3ef4b7e-862b-4b39-a35f-af348578209f'
  const adopted: string[] = []
  const resumed: string[] = []
  const setup = await fixture(t, {
    id: 'dsh', isolation: 'existing_dev_harness', models: ['fixture'], defaultModel: 'fixture',
    async adoptSession({ nativeSessionId, workspaceId, migrateCwd }) {
      assert.equal(nativeSessionId, bareNativeId)
      assert.equal(migrateCwd, true)
      assert.ok(workspaceId?.startsWith('ws_'))
      adopted.push(nativeSessionId)
      return { nativeSessionId, binding: 'workspace' as const, cwd: '/fixture/checkout',
        originalCwd: '/srv/native-project',
        model: { provider: 'fixture-provider', model: 'fixture-chat' },
        modelState: {
          current: { provider: 'fixture-provider', model: 'fixture-chat' },
          current_source: 'pending_selection' as const,
          last_used: { provider: 'fixture-provider', model: 'fixture-old' },
          source: 'dsh_projection' as const,
          freshness: 'live' as const,
          as_of_seq: 42,
        } }
    },
    async run({ prompt, nativeSessionId, emit }) {
      assert.equal(nativeSessionId, bareNativeId)
      resumed.push(prompt)
      await emit({ kind: 'session', nativeSessionId: bareNativeId })
      return { exitCode: 0, finalReport: `continued ${prompt}` }
    },
  })
  const workspace = await setup.setupWorkspace('a')
  let manager = await setup.start()
  t.after(async () => { await manager.close() })
  assert.equal(manager.capabilities(owner).native_session_adoption, true)
  assert.equal(manager.capabilities('other').native_session_adoption, false)
  const first = await manager.adopt(owner, { workspaceId: workspace, nativeSessionId: bareNativeId, migrateCwd: true })
  assert.match(first.session_id, /^agent_session_[a-f0-9]{24}$/)
  assert.equal(first.workspace_id, workspace)
  assert.equal(first.adopted_existing_session, true)
  assert.equal(first.binding, 'workspace')
  assert.equal(first.migrated, true)
  assert.equal(first.original_cwd, '/srv/native-project')
  assert.equal(first.model_label, 'native:fixture-provider/fixture-chat')
  assert.equal(first.model_label_source, 'native_selection_at_adoption')
  assert.equal(first.model_label_matches_native, true)
  assert.deepEqual(first.native_model, { provider: 'fixture-provider', model: 'fixture-chat' })
  assert.deepEqual(first.native_model_state.current, { provider: 'fixture-provider', model: 'fixture-chat' })
  assert.deepEqual(first.native_model_state.last_used, { provider: 'fixture-provider', model: 'fixture-old' })
  assert.equal(first.native_model_state.source, 'dsh_projection')
  assert.equal(first.native_model_state.freshness, 'live')
  assert.equal(first.native_model_state.current_source, 'pending_selection')
  assert.equal(first.model_changed, false)
  const repeat = await manager.adopt(owner, { workspaceId: workspace, nativeSessionId: bareNativeId, migrateCwd: true })
  assert.equal(repeat.session_id, first.session_id)
  assert.equal(adopted.length, 1)
  await assert.rejects(manager.adopt('other', { workspaceId: workspace, nativeSessionId: bareNativeId }), /not authorized/)
  const turn = await manager.message(owner, first.session_id, 'after restart survives')
  const firstStatus = await eventually(() => manager.status(owner, turn.task_id), item => item.status === 'completed')
  assert.deepEqual(firstStatus.native_model, { provider: 'fixture-provider', model: 'fixture-chat' })
  assert.equal(firstStatus.model_label, 'native:fixture-provider/fixture-chat')
  assert.deepEqual(firstStatus.native_model_at_task_start, { provider: 'fixture-provider', model: 'fixture-chat' })
  assert.deepEqual(resumed, ['after restart survives'])
  await manager.close()
  manager = await setup.start()
  const resumedTurn = await manager.message(owner, first.session_id, 'resumed from durable binding')
  await eventually(() => manager.status(owner, resumedTurn.task_id), item => item.status === 'completed')
  assert.deepEqual(resumed, ['after restart survives', 'resumed from durable binding'])
  assert.ok(!JSON.stringify(await manager.list(owner, workspace)).includes(bareNativeId))
})

test('native model state separates current, last-used, task-start, and RCM label after a Web switch', async t => {
  const bareNativeId = '39969991-725f-4200-b2bc-02cc42899271'
  let switched = false
  const setup = await fixture(t, {
    id: 'dsh', isolation: 'existing_dev_harness', models: ['fixture'], defaultModel: 'fixture',
    async adoptSession({ nativeSessionId, migrateCwd }) {
      assert.equal(nativeSessionId, bareNativeId)
      assert.equal(migrateCwd, false)
      return { nativeSessionId, binding: 'native' as const, cwd: '/srv/native-project',
        originalCwd: '/srv/native-project',
        model: { provider: 'deepseek-official', model: 'deepseek-flash' },
        modelState: {
          current: { provider: 'deepseek-official', model: 'deepseek-flash' },
          current_source: 'last_used_request' as const,
          last_used: { provider: 'deepseek-official', model: 'deepseek-flash' },
          source: 'dsh_projection' as const,
          freshness: 'live' as const,
          as_of_seq: 10,
        } }
    },
    async inspectSessions(ids) {
      return new Map(ids.map(id => [id, {
        nativeSessionId: id,
        found: true,
        modelState: switched ? {
          current: { provider: 'magpie', model: 'gpt-6.3-astra', reasoningEffort: 'high' },
          current_source: 'pending_selection' as const,
          last_used: { provider: 'deepseek-official', model: 'deepseek-flash' },
          source: 'dsh_projection' as const,
          freshness: 'live' as const,
          as_of_seq: 99,
        } : {
          current: { provider: 'deepseek-official', model: 'deepseek-flash' },
          current_source: 'last_used_request' as const,
          last_used: { provider: 'deepseek-official', model: 'deepseek-flash' },
          source: 'dsh_projection' as const,
          freshness: 'live' as const,
          as_of_seq: 10,
        },
      }]))
    },
    async run({ prompt, nativeSessionId, emit }) {
      assert.equal(nativeSessionId, bareNativeId)
      await emit({ kind: 'session', nativeSessionId: bareNativeId })
      return { exitCode: 0, finalReport: `continued ${prompt}` }
    },
  })
  let manager = await setup.start()
  t.after(async () => { await manager.close() })
  const adopted = await manager.adopt(owner, { nativeSessionId: bareNativeId })
  assert.equal(adopted.model_label, 'native:deepseek-official/deepseek-flash')
  assert.equal(adopted.model_label_source, 'native_selection_at_adoption')
  assert.equal(adopted.native_model_state.last_used?.model, 'deepseek-flash')

  switched = true
  const refreshed = await manager.adopt(owner, { nativeSessionId: bareNativeId })
  assert.equal(refreshed.model_label, 'native:deepseek-official/deepseek-flash')
  assert.equal(refreshed.model_label_matches_native, false)
  assert.deepEqual(refreshed.native_model, { provider: 'magpie', model: 'gpt-6.3-astra', reasoningEffort: 'high' })
  assert.equal(refreshed.native_model_state.current_source, 'pending_selection')
  assert.equal(refreshed.native_model_state.last_used?.model, 'deepseek-flash')
  assert.equal(refreshed.native_model_state.freshness, 'live')
  assert.equal(refreshed.native_model_state.as_of_seq, 99)

  const turn = await manager.message(owner, adopted.session_id, 'after web model switch')
  const status = await eventually(() => manager.status(owner, turn.task_id), item => item.status === 'completed')
  assert.equal(status.model_label, 'native:deepseek-official/deepseek-flash')
  assert.deepEqual(status.native_model, { provider: 'magpie', model: 'gpt-6.3-astra', reasoningEffort: 'high' })
  assert.deepEqual(status.native_model_at_task_start, { provider: 'magpie', model: 'gpt-6.3-astra', reasoningEffort: 'high' })

  const listed = await manager.list(owner)
  const session = listed.sessions.find(item => item.session_id === adopted.session_id)!
  assert.equal(session.model_label, 'native:deepseek-official/deepseek-flash')
  assert.deepEqual(session.native_model, { provider: 'magpie', model: 'gpt-6.3-astra', reasoningEffort: 'high' })
  assert.equal(session.native_model_state.current_source, 'pending_selection')
})

test('allowlisted dev-session clients can share an existing workspace-bound native conversation', async t => {
  const sharedNativeId = 'session-12345678-abcd-abcd-abcd-000000000021'
  const runs: Array<{ principal: string; workspaceId?: string; prompt: string }> = []
  const setup = await fixture(t, {
    id: 'dsh', isolation: 'existing_dev_harness', models: ['fixture'], defaultModel: 'fixture',
    async adoptSession() { throw new Error('existing binding should be shared before adapter adoption') },
    async run({ principal, workspace, nativeSessionId, prompt, emit }) {
      assert.equal(nativeSessionId, prompt === 'owner initial' ? undefined : sharedNativeId)
      assert.ok(workspace)
      runs.push({ principal, workspaceId: workspace.id, prompt })
      await emit({ kind: 'session', nativeSessionId: sharedNativeId })
      return { exitCode: 0, finalReport: `completed ${prompt}` }
    },
  }, { devSessionClientIds: [owner, 'other'] })
  const workspace = await setup.setupWorkspace('a')
  let manager = await setup.start()
  t.after(async () => { await manager.close() })

  const initial = await manager.submit(owner, { workspaceId: workspace, prompt: 'owner initial' })
  await eventually(() => manager.status(owner, initial.task_id), item => item.status === 'completed')
  const owned = await manager.adopt(owner, { workspaceId: workspace, nativeSessionId: sharedNativeId })
  assert.equal(owned.session_id, initial.session_id)
  assert.equal(owned.access, 'owner')

  const shared = await manager.adopt('other', { nativeSessionId: sharedNativeId })
  assert.equal(shared.session_id, owned.session_id)
  assert.equal(shared.access, 'shared')
  assert.equal(shared.binding, 'workspace')
  assert.equal(shared.workspace_id, workspace)
  assert.equal(shared.workspace_association, workspace)
  assert.equal(shared.adopted_existing_session, true)
  assert.equal(shared.model_changed, false)
  assert.ok((await manager.list('other', workspace)).bindings.some(item => item.session_id === shared.session_id && item.access === 'shared'))
  await assert.rejects(manager.adopt('other', { nativeSessionId: sharedNativeId, workspaceId: workspace }), /Owned workspace not found/)
  await assert.rejects(manager.adopt('third', { nativeSessionId: sharedNativeId }), /not authorized/)

  const sharedTurn = await manager.message('other', shared.session_id, 'shared turn')
  const sharedStatus = await eventually(() => manager.status('other', sharedTurn.task_id), item => item.status === 'completed')
  assert.equal(sharedStatus.session_id, owned.session_id)
  assert.equal(sharedStatus.workspace_id, workspace)
  assert.deepEqual(runs.at(-1), { principal: 'other', workspaceId: workspace, prompt: 'shared turn' })
  await assert.rejects(manager.status('other', initial.task_id), /not found/)
  await assert.rejects(manager.status(owner, sharedTurn.task_id), /not found/)
  await assert.rejects(manager.unbind('other', shared.session_id), /not found/)

  const otherList = await manager.list('other', workspace)
  assert.ok(otherList.tasks.some(task => task.task_id === sharedTurn.task_id))
  assert.ok(!otherList.tasks.some(task => task.task_id === initial.task_id))
  assert.ok(otherList.sessions.some(session => session.session_id === owned.session_id && session.access === 'shared'))
  const ownerList = await manager.list(owner, workspace)
  assert.ok(ownerList.tasks.some(task => task.task_id === initial.task_id))
  assert.ok(!ownerList.tasks.some(task => task.task_id === sharedTurn.task_id))
  assert.ok(ownerList.sessions.some(session => session.session_id === owned.session_id && session.access === 'owner'))

  // Both principals survive a manager restart from the persisted shared binding.
  await manager.close()
  manager = await setup.start()
  const ownerAfterRestart = await manager.message(owner, owned.session_id, 'owner after restart')
  await eventually(() => manager.status(owner, ownerAfterRestart.task_id), item => item.status === 'completed')
  const sharedAfterRestart = await manager.message('other', shared.session_id, 'shared after restart')
  await eventually(() => manager.status('other', sharedAfterRestart.task_id), item => item.status === 'completed')
  assert.deepEqual(runs.slice(-2).map(run => ({ principal: run.principal, prompt: run.prompt })), [
    { principal: owner, prompt: 'owner after restart' },
    { principal: 'other', prompt: 'shared after restart' },
  ])
})

test('native sessions bind without a Git workspace, preserve cwd, and can be unbound without deleting history or tasks', async t => {
  const bareNativeId = 'f3ef4b7e-862b-4b39-a35f-af348578209f'
  const originalCwd = '/srv/native-project'
  let released = 0
  const setup = await fixture(t, {
    id: 'dsh', isolation: 'existing_dev_harness', models: ['fixture'], defaultModel: 'fixture',
    async adoptSession({ nativeSessionId, workspaceId, migrateCwd }) {
      assert.equal(nativeSessionId, bareNativeId)
      assert.equal(workspaceId, undefined)
      assert.equal(migrateCwd, false)
      return { nativeSessionId, binding: 'native' as const, cwd: originalCwd, originalCwd,
        model: { provider: 'fixture-provider', model: 'fixture-chat' },
        permissions: { preset: 'danger-full-access', sandbox: 'danger-full-access', approval: 'never' } }
    },
    async releaseSession({ nativeSessionId, restoreCwd }) {
      assert.equal(nativeSessionId, bareNativeId)
      assert.equal(restoreCwd, true)
      released++
      return { nativeSessionId, restored: true, cwd: originalCwd, originalCwd, externalChange: false }
    },
    async run({ prompt, nativeSessionId, workspace, nativeCwd, emit }) {
      assert.equal(nativeSessionId, bareNativeId)
      assert.equal(workspace, undefined)
      assert.equal(nativeCwd, originalCwd)
      await emit({ kind: 'session', nativeSessionId: bareNativeId })
      return { exitCode: 0, finalReport: `native continued ${prompt}` }
    },
  })
  let manager = await setup.start()
  t.after(async () => { await manager.close() })
  assert.equal(manager.capabilities(owner).native_session_unbind, true)
  await assert.rejects(manager.adopt('other', { nativeSessionId: bareNativeId }), /not authorized/)
  const adopted = await manager.adopt(owner, { nativeSessionId: bareNativeId })
  assert.equal(adopted.binding, 'native')
  assert.equal(adopted.migrated, false)
  assert.equal(adopted.workspace_id, null)
  assert.equal(adopted.cwd, originalCwd)
  assert.ok((await manager.list(owner)).bindings.some(item => item.session_id === adopted.session_id))
  assert.deepEqual(adopted.native_permissions, { preset: 'danger-full-access', sandbox: 'danger-full-access', approval: 'never' })
  const turn = await manager.message(owner, adopted.session_id, 'non-git cwd')
  const status = await eventually(() => manager.status(owner, turn.task_id), item => item.status === 'completed')
  assert.equal(status.binding, 'native')
  assert.equal(status.workspace_id, undefined)
  assert.equal(status.cwd, originalCwd)
  assert.equal(status.original_cwd, originalCwd)
  assert.ok((await manager.list(owner)).sessions.some(item => item.session_id === adopted.session_id && item.binding === 'native'))
  await manager.close()
  manager = await setup.start()
  const resumed = await manager.message(owner, adopted.session_id, 'after restart')
  await eventually(() => manager.status(owner, resumed.task_id), item => item.status === 'completed')
  const unbound = await manager.unbind(owner, adopted.session_id, { restoreCwd: true })
  assert.equal(unbound.cwd_restored, true)
  assert.equal(unbound.native_history_preserved, true)
  assert.equal(unbound.tasks_preserved, true)
  assert.equal(released, 1)
  assert.equal((await manager.status(owner, turn.task_id)).status, 'completed')
  await assert.rejects(manager.message(owner, adopted.session_id, 'must fail'), /session not found/i)
})

test('legacy workspace-bound session records can be unbound and safely restored', async t => {
  const legacySessionId = `agent_session_${'d'.repeat(24)}`
  const legacyNativeId = 'session-12345678-abcd-abcd-abcd-000000000010'
  let released = 0
  const setup = await fixture(t, {
    id: 'dsh', isolation: 'existing_dev_harness', models: ['fixture'], defaultModel: 'fixture',
    async releaseSession({ nativeSessionId, restoreCwd }) {
      assert.equal(nativeSessionId, legacyNativeId)
      assert.equal(restoreCwd, true)
      released++
      return { nativeSessionId, restored: true, cwd: '/srv/native-project',
        originalCwd: '/srv/native-project', externalChange: false }
    },
    async run() { throw new Error('not used') },
  })
  const store = new DelegationStore(setup.config.dataDir)
  await store.init(1024)
  await store.saveAgentSessions([{ id: legacySessionId, principal: owner,
    workspaceId: `ws_${'e'.repeat(24)}`, cwd: '/fixture/checkout', harness: 'dsh', model: 'fixture',
    isolation: 'existing_dev_harness', nativeId: legacyNativeId, createdAt: Date.now(), updatedAt: Date.now() }])
  const manager = await setup.start()
  t.after(async () => { await manager.close() })
  const result = await manager.unbind(owner, legacySessionId, { restoreCwd: true })
  assert.equal(result.binding, 'workspace')
  assert.equal(result.cwd_restored, true)
  assert.equal(result.native_history_preserved, true)
  assert.equal(released, 1)
})

test('provider failure code, HTTP status and bounded error event remain durable', async t => {
  const setup = await fixture(t, {
    id: 'dsh', models: ['fixture'], defaultModel: 'fixture',
    async run({ emit }) {
      await emit({ kind: 'session', nativeSessionId: nativeId })
      await emit({ kind: 'error', code: 'QUOTA', status: 402, text: 'Insufficient Balance' })
      return { exitCode: 1, failure: 'DSH turn failed: QUOTA (HTTP 402): Insufficient Balance', failureCode: 'QUOTA', failureStatus: 402 }
    },
  })
  const workspace = await setup.setupWorkspace('a')
  let manager = await setup.start()
  t.after(async () => { await manager.close() })
  const task = await manager.submit(owner, { workspaceId: workspace, prompt: 'provider failure' })
  const failed = await eventually(() => manager.status(owner, task.task_id), item => item.status === 'failed')
  assert.equal(failed.failure_code, 'QUOTA')
  assert.equal(failed.failure_status, 402)
  assert.match(failed.failure ?? '', /HTTP 402/)
  assert.deepEqual(failed.events.find(event => event.kind === 'error'), {
    kind: 'error', cursor: 1, at: failed.events.find(event => event.kind === 'error')!.at,
    code: 'QUOTA', status: 402, text: 'Insufficient Balance',
  })
  await manager.close()
  manager = await setup.start()
  const persisted = await manager.status(owner, task.task_id)
  assert.equal(persisted.failure_code, 'QUOTA')
  assert.equal(persisted.failure_status, 402)
})

test('only execution consumes optional deadlines; queueing, concurrency and cancellation are unchanged', async t => {
  const active = new Set<string>()
  const releases = new Map<string, () => void>()
  const setup = await fixture(t, {
    id: 'dsh', models: ['fixture'], defaultModel: 'fixture',
    async run({ prompt, emit, signal }) {
      if (prompt === 'continuation') await emit({ kind: 'session', nativeSessionId: nativeId })
      active.add(prompt)
      await new Promise<void>(resolve => {
        releases.set(prompt, resolve)
        signal.addEventListener('abort', () => resolve(), { once: true })
      })
      active.delete(prompt)
      return { exitCode: 0 }
    },
  })
  const [a, b, c, d] = await Promise.all(['a', 'b', 'c', 'd'].map(setup.setupWorkspace))
  const mgr = await setup.start()
  const lease = await setup.workspaces.acquireWorkspaceLease(d, 'write')
  t.after(async () => { lease.release(); for (const release of releases.values()) release(); await mgr.close() })
  const status = (task: { task_id: string }) => mgr.status(owner, task.task_id)
  const unbounded = await mgr.submit(owner, { workspaceId: a, prompt: 'continuation' })
  const long = await mgr.submit(owner, { workspaceId: b, prompt: 'over-node-timer-limit', timeoutMs: Number.MAX_SAFE_INTEGER })
  await eventually(async () => active.size, n => n === 2)
  const queued = await mgr.submit(owner, { workspaceId: c, prompt: 'timed-run', timeoutMs: 200 })
  const lockWait = await mgr.submit(owner, { workspaceId: d, prompt: 'waiting-for-lock', timeoutMs: 200 })
  const same = await mgr.submit(owner, { workspaceId: a, prompt: 'same-workspace', timeoutMs: 200 })
  await delay(350)
  assert.equal(mgr.capabilities().limits.max_timeout_ms, null)
  assert.equal(mgr.capabilities().limits.default_timeout_ms, null)
  assert.equal(mgr.capabilities().limits.max_running, 2)
  for (const task of [queued, lockWait, same]) {
    assert.equal((await status(task)).status, 'queued')
    assert.equal((await status(task)).started_at, null)
  }
  assert.equal((await status(unbounded)).timeout_ms, null)
  assert.equal((await status(long)).timeout_ms, Number.MAX_SAFE_INTEGER)
  assert.equal(active.size, 2)
  await mgr.cancel(owner, unbounded.task_id)
  await mgr.cancel(owner, same.task_id)
  const ran = await eventually(() => status(queued), s => s.status === 'timed_out')
  assert.ok(ran.started_at !== null && ran.started_at - ran.created_at > 200)
  assert.equal((await status(unbounded)).status, 'cancelled')
  assert.equal((await status(same)).status, 'cancelled')
  assert.equal((await status(lockWait)).status, 'queued')
  lease.release()
  await eventually(async () => active.has('waiting-for-lock'), Boolean)
  releases.get('waiting-for-lock')!()
  await eventually(() => status(lockWait), s => s.status === 'completed')
  const follow = await mgr.message(owner, unbounded.session_id, 'resume without timeout')
  await eventually(async () => active.has('resume without timeout'), Boolean)
  assert.equal((await status(follow)).timeout_ms, null)
  await mgr.cancel(owner, follow.task_id)
  await mgr.cancel(owner, long.task_id)
  await eventually(() => status(long), s => s.status === 'cancelled')
  await assert.rejects(mgr.submit(owner, { workspaceId: a, prompt: 'x', timeoutMs: 0 }), /integer/)
  await assert.rejects(mgr.submit(owner, { workspaceId: a, prompt: 'x', timeoutMs: Number.MAX_SAFE_INTEGER + 1 }), /integer/)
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
    runtimeProvider: 'native', runtimeToolMode: 'compatible',
    agentDsh: { runtimeDir: '/opt/example-dsh', nodePath: '/opt/example-dsh/node', modelKeyFile: '/var/rcm-fixture/key',
      messagesUrl: 'https://example.test/v1/messages', models: ['fixture'] } })
  await assert.rejects(createDshAgentAdapter(config, {} as WorkspaceManager), /non-root isolated Linux|separate worker identity/)
  const invalidUid = { workspaceDir: config.workspaceDir, socketPath: '/run/test/worker.sock', scratchDir: '/var/rcm-fixture/scratch', uid: process.getuid?.() ?? 0 }
  assert.throws(() => assertSafeStartup({ ...config, workerIdentity: invalidUid }), /distinct identities/)
})

test('agent manager passes agent_preset and reasoning_effort only on new sessions and preserves existing sessions', async t => {
  const seenRuns: Array<{ nativeSessionId?: string; model: string; agentPreset?: string; reasoningEffort?: string }> = []
  const setup = await fixture(t, {
    id: 'dsh', isolation: 'existing_dev_harness', models: ['antigravity-acp/gemini-4-hydrogen', 'deepseek-flash'],
    defaultModel: 'deepseek-flash', presets: ['standard', 'agy-dsh-standard'],
    async liveCapabilities() {
      return {
        models: ['antigravity-acp/gemini-4-hydrogen', 'deepseek-flash'],
        defaultModel: 'deepseek-flash',
        presets: ['standard', 'agy-dsh-standard'],
        liveCatalog: true,
      }
    },
    async resolveNewSession({ model, agentPreset, reasoningEffort }) {
      const selected = model ?? 'deepseek-flash'
      if (selected !== 'antigravity-acp/gemini-4-hydrogen' && selected !== 'deepseek-flash') throw new Error('Agent model is unavailable.')
      if (agentPreset && !['standard', 'agy-dsh-standard'].includes(agentPreset)) throw new Error('Agent preset is unavailable.')
      if (reasoningEffort && (selected !== 'antigravity-acp/gemini-4-hydrogen' || !['low', 'high'].includes(reasoningEffort))) {
        throw new Error('Unsupported reasoning_effort.')
      }
      return { model: selected, ...(agentPreset ? { agentPreset } : {}), ...(reasoningEffort ? { reasoningEffort } : {}) }
    },
    async run({ nativeSessionId, model, agentPreset, reasoningEffort, emit }) {
      seenRuns.push({ nativeSessionId, model, agentPreset, reasoningEffort })
      await emit({ kind: 'session', nativeSessionId: nativeId })
      return { exitCode: 0, finalReport: 'ok' }
    },
  })
  const ws = await setup.setupWorkspace('a')
  const manager = await setup.start()
  t.after(async () => { await manager.close() })

  const liveCaps = await manager.getCapabilities(owner)
  assert.equal(liveCaps.harnesses[0]?.id, 'dsh')
  assert.deepEqual((liveCaps.harnesses[0] as any)?.presets, ['standard', 'agy-dsh-standard'])

  await assert.rejects(manager.submit(owner, { workspaceId: ws, prompt: 'bad effort', model: 'deepseek-flash', reasoningEffort: 'high' }), /reasoning_effort/)
  await assert.rejects(manager.submit(owner, { workspaceId: ws, prompt: 'bad preset', model: 'deepseek-flash', agentPreset: 'unlisted' }), /preset is unavailable/i)

  const first = await manager.submit(owner, {
    workspaceId: ws, prompt: 'start with preset and effort', model: 'antigravity-acp/gemini-4-hydrogen',
    agentPreset: 'agy-dsh-standard', reasoningEffort: 'high', requestId: 'preset-req-1',
  })
  assert.equal(first.agent_preset, 'agy-dsh-standard')
  assert.equal(first.reasoning_effort, 'high')
  // Idempotent retry with same request_id + preset/effort succeeds; different preset conflicts.
  const retry = await manager.submit(owner, {
    workspaceId: ws, prompt: 'start with preset and effort', model: 'antigravity-acp/gemini-4-hydrogen',
    agentPreset: 'agy-dsh-standard', reasoningEffort: 'high', requestId: 'preset-req-1',
  })
  assert.equal(retry.task_id, first.task_id)
  await assert.rejects(manager.submit(owner, {
    workspaceId: ws, prompt: 'start with preset and effort', model: 'antigravity-acp/gemini-4-hydrogen',
    agentPreset: 'standard', reasoningEffort: 'high', requestId: 'preset-req-1',
  }), /different agent request/)

  const completed = await eventually(() => manager.status(owner, first.task_id), item => item.status === 'completed')
  assert.equal(completed.agent_preset, 'agy-dsh-standard')
  assert.equal(completed.reasoning_effort, 'high')
  assert.deepEqual(seenRuns[0], {
    nativeSessionId: undefined,
    model: 'antigravity-acp/gemini-4-hydrogen',
    agentPreset: 'agy-dsh-standard',
    reasoningEffort: 'high',
  })

  // Continuing the existing session rejects preset/effort overrides and does not re-send them.
  await assert.rejects(manager.submit(owner, {
    workspaceId: ws, sessionId: first.session_id, prompt: 'override preset', agentPreset: 'standard',
  }), /Cannot change agent_preset or reasoning_effort/)
  await assert.rejects(manager.submit(owner, {
    workspaceId: ws, sessionId: first.session_id, prompt: 'override effort', reasoningEffort: 'low',
  }), /Cannot change agent_preset or reasoning_effort/)
  const second = await manager.message(owner, first.session_id, 'follow-up turn')
  await eventually(() => manager.status(owner, second.task_id), item => item.status === 'completed')
  assert.deepEqual(seenRuns[1], {
    nativeSessionId: nativeId,
    model: 'antigravity-acp/gemini-4-hydrogen',
    agentPreset: undefined,
    reasoningEffort: undefined,
  })
})

test('legacy persisted antigravity tasks and sessions remain readable, non-resumable and never advertised', async t => {
  const legacyWorkspaceSessionId = `agent_session_${'1'.repeat(24)}`
  const legacyWorkspaceTaskId = `agent_task_${'1'.repeat(24)}`
  const legacyNativeSessionId = `agent_session_${'2'.repeat(24)}`
  const legacyNativeTaskId = `agent_task_${'2'.repeat(24)}`
  const legacyNativeIdA = 'agy-legacy-session-0001'
  const legacyNativeIdB = 'agy-legacy-session-0002'
  let dshRunCalls = 0
  const setup = await fixture(t, {
    id: 'dsh', isolation: 'existing_dev_harness', models: ['fixture'], defaultModel: 'fixture',
    async run() { dshRunCalls++; return { exitCode: 0, finalReport: 'should not run' } },
  })
  const ws = await setup.setupWorkspace('a')
  const store = new DelegationStore(setup.config.dataDir)
  await store.init(1024)
  await store.saveAgentSessions([
    {
      id: legacyWorkspaceSessionId, principal: owner, binding: 'workspace', workspaceId: ws,
      cwd: path.join(setup.config.workspaceDir, ws, 'checkout'), originalCwd: path.join(setup.config.workspaceDir, ws, 'checkout'),
      harness: 'antigravity', model: 'native-default', isolation: 'existing_dev_harness',
      nativeId: legacyNativeIdA, createdAt: 1000, updatedAt: 1001,
    },
    {
      id: legacyNativeSessionId, principal: owner, binding: 'native',
      cwd: '/srv/legacy-native-project', originalCwd: '/srv/legacy-native-project',
      harness: 'antigravity', model: 'native-default', isolation: 'existing_dev_harness',
      nativeId: legacyNativeIdB, createdAt: 2000, updatedAt: 2001,
    },
  ])
  await store.save({
    id: legacyWorkspaceTaskId, sessionId: legacyWorkspaceSessionId, binding: 'workspace', workspaceId: ws,
    cwd: path.join(setup.config.workspaceDir, ws, 'checkout'), principal: owner, harness: 'antigravity',
    model: 'native-default', isolation: 'existing_dev_harness', status: 'completed',
    createdAt: 1000, startedAt: 1001, endedAt: 1002, timeoutMs: 0, exitCode: 0, signal: null,
    finalReport: 'legacy workspace summary', fingerprint: 'a'.repeat(64), events: [], outputCapped: false,
    nativeSessionId: legacyNativeIdA,
  }, true)
  await store.save({
    id: legacyNativeTaskId, sessionId: legacyNativeSessionId, binding: 'native',
    cwd: '/srv/legacy-native-project', principal: owner, harness: 'antigravity',
    model: 'native-default', isolation: 'existing_dev_harness', status: 'running',
    createdAt: 2000, startedAt: 2001, endedAt: null, timeoutMs: 0, exitCode: null, signal: null,
    fingerprint: 'b'.repeat(64), events: [], outputCapped: false, nativeSessionId: legacyNativeIdB,
  }, true)

  const manager = await setup.start()
  t.after(async () => { await manager.close() })

  const caps = await manager.getCapabilities(owner)
  assert.deepEqual(caps.harnesses.map(h => h.id), ['dsh'])

  // Owner can still inspect both workspace-bound and native-bound legacy records.
  const wsStatus = await manager.status(owner, legacyWorkspaceTaskId)
  assert.equal(wsStatus.harness, 'antigravity')
  assert.equal(wsStatus.status, 'completed')
  assert.equal(wsStatus.final_report, 'legacy workspace summary')
  assert.equal((wsStatus as any).legacy_harness, true)
  assert.equal((wsStatus as any).resumable, false)

  const nativeStatus = await manager.status(owner, legacyNativeTaskId)
  assert.equal(nativeStatus.harness, 'antigravity')
  assert.equal(nativeStatus.status, 'interrupted')
  assert.equal((nativeStatus as any).legacy_harness, true)
  assert.equal((nativeStatus as any).resumable, false)

  // Other principals cannot access legacy records.
  await assert.rejects(manager.status('other', legacyWorkspaceTaskId), /not found/)
  await assert.rejects(manager.status('other', legacyNativeTaskId), /not found/)
  assert.equal((await manager.list('other')).tasks.length, 0)

  const listed = await manager.list(owner)
  assert.equal(listed.tasks.length, 2)
  const listedSessions = listed.sessions
  assert.equal(listedSessions.length, 2)
  for (const row of listedSessions) {
    assert.equal(row.harness, 'antigravity')
    assert.equal(row.resumable, false)
    assert.equal((row as any).legacy_harness, true)
    assert.match((row as any).non_resumable_reason ?? '', /removed|read-only/)
  }

  // Submitting, resuming, or unbinding legacy antigravity sessions is rejected without falling back to DSH.
  await assert.rejects(manager.submit(owner, { workspaceId: ws, harness: 'antigravity', prompt: 'new legacy' }), /unavailable/)
  await assert.rejects(manager.message(owner, legacyWorkspaceSessionId, 'resume ws'), /read-only|cannot be resumed/)
  await assert.rejects(manager.message(owner, legacyNativeSessionId, 'resume native'), /read-only|cannot be resumed/)
  await assert.rejects(manager.unbind(owner, legacyNativeSessionId), /read-only|preserved/)
  assert.equal(dshRunCalls, 0, 'legacy antigravity requests must never be routed onto DSH')
})

test('registered clients can delegate on an authorized shared checkout without taking ownership', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-shared-agent-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const registry = path.join(root, 'clients')
  await fs.mkdir(registry, { mode: 0o700 })
  const first = await createManualClient(registry, 'First', 'https://example.test/first', path.join(root, 'first.json'))
  const second = await createManualClient(registry, 'Second', 'https://example.test/second', path.join(root, 'second.json'))
  const config = loadConfig({ dataDir: path.join(root, 'control'), workspaceDir: path.join(root, 'workspaces'),
    oauthClientRegistry: registry, authMode: 'oauth21', deploymentProfile: 'isolated',
    execBackend: 'local', allowUnsandboxedExec: true, workspaceSharing: 'explicit', allowedRepos: ['demo/repo'],
    agentDevBridge: { socketPath: '/run/rcm-fixture/dev-bridge.sock', models: ['fixture'], defaultModel: 'fixture' } })
  const store = new StateStore(config.dataDir)
  await store.init()
  const workspaces = new WorkspaceManager(config, store)
  await workspaces.init()
  const id = 'ws_' + 'a'.repeat(24)
  const checkoutDir = path.join(config.workspaceDir, id, 'checkout')
  await fs.mkdir(checkoutDir, { recursive: true })
  const ws = { id, repository: 'demo/repo', baseRef: 'main', baseCommit: 'fixture', branch: 'task/fixture', task: 'fixture',
    checkoutDir, createdAt: Date.now(), updatedAt: Date.now(), principal: first }
  await store.saveWorkspace(ws)
  const manager = new AgentManager(config, workspaces, {
    id: 'dsh', models: ['fixture'], defaultModel: 'fixture',
    async snapshot() { return { changes: [] } },
    async run({ principal, workspace, emit }) {
      assert.equal(principal, second)
      assert.equal(workspace?.principal, first)
      await emit({ kind: 'session', nativeSessionId: nativeId })
      return { exitCode: 0 }
    },
  })
  await manager.init()
  t.after(() => manager.close())
  await assert.rejects(manager.submit(second, { workspaceId: id, prompt: 'test' }), /not found/)
  await setWorkspaceGrant(registry, ws, second, true)
  const started = await manager.submit(second, { workspaceId: id, prompt: 'test' })
  await eventually(() => manager.status(second, started.task_id), item => item.status === 'completed')
  assert.ok((await manager.list(second, id)).sessions.some(item => item.session_id === started.session_id))
  assert.equal((await manager.list(first, id)).tasks.length, 0)
  await setWorkspaceGrant(registry, ws, second, false)
  await assert.rejects(manager.message(second, started.session_id, 'revoked'), /not found/)
})
