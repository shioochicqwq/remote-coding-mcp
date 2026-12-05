import assert from 'node:assert/strict'
import { connect } from 'node:net'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { apply, turnFailure } from './plugin.mjs'

const root = await mkdtemp(path.join(process.cwd(), '.rcm-dev-bridge-plugin-'))
const socketRoot = await mkdtemp('/tmp/rcm-bridge-')
const socketPath = path.join(socketRoot, 'b.sock')
const visibleRoot = path.join(root, 'views')
const workspaceA = 'ws_' + 'a'.repeat(24)
const workspaceB = 'ws_' + 'b'.repeat(24)
const taskId = 'agent_task_' + 'b'.repeat(24)
const nativeBare = 'f3ef4b7e-862b-4b39-a35f-af348578209f'
const nativePrefixed = 'session-12345678-abcd-abcd-abcd-000000000001'
const createdSessionId = 'session-12345678-abcd-abcd-abcd-000000000002'
const subagentId = 'session-12345678-abcd-abcd-abcd-000000000003'
const foreignId = 'session-12345678-abcd-abcd-abcd-000000000004'
const targetA = path.join(visibleRoot, workspaceA, 'checkout')
const targetB = path.join(visibleRoot, workspaceB, 'checkout')
await import('node:fs/promises').then(fs => Promise.all([
  fs.mkdir(targetA, { recursive: true }), fs.mkdir(targetB, { recursive: true }),
]))

const handlers = new Map()
const disposers = []
const prompts = []
const selectedModels = []
let currentCwd = '/home/dev/dsh'
let listFails = false
let bindCalls = 0
const runState = new Map()
const agents = new Map()
const agent = {
  id: nativeBare,
  session: {
    header: { cwd: '/home/dev/dsh' },
    snapshotEvents: () => [{ type: 'turn/start', data: { turn: 1 } }],
  },
}
const foreignAgent = {
  id: foreignId,
  session: {
    header: { cwd: targetB },
    snapshotEvents: () => [{ type: 'turn/start', data: { turn: 1 } }],
  },
}
const subagentAgent = {
  id: subagentId,
  session: {
    header: { cwd: '/home/dev/dsh', origin: 'subagent' },
    snapshotEvents: () => [{ type: 'turn/start', data: { turn: 1 } }],
  },
}
const prefixedAgent = {
  id: nativePrefixed,
  session: {
    header: { cwd: targetA },
    snapshotEvents: () => [{ type: 'turn/start', data: { turn: 1 } }],
  },
}
agents.set(nativeBare, agent)
agents.set(nativePrefixed, prefixedAgent)
agents.set(foreignId, foreignAgent)
agents.set(subagentId, subagentAgent)

const listed = () => ({
  items: [
    { sessionId: nativeBare, cwd: '/home/dev/dsh', updatedAt: 500, running: false, agentAvailable: true, blank: false,
      projections: { values: { title: 'Primary conversation', modelSelection: { lastUsed: { provider: 'deepseek-official', model: 'deepseek-chat' } } } } },
    { sessionId: nativePrefixed, cwd: targetA, updatedAt: 600, running: false, agentAvailable: false, blank: false,
      projections: { values: { title: 'Workspace conversation' } } },
    { sessionId: subagentId, cwd: '/home/dev/dsh', updatedAt: 700, running: false, agentAvailable: true, blank: false,
      origin: 'subagent', parentSessionId: nativeBare, projections: { values: { title: 'Child task' } } },
    { sessionId: 'session-12345678-abcd-abcd-abcd-000000000005', cwd: '/tmp/fixture', updatedAt: 800, running: false,
      agentAvailable: true, blank: false, projections: { values: { title: 'Temporary fixture' } } },
    { sessionId: 'session-12345678-abcd-abcd-abcd-000000000006', cwd: '/home/dev/dsh', updatedAt: 900, running: false,
      agentAvailable: true, blank: true, projections: { values: { title: 'Blank draft' } } },
  ],
})

