import assert from 'node:assert/strict'
import { connect } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply } from './plugin.mjs'

const root = await mkdtemp(path.join(os.tmpdir(), 'rcm-dev-bridge-plugin-'))
const socketPath = path.join(root, 'bridge.sock')
const visibleRoot = path.join(root, 'views')
const workspaceRoot = path.join(root, 'workspaces')
const workspaceId = 'ws_' + 'a'.repeat(24)
const taskId = 'agent_task_' + 'b'.repeat(24)
const sessionId = 'session-12345678-abcd-abcd-abcd-000000000001'
await import('node:fs/promises').then(fs => fs.mkdir(path.join(visibleRoot, workspaceId, 'checkout'), { recursive: true }))
const handlers = new Map()
const disposers = []
const ctx = {
  logger: { error() {}, warn() {} },
  effect(fn, _label) { const dispose = fn(); disposers.push(dispose); },
  on(name, fn) { handlers.set(name, fn); return () => handlers.delete(name) },
  get(name) { return name === 'permissionPresets' ? { set() {} } : name === 'approval' ? { setPolicy() {} } : undefined },
  sessionController: {
    async create() { return { sessionId } },
    async resolveAgent() { return { agent: { id: sessionId, session: { header: { cwd: path.join(visibleRoot, workspaceId, 'checkout') } } } } },
    async selectModel() {}, async rename() {},
    async state() { return { active: false, queue: [] } },
    async list() { return { items: [{ sessionId, cwd: path.join(visibleRoot, workspaceId, 'checkout'), updatedAt: 123, running: false, agentAvailable: true, blank: false, projections: { values: { title: 'Fixture session', modelSelection: { lastUsed: { provider: 'fixture', model: 'fixture' }, next: null } } } }] } },
    async prompt() {
      const message = { id: 'msg-1', source: { rpcId: taskId } }
      handlers.get('agent/inbox/inserted')?.({ agent: { id: sessionId }, message })
      handlers.get('agent/inbox/claimed')?.({ agent: { id: sessionId }, message, turn: 1 })
      handlers.get('session/event')?.({ id: sessionId }, { type: 'turn/start', data: { turn: 1 } })
    },
    cancel() {},
  },
}
apply(ctx, { socketPath, visibleRoot, statePath: path.join(root, 'sessions.json'), models: [{ id: 'fixture', provider: 'fixture' }], defaultModel: 'fixture', permissionPreset: 'workspace-write', approvalPolicy: 'ask' })
await new Promise(resolve => setTimeout(resolve, 80))
const socket = connect(socketPath)
let lines = ''
socket.setEncoding('utf8')
socket.on('data', chunk => { lines += chunk })
await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject) })
socket.write(JSON.stringify({ type: 'start', taskId, workspaceId, prompt: 'fixture', model: 'fixture' }) + '\n')
for (let i = 0; i < 100 && !lines.includes('"type":"session"'); i++) await new Promise(r => setTimeout(r, 10))
assert.match(lines, /"type":"session"/)
handlers.get('session/event')?.({ id: sessionId }, { type: 'tool/call', data: { callId: 'c1', name: 'bash' } })
handlers.get('session/event')?.({ id: sessionId }, { type: 'tool/result', data: { callId: 'c1' } })
handlers.get('session/event')?.({ id: sessionId }, { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'fixture done' }] } } })
handlers.get('session/event')?.({ id: sessionId }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
for (let i = 0; i < 100 && !lines.includes('"type":"result"'); i++) await new Promise(r => setTimeout(r, 10))
assert.match(lines, /"type":"result"/)
assert.match(lines, /fixture done/)
socket.destroy()
const listSocket = connect(socketPath)
let listLines = ''
listSocket.setEncoding('utf8')
listSocket.on('data', chunk => { listLines += chunk })
await new Promise((resolve, reject) => { listSocket.once('connect', resolve); listSocket.once('error', reject) })
listSocket.write(JSON.stringify({ type: 'list' }) + '\n')
for (let i = 0; i < 100 && !listLines.includes('"type":"sessions"'); i++) await new Promise(r => setTimeout(r, 10))
assert.match(listLines, /"type":"sessions"/)
assert.match(listLines, /Fixture session/)
assert.match(listLines, /fixture/)
assert.doesNotMatch(listLines, /transcript|prompt|tool output/)
listSocket.destroy()
for (const dispose of disposers.reverse()) { try { await dispose?.() } catch {} }
await rm(root, { recursive: true, force: true })
console.log('dev bridge plugin fixture passed')
