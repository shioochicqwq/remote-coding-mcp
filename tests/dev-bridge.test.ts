import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { adoptDevSession, createDevBridgeAgentAdapter, listDevSessions, releaseDevSession } from '../src/delegation/dev-bridge.js'
import type { ServerConfig } from '../src/config.js'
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
    agentDevBridge: { socketPath, models: ['gpt-6.2-sol'], defaultModel: 'gpt-6.2-sol' },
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

test('dev DSH bridge maps session, progress, tool, approval and final result', async () => {
  await withServer((line, socket) => {
    assert.equal(line.type, 'start')
    assert.equal(line.taskId, taskId)
    assert.equal(line.workspaceId, workspaceId)
    assert.equal(line.prompt, 'fixture prompt')
    socket.write(JSON.stringify({ type: 'session', sessionId }) + '\n')
    socket.write(JSON.stringify({ type: 'progress', text: 'running' }) + '\n')
    socket.write(JSON.stringify({ type: 'tool', name: 'bash', status: 'started' }) + '\n')
    socket.write(JSON.stringify({ type: 'approval', text: 'native approval pending' }) + '\n')
    socket.end(JSON.stringify({ type: 'result', exitCode: 0, finalReport: 'fixture done' }) + '\n')
  }, async socketPath => {
    const adapter = createDevBridgeAgentAdapter(await config(socketPath), {} as WorkspaceManager)!
    const events: Array<{ kind: string }> = []
    const outcome = await adapter.run({
      taskId, principal: 'fixture-client', workspace: { id: workspaceId, checkoutDir: '/fixture/checkout' } as any,
      sessionDirectory: '/fixture/session', model: 'gpt-6.2-sol', prompt: 'fixture prompt', signal: new AbortController().signal,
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
      sessionDirectory: '/fixture/session', model: 'gpt-6.2-sol', prompt: 'fixture prompt', signal: new AbortController().signal,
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
      sessions: [{ session_id: bareSessionId, cwd: '/home/dev/project', original_cwd: '/home/dev/project',
        updated_at: 123, running: false, agent_available: true, busy: false, queued_user_messages: 0,
        pending_input: [], blank: false, permission_preset: 'danger-full-access', title: 'Fixture title',
        model: { provider: 'fixture', model: 'fixture' },
        prompt: 'must not be returned', transcript: 'must not be returned' }] }) + '\n')
  }, async socketPath => {
    const page = await listDevSessions(socketPath, { limit: 1, offset: 1 })
    assert.equal(page.total, 2)
    assert.equal(page.next_offset, null)
    assert.deepEqual(page.sessions[0], {
      session_id: bareSessionId, cwd: '/home/dev/project', original_cwd: '/home/dev/project',
      workspace_id: undefined, cwd_changed: false, updated_at: 123, running: false, agent_available: true,
      busy: false, queued_user_messages: 0, pending_input: [], blank: false, origin: undefined,
      parent_session_id: undefined, format_status: undefined, permission_preset: 'danger-full-access',
      title: 'Fixture title',
      model: { provider: 'fixture', model: 'fixture' },
    })
    assert.ok(!JSON.stringify(page).includes('must not be returned'))
  })

  await withServer((_line, socket) => {
    socket.end(JSON.stringify({ type: 'sessions', sessions: [
      { session_id: bareSessionId, cwd: '/home/dev/project', updated_at: 5, running: false, agent_available: true, blank: false },
      { session_id: 'session-12345678-abcd-abcd-abcd-000000000002', cwd: '/home/dev/project', updated_at: 4, running: false, agent_available: true, blank: true },
      { session_id: 'session-12345678-abcd-abcd-abcd-000000000003', cwd: '/home/dev/project', updated_at: 3, running: false, agent_available: true, blank: false, origin: 'subagent' },
      { session_id: 'session-12345678-abcd-abcd-abcd-000000000004', cwd: '/tmp/test', updated_at: 2, running: false, agent_available: true, blank: false },
    ] }) + '\n')
  }, async socketPath => {
    const page = await listDevSessions(socketPath)
    assert.equal(page.total, 1)
    assert.equal(page.sessions[0].session_id, bareSessionId)
  })
})