const ctx = {
  logger: { error() {}, warn() {} },
  effect(fn, _label) { const dispose = fn(); disposers.push(dispose); },
  on(name, fn) { handlers.set(name, fn); return () => handlers.delete(name) },
  get(name) {
    if (name === 'permissionPresets') return { set() {} }
    if (name === 'approval') return { setPolicy() {} }
    if (name === 'sessionQuery') return { getListMetadata: () => ({ blank: false }) }
    if (name === 'workingDirectory') {
      return {
        get(session) { return session?.header?.cwd === targetB ? targetB : currentCwd },
        async set(_agent, next) { bindCalls++; currentCwd = next; return next },
      }
    }
    return undefined
  },
  sessionController: {
    async create() {
      const createdAgent = {
        id: createdSessionId,
        session: { header: { cwd: targetA }, snapshotEvents: () => [{ type: 'turn/start', data: { turn: 1 } }] },
      }
      agents.set(createdSessionId, createdAgent)
      currentCwd = targetA
      return { sessionId: createdSessionId }
    },
    async resolveAgent(sessionId) {
      const found = agents.get(sessionId)
      return found ? { agent: found } : { error: { message: `session ${sessionId} not found` } }
    },
    async selectModel(request) { selectedModels.push(request) },
    async rename() {},
    async state({ sessionId }) {
      const state = runState.get(sessionId) ?? { running: false, queue: [] }
      return { active: false, running: state.running, queue: state.queue }
    },
    async projections() {
      return { kind: 'sequenced', values: { modelSelection: { lastUsed: { provider: 'deepseek-official', model: 'deepseek-chat' } } } }
    },
    async list() {
      if (listFails) throw Object.assign(new Error("EACCES: permission denied, scandir '/home/dev/.dsh/sessions/--home-dev-dsh--/private'"), { code: 'EACCES' })
      return listed()
    },
    async prompt(request) {
      prompts.push(request)
      const message = { id: `msg-${prompts.length}`, source: { rpcId: request.requestId } }
      handlers.get('agent/inbox/inserted')?.({ agent: { id: request.sessionId }, message })
      handlers.get('agent/inbox/claimed')?.({ agent: { id: request.sessionId }, message, turn: 1 })
      handlers.get('session/event')?.({ id: request.sessionId }, { type: 'turn/start', data: { turn: 1 } })
    },
    cancel() {},
  },
}

apply(ctx, { socketPath, visibleRoot, statePath: path.join(socketRoot, 'sessions.json'),
  models: [{ id: 'fixture', provider: 'fixture' }], defaultModel: 'fixture', approvalPolicy: 'ask' })
await new Promise(resolve => setTimeout(resolve, 80))

async function request(payload, done, timeout = 3000) {
  const socket = connect(socketPath)
  let lines = []
  socket.setEncoding('utf8')
  socket.on('data', chunk => {
    lines.push(...chunk.split('\n').filter(Boolean))
    if (done(lines)) socket.destroy()
  })
  await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject) })
  socket.write(JSON.stringify(payload) + '\n')
  const end = Date.now() + timeout
  while (!done(lines)) {
    assert.ok(Date.now() < end, `timed out waiting for bridge response to ${payload.type}: ${lines.join(' | ')}`)
    await new Promise(r => setTimeout(r, 10))
  }
  return lines.map(line => JSON.parse(line))
}

const first = await request({ type: 'list', limit: 1 }, lines => lines.some(line => line.includes('"type":"sessions"')))
const firstPage = first.find(line => line.type === 'sessions')
assert.equal(firstPage.paged, true)
assert.equal(firstPage.total, 2)
assert.equal(firstPage.count, 1)
assert.equal(firstPage.next_offset, 1)
assert.ok(firstPage.sessions.every(session => session.origin !== 'subagent' && !session.blank && !session.cwd?.startsWith('/tmp')))
const second = await request({ type: 'list', limit: 1, offset: 1 }, lines => lines.some(line => line.includes('"type":"sessions"')))
const secondPage = second.find(line => line.type === 'sessions')
assert.equal(secondPage.total, 2)
assert.equal(secondPage.next_offset, null)
const all = await request({ type: 'list', includeSubagent: true, includeBlank: true, includeTemporary: true },
  lines => lines.some(line => line.includes('"type":"sessions"')))
assert.equal(all.find(line => line.type === 'sessions').total, 5)

listFails = true
const listError = await request({ type: 'list' }, lines => lines.some(line => line.includes('"type":"error"')))
assert.equal(listError[0].code, 'EACCES')
assert.match(listError[0].error, /EACCES: permission denied/)
listFails = false

runState.set(nativePrefixed, { running: true, queue: [] })
const running = await request({ type: 'adopt', workspaceId: workspaceA, sessionId: nativePrefixed },
  lines => lines.some(line => line.includes('"type":"error"')))
assert.equal(running[0].code, 'ADOPT_FAILED')
assert.match(running[0].error, /busy/)
assert.equal(bindCalls, 0)
runState.set(nativePrefixed, { running: false, queue: [{ id: 'queued' }] })
const queued = await request({ type: 'adopt', workspaceId: workspaceA, sessionId: nativePrefixed },
  lines => lines.some(line => line.includes('"type":"error"')))
assert.equal(queued[0].code, 'ADOPT_FAILED')
assert.match(queued[0].error, /busy/)
assert.equal(bindCalls, 0)
runState.delete(nativePrefixed)

const invalidWorkspace = await request({ type: 'adopt', workspaceId: 'ws_invalid', sessionId: nativeBare },
  lines => lines.some(line => line.includes('"type":"error"')))
assert.equal(invalidWorkspace[0].code, 'INVALID_ADOPT_REQUEST')
assert.match(invalidWorkspace[0].error, /Invalid session binding request/)
assert.equal(bindCalls, 0)

const adopted = await request({ type: 'adopt', workspaceId: workspaceA, sessionId: nativeBare },
  lines => lines.some(line => line.includes('"type":"session"')))
