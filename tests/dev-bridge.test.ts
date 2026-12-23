import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { adoptDevSession, createDevBridgeAgentAdapter, inspectDevSessions, intersectDevCatalog, listDevSessions, queryDevCatalog, releaseDevSession } from '../src/delegation/dev-bridge.js'
import { assertSafeStartup, loadConfig, type ServerConfig } from '../src/config.js'
import type { WorkspaceManager } from '../src/workspace/manager.js'

const workspaceId = `ws_${'a'.repeat(24)}`
const taskId = `agent_task_${'b'.repeat(24)}`
const sessionId = 'session-12345678-abcd-abcd-abcd-000000000001'
const bareSessionId = 'f3ef4b7e-862b-4b39-a35f-af348578209f'

async function config(socketPath: string) {
  return {
    deploymentProfile: 'isolated', execBackend: 'local', allowUnsandboxedExec: true, authMode: 'oauth21',
    oauthClientRegistry: '/etc/rcm-fixture-clients', workerIdentity: {
      socketPath: '/run/rcm-fixture/worker.sock', scratchDir: '/var/rcm-fixture/scratch', workspaceDir: '/var/rcm-fixture/workspaces', uid: 996,
    },
    agentDevBridge: { socketPath, models: ['fixture-model'], defaultModel: 'fixture-model' },
  } as unknown as ServerConfig
}

function lineServer(onStart: (line: Record<string, unknown>, socket: import('node:net').Socket) => void) {
  const server = createServer(socket => {
    let pending = ''
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      pending += chunk
      for (;;) {
        const newline = pending.indexOf('\n')
        if (newline < 0) break
        const line = pending.slice(0, newline)
        pending = pending.slice(newline + 1)
        if (line) onStart(JSON.parse(line), socket)
      }
    })
  })
  return server
}

async function withServer(handler: Parameters<typeof lineServer>[0], run: (socketPath: string) => Promise<void>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-dev-bridge-'))
  const socketPath = path.join(root, 'bridge.sock')
  const server = lineServer(handler)
  await new Promise<void>(resolve => server.listen(socketPath, resolve))
  try { await run(socketPath) } finally {
    await new Promise<void>(resolve => { server.close(() => resolve()) })
    await fs.rm(root, { recursive: true, force: true })
  }
}