test('dev DSH bridge binds a native session without changing cwd and supports explicit migration', async () => {
  await withServer((line, socket) => {
    assert.equal(line.type, 'adopt')
    assert.equal(line.sessionId, bareSessionId)
    assert.equal(line.workspaceId, undefined)
    assert.equal(line.migrateCwd, false)
    socket.end(JSON.stringify({ type: 'session', sessionId: bareSessionId, adopted: true, binding: 'native',
      cwd: '/home/dev/ops/schoolfree-migration', originalCwd: '/home/dev/ops/schoolfree-migration',
      model: { provider: 'deepseek-official', model: 'deepseek-chat' },
      permissions: { preset: 'danger-full-access', sandbox: 'danger-full-access', approval: 'never' } }) + '\n')
  }, async socketPath => {
    const adopted = await adoptDevSession(socketPath, undefined, bareSessionId)
    assert.deepEqual(adopted, { nativeSessionId: bareSessionId, binding: 'native',
      cwd: '/home/dev/ops/schoolfree-migration', originalCwd: '/home/dev/ops/schoolfree-migration',
      model: { provider: 'deepseek-official', model: 'deepseek-chat' },
      permissions: { preset: 'danger-full-access', sandbox: 'danger-full-access', approval: 'never' } })
    await assert.rejects(adoptDevSession(socketPath, undefined, 'not a session id'), /Invalid native DSH session ID/)
  })

  await withServer((line, socket) => {
    assert.equal(line.type, 'adopt')
    assert.equal(line.workspaceId, workspaceId)
    assert.equal(line.migrateCwd, true)
    socket.end(JSON.stringify({ type: 'session', sessionId: bareSessionId, adopted: true, binding: 'workspace',
      cwd: '/fixture/checkout', originalCwd: '/home/dev/ops/schoolfree-migration' }) + '\n')
  }, async socketPath => {
    const adopted = await adoptDevSession(socketPath, workspaceId, bareSessionId, true)
    assert.equal(adopted.binding, 'workspace')
    assert.equal(adopted.cwd, '/fixture/checkout')
    assert.equal(adopted.originalCwd, '/home/dev/ops/schoolfree-migration')
  })
})

test('dev DSH bridge unbinds a native session and optionally restores cwd', async () => {
  await withServer((line, socket) => {
    assert.equal(line.type, 'release')
    assert.equal(line.sessionId, bareSessionId)
    assert.equal(line.restoreCwd, true)
    socket.end(JSON.stringify({ type: 'released', sessionId: bareSessionId, restored: true,
      cwd: '/home/dev/ops/schoolfree-migration', originalCwd: '/home/dev/ops/schoolfree-migration',
      externalChange: false }) + '\n')
  }, async socketPath => {
    assert.deepEqual(await releaseDevSession(socketPath, bareSessionId, true), {
      nativeSessionId: bareSessionId, restored: true, cwd: '/home/dev/ops/schoolfree-migration',
      originalCwd: '/home/dev/ops/schoolfree-migration', externalChange: false,
    })
  })
})

test('dev DSH bridge starts a native-bound session without a workspace value', async () => {
  await withServer((line, socket) => {
    assert.equal(line.type, 'start')
    assert.equal(line.workspaceId, undefined)
    assert.equal(line.cwd, '/home/dev/ops/schoolfree-migration')
    socket.write(JSON.stringify({ type: 'session', sessionId: bareSessionId, binding: 'native',
      cwd: '/home/dev/ops/schoolfree-migration' }) + '\n')
    socket.end(JSON.stringify({ type: 'result', exitCode: 0, finalReport: 'native cwd ok' }) + '\n')
  }, async socketPath => {
    const adapter = createDevBridgeAgentAdapter(await config(socketPath), {} as WorkspaceManager)!
    const outcome = await adapter.run({ taskId, principal: 'fixture-client', nativeCwd: '/home/dev/ops/schoolfree-migration',
      sessionDirectory: '/fixture/session', nativeSessionId: bareSessionId, model: 'gpt-6.2-sol', prompt: 'native cwd',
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
      sessionDirectory: '/fixture/session', model: 'gpt-6.2-sol', prompt: 'fixture prompt', signal: new AbortController().signal,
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
      sessionDirectory: '/fixture/session', model: 'gpt-6.2-sol', prompt: 'fixture prompt', signal: controller.signal, emit: () => Promise.resolve() })
    await new Promise(resolve => setTimeout(resolve, 30))
    controller.abort()
    const outcome = await run
    assert.equal(outcome.exitCode, null)
    assert.match(outcome.failure ?? '', /cancelled|closed/i)
  })
})