assert.equal(adopted[0].sessionId, nativeBare)
assert.equal(adopted[0].adopted, true)
assert.deepEqual(adopted[0].model, { provider: 'deepseek-official', model: 'deepseek-chat' })
assert.equal(bindCalls, 1)
assert.equal(currentCwd, targetA)
assert.match(await readFile(path.join(socketRoot, 'sessions.json'), 'utf8'), new RegExp(nativeBare))

const crossWorkspace = await request({ type: 'adopt', workspaceId: workspaceA, sessionId: foreignId },
  lines => lines.some(line => line.includes('"type":"error"')))
assert.equal(crossWorkspace[0].code, 'ADOPT_FAILED')
assert.match(crossWorkspace[0].error, /different RCM workspace/)
assert.equal(bindCalls, 1)

const subagent = await request({ type: 'adopt', workspaceId: workspaceA, sessionId: subagentId },
  lines => lines.some(line => line.includes('"type":"error"')))
assert.equal(subagent[0].code, 'ADOPT_FAILED')
assert.match(subagent[0].error, /Subagent/)
assert.equal(bindCalls, 1)

const startLines = []
const startSocket = connect(socketPath)
startSocket.setEncoding('utf8')
startSocket.on('data', chunk => startLines.push(...chunk.split('\n').filter(Boolean)))
await new Promise((resolve, reject) => { startSocket.once('connect', resolve); startSocket.once('error', reject) })
startSocket.write(JSON.stringify({ type: 'start', taskId, workspaceId: workspaceA, prompt: 'continue fixture', sessionId: nativeBare, model: 'fixture' }) + '\n')
for (let i = 0; i < 100 && !startLines.some(line => line.includes('"type":"session"')); i++) await new Promise(r => setTimeout(r, 10))
assert.equal(prompts.at(-1).sessionId, nativeBare)
assert.equal(selectedModels.length, 0)
handlers.get('session/event')?.({ id: nativeBare }, { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'continued without copying' }] } } })
handlers.get('session/event')?.({ id: nativeBare }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
for (let i = 0; i < 100 && !startLines.some(line => line.includes('"type":"result"')); i++) await new Promise(r => setTimeout(r, 10))
const completed = startLines.map(line => JSON.parse(line)).find(line => line.type === 'result')
assert.equal(completed.exitCode, 0)
assert.match(completed.finalReport, /continued without copying/)
startSocket.destroy()

const failureLines = []
const failureSocket = connect(socketPath)
failureSocket.setEncoding('utf8')
failureSocket.on('data', chunk => failureLines.push(...chunk.split('\n').filter(Boolean)))
await new Promise((resolve, reject) => { failureSocket.once('connect', resolve); failureSocket.once('error', reject) })
failureSocket.write(JSON.stringify({ type: 'start', taskId, workspaceId: workspaceA, prompt: 'quota fixture', sessionId: nativeBare, model: 'fixture' }) + '\n')
for (let i = 0; i < 100 && !failureLines.some(line => line.includes('"type":"session"')); i++) await new Promise(r => setTimeout(r, 10))
handlers.get('session/event')?.({ id: nativeBare }, { type: 'turn/end', data: { turn: 1, reason: {
  kind: 'error', error: { code: 'QUOTA', status: 402, message: 'Insufficient Balance; Authorization: Bearer super-secret-token sk-live-secret' },
} } })
for (let i = 0; i < 100 && !failureLines.some(line => line.includes('"type":"result"')); i++) await new Promise(r => setTimeout(r, 10))
const failureMessages = failureLines.map(line => JSON.parse(line))
const failureEvent = failureMessages.find(line => line.type === 'failure')
const failed = failureMessages.find(line => line.type === 'result')
assert.equal(failureEvent.code, 'QUOTA')
assert.equal(failureEvent.status, 402)
assert.equal(failed.failureCode, 'QUOTA')
assert.equal(failed.failureStatus, 402)
assert.match(failed.failure, /HTTP 402/)
assert.doesNotMatch(JSON.stringify(failureMessages), /super-secret-token|sk-live-secret/)
failureSocket.destroy()

for (const [code, status] of [['RATE_LIMIT', 429], ['AUTH', 401], ['ACCOUNT_QUOTA', 402]]) {
  const detail = turnFailure({ kind: 'error', error: { code, status, message: 'provider rejected request' } })
  assert.equal(detail.code, code)
  assert.equal(detail.status, status)
  assert.match(detail.failure, new RegExp(`HTTP ${status}`))
}
assert.doesNotMatch(turnFailure({ kind: 'error', error: { code: 'AUTH', status: 401,
  message: 'api_key=hidden token: hidden2 Authorization: Bearer hidden3' } }).message, /hidden/)

for (const dispose of disposers.reverse()) { try { await dispose?.() } catch {} }
await rm(root, { recursive: true, force: true })
await rm(socketRoot, { recursive: true, force: true })
console.log('dev bridge plugin fixture passed')