test('dev DSH bridge requires an explicit model allowlist and no built-in model default', () => {
  const keys = ['AGENT_DSH_BRIDGE_SOCKET', 'AGENT_DSH_BRIDGE_MODELS', 'AGENT_DSH_BRIDGE_DEFAULT_MODEL', 'AGENT_DSH_RUNTIME_DIR']
  const saved = new Map(keys.map(key => [key, process.env[key]]))
  try {
    for (const key of keys) delete process.env[key]
    assert.equal(loadConfig().agentDevBridge, undefined)
    process.env.AGENT_DSH_BRIDGE_SOCKET = '/run/rcm-fixture/dev-bridge.sock'
    const loaded = loadConfig()
    assert.deepEqual(loaded.agentDevBridge, { socketPath: '/run/rcm-fixture/dev-bridge.sock', models: [], defaultModel: '' })
    assert.throws(() => assertSafeStartup({
      ...loaded, deploymentProfile: 'isolated', execBackend: 'local', allowUnsandboxedExec: true, authMode: 'oauth21',
      oauthClientRegistry: '/etc/rcm-fixture-clients', workerIdentity: {
        socketPath: '/run/rcm-fixture/worker.sock', scratchDir: '/var/rcm-fixture/scratch',
        workspaceDir: '/var/rcm-fixture/workspaces', uid: 996,
      },
    }), /dev DSH bridge/)
  } finally {
    for (const key of keys) {
      const value = saved.get(key)
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('dev DSH bridge maps session, progress, tool, approval and final result', async () => {
  await withServer((line, socket) => {
    assert.equal(line.type, 'start')
    assert.equal(line.taskId, taskId)
    assert.equal(line.workspaceId, workspaceId)
    assert.equal(line.prompt, 'fixture prompt')
    assert.equal(line.titleHint, 'Fixture workspace task')
    socket.write(JSON.stringify({ type: 'session', sessionId }) + '\n')
    socket.write(JSON.stringify({ type: 'progress', text: 'running' }) + '\n')
    socket.write(JSON.stringify({ type: 'tool', name: 'bash', status: 'started' }) + '\n')
    socket.write(JSON.stringify({ type: 'approval', text: 'native approval pending' }) + '\n')
    socket.end(JSON.stringify({ type: 'result', exitCode: 0, finalReport: 'fixture done' }) + '\n')
  }, async socketPath => {
    const adapter = createDevBridgeAgentAdapter(await config(socketPath), {} as WorkspaceManager)!
    const events: Array<{ kind: string }> = []
    const outcome = await adapter.run({
      taskId, principal: 'fixture-client',
      workspace: { id: workspaceId, checkoutDir: '/fixture/checkout', task: 'Fixture workspace task' } as any,
      sessionDirectory: '/fixture/session', model: 'fixture-model', prompt: 'fixture prompt', signal: new AbortController().signal,
      emit: event => { events.push(event); return Promise.resolve() },
    })
    assert.equal(outcome.exitCode, 0)
    assert.equal(outcome.finalReport, 'fixture done')
    assert.equal(outcome.failure, undefined)
    assert.ok(events.some(event => event.kind === 'session'))
    assert.ok(events.some(event => event.kind === 'approval'))
    assert.ok(events.some(event => event.kind === 'tool'))
  })
})

test('dev DSH bridge accepts legacy bare UUID native session identities', async () => {
  await withServer((_line, socket) => {
    socket.write(JSON.stringify({ type: 'session', sessionId: bareSessionId }) + '\n')
    socket.end(JSON.stringify({ type: 'result', exitCode: 0, finalReport: 'bare uuid compatible' }) + '\n')
  }, async socketPath => {
    const adapter = createDevBridgeAgentAdapter(await config(socketPath), {} as WorkspaceManager)!
    const events: Array<{ kind: string; nativeSessionId?: string }> = []
    const outcome = await adapter.run({
      taskId, principal: 'fixture-client', workspace: { id: workspaceId, checkoutDir: '/fixture/checkout' } as any,
      sessionDirectory: '/fixture/session', model: 'fixture-model', prompt: 'fixture prompt', signal: new AbortController().signal,
      emit: event => { events.push(event as { kind: string; nativeSessionId?: string }); return Promise.resolve() },
    })
    assert.equal(outcome.exitCode, 0)
    assert.equal(events.find(event => event.kind === 'session')?.nativeSessionId, bareSessionId)
  })
})

test('dev DSH session listing is paginated and client filters legacy flat responses', async () => {
  await withServer((line, socket) => {
    assert.equal(line.type, 'list')
    assert.equal(line.limit, 1)
    assert.equal(line.offset, 1)
    assert.equal(line.includeSubagent, false)
    socket.end(JSON.stringify({ type: 'sessions', paged: true, total: 2, offset: 1, count: 1, next_offset: null,
      sessions: [{ session_id: bareSessionId, cwd: '/srv/fixture-project', original_cwd: '/srv/fixture-project',
        updated_at: 123, running: false, agent_available: true, busy: false, queued_user_messages: 0,
        pending_input: [], blank: false, permission_preset: 'danger-full-access', title: 'Fixture title',
        model: { provider: 'fixture', model: 'fixture' },
        prompt: 'must not be returned', transcript: 'must not be returned' }] }) + '\n')
  }, async socketPath => {
    const page = await listDevSessions(socketPath, { limit: 1, offset: 1 })
    assert.equal(page.total, 2)
    assert.equal(page.next_offset, null)
    assert.deepEqual(page.sessions[0], {
      session_id: bareSessionId, cwd: '/srv/fixture-project', original_cwd: '/srv/fixture-project',
      workspace_id: undefined, cwd_changed: false, updated_at: 123, running: false, agent_available: true,
      busy: false, queued_user_messages: 0, pending_input: [], blank: false, origin: undefined,
      parent_session_id: undefined, format_status: undefined, permission_preset: 'danger-full-access',
      title: 'Fixture title',
      model: { provider: 'fixture', model: 'fixture' },
      model_state: {
        current: { provider: 'fixture', model: 'fixture' },
        current_source: 'unknown',
        last_used: null,
        source: 'legacy_bridge',
        freshness: 'unknown',
        as_of_seq: null,
      },
    })
    assert.ok(!JSON.stringify(page).includes('must not be returned'))
  })

  await withServer((_line, socket) => {
    socket.end(JSON.stringify({ type: 'sessions', sessions: [
      { session_id: bareSessionId, cwd: '/srv/fixture-project', updated_at: 5, running: false, agent_available: true, blank: false },
      { session_id: 'session-12345678-abcd-abcd-abcd-000000000002', cwd: '/srv/fixture-project', updated_at: 4, running: false, agent_available: true, blank: true },
      { session_id: 'session-12345678-abcd-abcd-abcd-000000000003', cwd: '/srv/fixture-project', updated_at: 3, running: false, agent_available: true, blank: false, origin: 'subagent' },
      { session_id: 'session-12345678-abcd-abcd-abcd-000000000004', cwd: '/tmp/test', updated_at: 2, running: false, agent_available: true, blank: false },
    ] }) + '\n')
  }, async socketPath => {
    const page = await listDevSessions(socketPath)
    assert.equal(page.total, 1)
    assert.equal(page.sessions[0].session_id, bareSessionId)
  })
})

test('dev DSH model state distinguishes current, last-used, source and freshness', async () => {
  await withServer((line, socket) => {
    assert.equal(line.type, 'list')
    socket.end(JSON.stringify({ type: 'sessions', paged: true, total: 1, offset: 0, count: 1, next_offset: null,
      sessions: [{
        session_id: bareSessionId, cwd: '/srv/fixture-project', updated_at: 123, running: false,
        agent_available: true, busy: false, queued_user_messages: 0, pending_input: [], blank: false,
        model: { provider: 'magpie', model: 'gpt-6.3-astra', reasoning_effort: 'high' },
        model_state: {
          current: { provider: 'magpie', model: 'gpt-6.3-astra', reasoning_effort: 'high' },
          current_source: 'pending_selection', last_used: { provider: 'deepseek-official', model: 'deepseek-flash' },
          source: 'dsh_session_list', freshness: 'live', as_of_seq: 7089,
        },
      }] }) + '\n')
  }, async socketPath => {
    const page = await listDevSessions(socketPath)
    const session = page.sessions[0]
    assert.deepEqual(session.model, { provider: 'magpie', model: 'gpt-6.3-astra', reasoning_effort: 'high' })
    assert.equal(session.model_state?.current_source, 'pending_selection')
    assert.deepEqual(session.model_state?.last_used, { provider: 'deepseek-official', model: 'deepseek-flash' })
    assert.equal(session.model_state?.source, 'dsh_session_list')
    assert.equal(session.model_state?.freshness, 'live')
    assert.equal(session.model_state?.as_of_seq, 7089)
  })

  await withServer((line, socket) => {
    assert.equal(line.type, 'session_meta')
    assert.deepEqual(line.sessionIds, [bareSessionId])
    socket.end(JSON.stringify({ type: 'session_meta', sessions: [{
      session_id: bareSessionId, found: true,
      model_state: {
        current: { provider: 'magpie', model: 'gpt-6.3-astra', reasoning_effort: 'high' },
        current_source: 'pending_selection', last_used: { provider: 'deepseek-official', model: 'deepseek-flash' },
        source: 'dsh_projection', freshness: 'live', as_of_seq: 7089,
      },
      permission_preset: 'danger-full-access', agent_preset: 'standard',
    }] }) + '\n')
  }, async socketPath => {
    const inspected = await inspectDevSessions(socketPath, [bareSessionId])
    const meta = inspected.get(bareSessionId)!
    assert.equal(meta.found, true)
    assert.equal(meta.model_state.current?.model, 'gpt-6.3-astra')
    assert.equal(meta.model_state.current_source, 'pending_selection')
    assert.equal(meta.model_state.last_used?.model, 'deepseek-flash')
    assert.equal(meta.model_state.source, 'dsh_projection')
    assert.equal(meta.model_state.freshness, 'live')
    assert.equal(meta.permission_preset, 'danger-full-access')
    assert.equal(meta.agent_preset, 'standard')
  })
})

test('dev DSH bridge binds a native session without changing cwd and supports explicit migration', async () => {
  await withServer((line, socket) => {
    assert.equal(line.type, 'adopt')
    assert.equal(line.sessionId, bareSessionId)
    assert.equal(line.workspaceId, undefined)
    assert.equal(line.migrateCwd, false)
    socket.end(JSON.stringify({ type: 'session', sessionId: bareSessionId, adopted: true, binding: 'native',
      cwd: '/srv/native-project', originalCwd: '/srv/native-project',
      model: { provider: 'fixture-provider', model: 'fixture-chat' },
      model_state: {
        current: { provider: 'fixture-provider', model: 'fixture-chat' },
        current_source: 'pending_selection', last_used: { provider: 'fixture-provider', model: 'fixture-old' },
        source: 'dsh_projection', freshness: 'live', as_of_seq: 42,
      },
      permissions: { preset: 'danger-full-access', sandbox: 'danger-full-access', approval: 'never' } }) + '\n')
  }, async socketPath => {
    const adopted = await adoptDevSession(socketPath, undefined, bareSessionId)
    assert.deepEqual(adopted, { nativeSessionId: bareSessionId, binding: 'native',
      cwd: '/srv/native-project', originalCwd: '/srv/native-project',
      model: { provider: 'fixture-provider', model: 'fixture-chat' },
      modelState: {
        current: { provider: 'fixture-provider', model: 'fixture-chat' },
        current_source: 'pending_selection',
        last_used: { provider: 'fixture-provider', model: 'fixture-old' },
        source: 'dsh_projection',
        freshness: 'live',
        as_of_seq: 42,
      },
      permissions: { preset: 'danger-full-access', sandbox: 'danger-full-access', approval: 'never' } })
    await assert.rejects(adoptDevSession(socketPath, undefined, 'not a session id'), /Invalid native DSH session ID/)
  })

  await withServer((line, socket) => {
    assert.equal(line.type, 'adopt')
    assert.equal(line.workspaceId, workspaceId)
    assert.equal(line.migrateCwd, true)
    socket.end(JSON.stringify({ type: 'session', sessionId: bareSessionId, adopted: true, binding: 'workspace',
      cwd: '/fixture/checkout', originalCwd: '/srv/native-project' }) + '\n')
  }, async socketPath => {
    const adopted = await adoptDevSession(socketPath, workspaceId, bareSessionId, true)
    assert.equal(adopted.binding, 'workspace')
    assert.equal(adopted.cwd, '/fixture/checkout')
    assert.equal(adopted.originalCwd, '/srv/native-project')
  })
})

test('dev DSH bridge unbinds a native session and optionally restores cwd', async () => {
  await withServer((line, socket) => {
    assert.equal(line.type, 'release')
    assert.equal(line.sessionId, bareSessionId)
    assert.equal(line.restoreCwd, true)
    socket.end(JSON.stringify({ type: 'released', sessionId: bareSessionId, restored: true,
      cwd: '/srv/native-project', originalCwd: '/srv/native-project',
      externalChange: false }) + '\n')
  }, async socketPath => {
    assert.deepEqual(await releaseDevSession(socketPath, bareSessionId, true), {
      nativeSessionId: bareSessionId, restored: true, cwd: '/srv/native-project',
      originalCwd: '/srv/native-project', externalChange: false,
    })
  })
})

test('dev DSH bridge starts a native-bound session without a workspace value', async () => {
  await withServer((line, socket) => {
    assert.equal(line.type, 'start')
    assert.equal(line.workspaceId, undefined)
    assert.equal(line.cwd, '/srv/native-project')
    socket.write(JSON.stringify({ type: 'session', sessionId: bareSessionId, binding: 'native',
      cwd: '/srv/native-project' }) + '\n')
    socket.end(JSON.stringify({ type: 'result', exitCode: 0, finalReport: 'native cwd ok' }) + '\n')
  }, async socketPath => {
    const adapter = createDevBridgeAgentAdapter(await config(socketPath), {} as WorkspaceManager)!
    const outcome = await adapter.run({ taskId, principal: 'fixture-client', nativeCwd: '/srv/native-project',
      sessionDirectory: '/fixture/session', nativeSessionId: bareSessionId, model: 'fixture-model', prompt: 'native cwd',
      signal: new AbortController().signal, emit: () => Promise.resolve() })
    assert.equal(outcome.exitCode, 0)
    assert.equal(outcome.finalReport, 'native cwd ok')
  })
})

test('dev DSH bridge preserves provider error code, status and sanitized message', async () => {
  await withServer((_line, socket) => {
    socket.write(JSON.stringify({ type: 'session', sessionId }) + '\n')
    socket.write(JSON.stringify({ type: 'failure', code: 'QUOTA', status: 402,
      message: 'Insufficient Balance; Authorization: Bearer super-secret-token' }) + '\n')
    socket.end(JSON.stringify({ type: 'result', exitCode: 1, failure: 'DSH turn failed: QUOTA (HTTP 402): Insufficient Balance',
      failureCode: 'QUOTA', failureStatus: 402 }) + '\n')
  }, async socketPath => {
    const adapter = createDevBridgeAgentAdapter(await config(socketPath), {} as WorkspaceManager)!
    const events: Array<{ kind: string; code?: string; status?: number; text?: string }> = []
    const outcome = await adapter.run({
      taskId, principal: 'fixture-client', workspace: { id: workspaceId, checkoutDir: '/fixture/checkout' } as any,
      sessionDirectory: '/fixture/session', model: 'fixture-model', prompt: 'fixture prompt', signal: new AbortController().signal,
      emit: event => { events.push(event as { kind: string; code?: string; status?: number; text?: string }); return Promise.resolve() },
    })
    assert.equal(outcome.exitCode, 1)
    assert.equal(outcome.failureCode, 'QUOTA')
    assert.equal(outcome.failureStatus, 402)
    assert.match(outcome.failure ?? '', /HTTP 402/)
    assert.deepEqual(events.find(event => event.kind === 'error'), {
      kind: 'error', code: 'QUOTA', status: 402, text: 'Insufficient Balance; Authorization=[redacted]',
    })
    assert.ok(!JSON.stringify({ outcome, events }).includes('super-secret-token'))
  })
})

test('dev DSH bridge cancellation is explicit and bounded', async () => {
  await withServer((line, socket) => {
    if (line.type === 'cancel') { socket.end(); return }
    socket.write(JSON.stringify({ type: 'session', sessionId }) + '\n')
  }, async socketPath => {
    const adapter = createDevBridgeAgentAdapter(await config(socketPath), {} as WorkspaceManager)!
    const controller = new AbortController()
    const run = adapter.run({ taskId, principal: 'fixture-client', workspace: { id: workspaceId, checkoutDir: '/fixture/checkout' } as any,
      sessionDirectory: '/fixture/session', model: 'fixture-model', prompt: 'fixture prompt', signal: controller.signal, emit: () => Promise.resolve() })
    await new Promise(resolve => setTimeout(resolve, 30))
    controller.abort()
    const outcome = await run
    assert.equal(outcome.exitCode, null)
    assert.match(outcome.failure ?? '', /cancelled|closed/i)
  })
})

test('dev DSH bridge supports >8 models, live host catalog intersection, presets and native reasoning efforts', async () => {
  const twelveModels = Array.from({ length: 12 }, (_, index) => `provider-a/model-${index + 1}`)
  const cfg = await config('/run/rcm-fixture/bridge.sock')
  cfg.agentDevBridge = {
    socketPath: '/run/rcm-fixture/bridge.sock',
    models: twelveModels,
    defaultModel: twelveModels[0]!,
    presets: ['standard', 'agy-native', 'agy-dsh-standard', 'agy-optimized-e2'],
    defaultPreset: 'standard',
  }
  const adapter12 = createDevBridgeAgentAdapter(cfg, {} as WorkspaceManager)!
  assert.equal(adapter12.models.length, 12)

  // Intersect allowlist with host catalog: never auto-opens unlisted models/presets, handles collisions & removed providers.
  const intersected = intersectDevCatalog({
    models: ['deepseek-flash', 'antigravity-acp/gemini-4-hydrogen', 'shared-model', 'removed-model'],
    defaultModel: 'removed-model',
    presets: ['standard', 'agy-dsh-standard', 'missing-preset'],
    defaultPreset: 'standard',
  }, {
    models: [
      { id: 'deepseek-flash', canonical: 'deepseek-official/deepseek-flash', provider: 'deepseek-official', model: 'deepseek-flash' },
      { id: 'antigravity-acp/gemini-4-hydrogen', canonical: 'antigravity-acp/gemini-4-hydrogen', provider: 'antigravity-acp', model: 'gemini-4-hydrogen',
        reasoning_efforts: ['low', 'high'], default_reasoning_effort: 'high' },
      { id: 'p1/shared-model', canonical: 'p1/shared-model', provider: 'p1', model: 'shared-model' },
      { id: 'p2/shared-model', canonical: 'p2/shared-model', provider: 'p2', model: 'shared-model' },
      { id: 'secret-host-model', canonical: 'secret/secret-host-model', provider: 'secret', model: 'secret-host-model' },
    ],
    default_model: 'deepseek-flash',
    default_canonical: 'deepseek-official/deepseek-flash',
    presets: [
      { id: 'standard', name: 'Standard', is_default: true },
      { id: 'agy-dsh-standard', name: 'AGY DSH Standard', is_default: false },
      { id: 'unlisted-host-preset', name: 'Unlisted', is_default: false },
    ],
    default_preset: null,
    host_default_preset: 'standard',
  })
  assert.deepEqual(intersected.models, ['deepseek-flash', 'antigravity-acp/gemini-4-hydrogen'])
  assert.equal(intersected.defaultModel, null, 'missing default model must not silently fall back to another model')
  assert.deepEqual(intersected.presets, ['standard', 'agy-dsh-standard'])
  assert.equal(intersected.defaultPreset, 'standard')

  let liveIncludesGemini = true
  const startPayloads: Record<string, unknown>[] = []
  await withServer((line, socket) => {
    if (line.type === 'catalog') {
      socket.end(JSON.stringify({
        type: 'catalog',
        models: [
          { id: 'deepseek-flash', canonical: 'deepseek-official/deepseek-flash', provider: 'deepseek-official', model: 'deepseek-flash' },
          ...(liveIncludesGemini ? [{
            id: 'gemini-4-hydrogen', canonical: 'antigravity-acp/gemini-4-hydrogen', provider: 'antigravity-acp', model: 'gemini-4-hydrogen',
            reasoning_efforts: ['low', 'high'], default_reasoning_effort: 'high',
          }] : []),
          { id: 'unlisted-host-model', canonical: 'extra/unlisted-host-model', provider: 'extra', model: 'unlisted-host-model' },
        ],
        default_model: 'deepseek-flash',
        default_canonical: 'deepseek-official/deepseek-flash',
        presets: [
          { id: 'standard', name: 'Standard', is_default: true },
          { id: 'agy-native', name: 'AGY Native', is_default: false },
          { id: 'agy-dsh-standard', name: 'AGY DSH Standard', is_default: false },
          { id: 'agy-optimized-e2', name: 'AGY Optimized E2', is_default: false },
          { id: 'unlisted-preset', name: 'Unlisted', is_default: false },
        ],
        default_preset: null,
        host_default_preset: 'standard',
      }) + '\n')
      return
    }
    startPayloads.push(line)
    socket.write(JSON.stringify({ type: 'session', sessionId, agentPreset: line.agentPreset }) + '\n')
    socket.end(JSON.stringify({ type: 'result', exitCode: 0, finalReport: 'ok' }) + '\n')
  }, async socketPath => {
    const liveCfg = await config(socketPath)
    liveCfg.agentDevBridge = {
      socketPath,
      models: ['deepseek-flash', 'antigravity-acp/gemini-4-hydrogen'],
      defaultModel: 'antigravity-acp/gemini-4-hydrogen',
      presets: ['standard', 'agy-native', 'agy-dsh-standard', 'agy-optimized-e2'],
    }
    const adapter = createDevBridgeAgentAdapter(liveCfg, {} as WorkspaceManager)!
    const catalogRes = await queryDevCatalog(socketPath)
    assert.equal(catalogRes.supported, true)
    const caps = await adapter.liveCapabilities!()
    assert.equal(caps.liveCatalog, true)
    assert.deepEqual(caps.models, ['deepseek-flash', 'antigravity-acp/gemini-4-hydrogen'])
    assert.equal(caps.defaultModel, 'antigravity-acp/gemini-4-hydrogen')
    assert.deepEqual(caps.presets, ['standard', 'agy-native', 'agy-dsh-standard', 'agy-optimized-e2'])

    const resolved = await adapter.resolveNewSession!({
      model: 'antigravity-acp/gemini-4-hydrogen',
      agentPreset: 'agy-dsh-standard',
      reasoningEffort: 'high',
    })
    assert.deepEqual(resolved, {
      model: 'antigravity-acp/gemini-4-hydrogen',
      agentPreset: 'agy-dsh-standard',
      reasoningEffort: 'high',
    })
    await assert.rejects(adapter.resolveNewSession!({ model: 'antigravity-acp/gemini-4-hydrogen', reasoningEffort: 'xhigh' }), /reasoning_effort/)
    await assert.rejects(adapter.resolveNewSession!({ model: 'deepseek-flash', reasoningEffort: 'low' }), /does not support reasoning_effort/)
    await assert.rejects(adapter.resolveNewSession!({ model: 'unlisted-host-model' }), /model is unavailable/i)
    await assert.rejects(adapter.resolveNewSession!({ model: 'deepseek-flash', agentPreset: 'unlisted-preset' }), /preset is unavailable/i)

    // Dynamic update: default provider disappears -> no silent fallback.
    liveIncludesGemini = false
    const updatedCaps = await adapter.liveCapabilities!()
    assert.deepEqual(updatedCaps.models, ['deepseek-flash'])
    assert.equal(updatedCaps.defaultModel, null)
    await assert.rejects(adapter.resolveNewSession!({}), /default DSH model is currently unavailable/)
    liveIncludesGemini = true

    const outcome = await adapter.run({
      taskId, principal: 'fixture-client', workspace: { id: workspaceId, checkoutDir: '/fixture/checkout' } as any,
      sessionDirectory: '/fixture/session', model: 'antigravity-acp/gemini-4-hydrogen',
      agentPreset: 'agy-dsh-standard', reasoningEffort: 'high',
      prompt: 'new session with preset and effort', signal: new AbortController().signal,
      emit: () => Promise.resolve(),
    })
    assert.equal(outcome.exitCode, 0)
    assert.equal(startPayloads[0]?.agentPreset, 'agy-dsh-standard')
    assert.equal(startPayloads[0]?.reasoningEffort, 'high')

    // Continuing an existing session keeps historical model label and rejects preset/effort overrides.
    await assert.rejects(adapter.run({
      taskId, principal: 'fixture-client', nativeCwd: '/srv/native',
      sessionDirectory: '/fixture/session', nativeSessionId: sessionId,
      model: 'historical-model-label', agentPreset: 'agy-native',
      prompt: 'bad resume override', signal: new AbortController().signal,
      emit: () => Promise.resolve(),
    }), /Cannot change agent_preset or reasoning_effort/)
    const resumed = await adapter.run({
      taskId, principal: 'fixture-client', nativeCwd: '/srv/native',
      sessionDirectory: '/fixture/session', nativeSessionId: sessionId,
      model: 'historical-model-label', prompt: 'continue existing session',
      signal: new AbortController().signal, emit: () => Promise.resolve(),
    })
    assert.equal(resumed.exitCode, 0)
    assert.equal(startPayloads[1]?.agentPreset, undefined)
    assert.equal(startPayloads[1]?.reasoningEffort, undefined)
  })
})

test('dev DSH bridge degrades cleanly when connected to an older bridge without catalog RPC', async () => {
  await withServer((line, socket) => {
    if (line.type === 'catalog') {
      socket.end(JSON.stringify({ type: 'error', code: 'INVALID_REQUEST', error: 'Invalid RCM bridge request.' }) + '\n')
      return
    }
    socket.end(JSON.stringify({ type: 'error', code: 'UNEXPECTED', error: 'unexpected' }) + '\n')
  }, async socketPath => {
    const adapter = createDevBridgeAgentAdapter(await config(socketPath), {} as WorkspaceManager)!
    const caps = await adapter.liveCapabilities!()
    assert.equal(caps.liveCatalog, false)
    assert.deepEqual(caps.models, ['fixture-model'])
    assert.deepEqual(await adapter.resolveNewSession!({}), { model: 'fixture-model' })
    await assert.rejects(adapter.resolveNewSession!({ agentPreset: 'standard' }), /does not support agent_preset/)
    await assert.rejects(adapter.resolveNewSession!({ reasoningEffort: 'high' }), /does not support agent_preset or reasoning_effort/)
  })
})
