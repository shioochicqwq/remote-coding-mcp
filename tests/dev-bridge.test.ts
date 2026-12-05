import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createDevBridgeAgentAdapter, listDevSessions } from '../src/delegation/dev-bridge.js'
import type { ServerConfig } from '../src/config.js'
import type { WorkspaceManager } from '../src/workspace/manager.js'

const workspaceId = `ws_${'a'.repeat(24)}`
const taskId = `agent_task_${'b'.repeat(24)}`
const sessionId = 'session-12345678-abcd-abcd-abcd-000000000001'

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

test('dev DSH bridge maps session, progress, tool, approval and final result', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-dev-bridge-'))
  const socketPath = path.join(root, 'bridge.sock')
  const server = lineServer((line, socket) => {
    assert.equal(line.type, 'start')
    assert.equal(line.taskId, taskId)
    assert.equal(line.workspaceId, workspaceId)
    assert.equal(line.prompt, 'fixture prompt')
    socket.write(JSON.stringify({ type: 'session', sessionId }) + '\n')
    socket.write(JSON.stringify({ type: 'progress', text: 'running' }) + '\n')
    socket.write(JSON.stringify({ type: 'tool', name: 'bash', status: 'started' }) + '\n')
    socket.write(JSON.stringify({ type: 'approval', text: 'native approval pending' }) + '\n')
    socket.end(JSON.stringify({ type: 'result', exitCode: 0, finalReport: 'fixture done' }) + '\n')
  })
  await new Promise<void>(resolve => server.listen(socketPath, resolve))
  try {
    const adapter = createDevBridgeAgentAdapter(await config(socketPath), {} as WorkspaceManager)!
    const events: unknown[] = []
    const outcome = await adapter.run({
      taskId, principal: 'fixture-client', workspace: { id: workspaceId, checkoutDir: '/fixture/checkout' } as any,
      sessionDirectory: '/fixture/session', model: 'gpt-6.2-sol', prompt: 'fixture prompt', signal: new AbortController().signal,
      emit: event => { events.push(event); return Promise.resolve() },
    })
    assert.equal(outcome.exitCode, 0)
    assert.equal(outcome.finalReport, 'fixture done')
    assert.equal(outcome.failure, undefined)
    assert.ok(events.some(event => (event as { kind: string }).kind === 'session'))
    assert.ok(events.some(event => (event as { kind: string }).kind === 'approval'))
    assert.ok(events.some(event => (event as { kind: string }).kind === 'tool'))
  } finally {
    await new Promise<void>(resolve => { server.close(() => resolve()) })
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('dev DSH bridge reads metadata but not transcript fields', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-dev-bridge-'))
  const socketPath = path.join(root, 'bridge.sock')
  const server = lineServer((line, socket) => {
    assert.equal(line.type, 'list')
    socket.end(JSON.stringify({ type: 'sessions', sessions: [{
      session_id: 'f3ef4b7e-862b-4b39-a35f-af348578209f', cwd: '/home/dev/private/project', updated_at: 123, running: false,
      agent_available: true, blank: false, title: 'Fixture title', model: { provider: 'fixture', model: 'fixture' },
      prompt: 'must not be returned', transcript: 'must not be returned',
    }] }) + '\n')
  })
  await new Promise<void>(resolve => server.listen(socketPath, resolve))
  try {
    const sessions = await listDevSessions(socketPath)
    assert.deepEqual(sessions, [{
      session_id: 'f3ef4b7e-862b-4b39-a35f-af348578209f', cwd: '/home/dev/private/project', workspace_id: undefined, updated_at: 123,
      running: false, agent_available: true, blank: false, origin: undefined, parent_session_id: undefined,
      format_status: undefined, title: 'Fixture title', model: { provider: 'fixture', model: 'fixture' },
    }])
    assert.ok(!JSON.stringify(sessions).includes('must not be returned'))
  } finally {
    await new Promise<void>(resolve => { server.close(() => resolve()) })
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('dev DSH bridge cancellation is explicit and bounded', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-dev-bridge-'))
  const socketPath = path.join(root, 'bridge.sock')
  let sawCancel = false
  const server = lineServer((line, socket) => {
    if (line.type === 'cancel') { sawCancel = true; socket.end(); return }
    socket.write(JSON.stringify({ type: 'session', sessionId }) + '\n')
  })
  await new Promise<void>(resolve => server.listen(socketPath, resolve))
  try {
    const adapter = createDevBridgeAgentAdapter(await config(socketPath), {} as WorkspaceManager)!
    const controller = new AbortController()
    const run = adapter.run({ taskId, principal: 'fixture-client', workspace: { id: workspaceId, checkoutDir: '/fixture/checkout' } as any,
      sessionDirectory: '/fixture/session', model: 'gpt-6.2-sol', prompt: 'fixture prompt', signal: controller.signal, emit: () => Promise.resolve() })
    await new Promise(resolve => setTimeout(resolve, 30))
    controller.abort()
    const outcome = await run
    assert.equal(sawCancel, true)
    assert.equal(outcome.exitCode, null)
    assert.match(outcome.failure ?? '', /cancelled|closed/i)
  } finally {
    await new Promise<void>(resolve => { server.close(() => resolve()) })
    await fs.rm(root, { recursive: true, force: true })
  }
})
