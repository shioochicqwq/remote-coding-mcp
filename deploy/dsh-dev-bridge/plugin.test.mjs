import assert from 'node:assert/strict'
import { connect } from 'node:net'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { apply, sessionBusy, turnFailure } from './plugin.mjs'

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
const migrateId = 'session-12345678-abcd-abcd-abcd-000000000007'
const alreadyRestoredId = 'session-12345678-abcd-abcd-abcd-000000000008'
const failureId = 'session-12345678-abcd-abcd-abcd-000000000009'
const targetA = path.join(visibleRoot, workspaceA, 'checkout')
const targetB = path.join(visibleRoot, workspaceB, 'checkout')
const nativeRoot = path.join(root, 'ops-schoolfree-migration')
await import('node:fs/promises').then(fs => Promise.all([
  fs.mkdir(targetA, { recursive: true }), fs.mkdir(targetB, { recursive: true }),
  fs.mkdir(nativeRoot, { recursive: true }),
]))
await writeFile(path.join(nativeRoot, 'AGENTS.md'), '# Native ops instructions\n')

const handlers = new Map()
const disposers = []
const prompts = []
let listFails = false
let bindCalls = 0
let permissionWrites = 0
let approvalWrites = 0
const runState = new Map()
const agents = new Map()
const cwdById = new Map()

function makeAgent(id, cwd, origin) {
  const value = {
    id,
    session: {
      id,
      header: { cwd, ...(origin === undefined ? {} : { origin }) },
      snapshotEvents: () => [{ type: 'turn/start', data: { turn: 1 } }],
    },
  }
  agents.set(id, value)
  cwdById.set(id, cwd)
  return value
}
makeAgent(nativeBare, nativeRoot)
makeAgent(nativePrefixed, targetA)
makeAgent(subagentId, nativeRoot, 'subagent')
makeAgent(foreignId, targetB)
makeAgent(migrateId, nativeRoot)
makeAgent(alreadyRestoredId, nativeRoot)
makeAgent(failureId, nativeRoot)

const listed = () => ({
  items: [
    { sessionId: nativeBare, cwd: nativeRoot, updatedAt: 500, running: false, agentAvailable: true, blank: false,
      projections: { values: { title: 'SchoolFree ops', workingDirectory: cwdById.get(nativeBare),
        permissions: { preset: 'danger-full-access', sandbox: 'danger-full-access', approval: 'never' },
        modelSelection: { lastUsed: { provider: 'deepseek-official', model: 'deepseek-flash' } } } } },
    { sessionId: nativePrefixed, cwd: targetA, updatedAt: 600, running: false, agentAvailable: false, blank: false,
      projections: { values: { title: 'Workspace conversation', workingDirectory: targetA } } },
    { sessionId: subagentId, cwd: nativeRoot, updatedAt: 700, running: false, agentAvailable: true, blank: false,
      origin: 'subagent', parentSessionId: nativeBare, projections: { values: { title: 'Child task' } } },
    { sessionId: 'session-12345678-abcd-abcd-abcd-000000000005', cwd: '/tmp/fixture', updatedAt: 800,
      running: false, agentAvailable: true, blank: false, projections: { values: { title: 'Temporary fixture' } } },
    { sessionId: 'session-12345678-abcd-abcd-abcd-000000000006', cwd: nativeRoot, updatedAt: 900,
      running: false, agentAvailable: true, blank: true, projections: { values: { title: 'Blank draft' } } },
  ],
})

const ctx = {
  logger: { error() {}, warn() {} },
  effect(fn, _label) { const dispose = fn(); disposers.push(dispose); },
  on(name, fn) { handlers.set(name, fn); return () => handlers.delete(name) },
  get(name) {
    if (name === 'permissionPresets') return { set() { permissionWrites++ } }
    if (name === 'approval') return { setPolicy() { approvalWrites++ } }
    if (name === 'sessionQuery') return { getListMetadata: () => ({ blank: false }) }
    if (name === 'workingDirectory') {
      return {
        get(session) { return cwdById.get(session?.id) ?? session?.header?.cwd },
        async set(agent, next) { bindCalls++; cwdById.set(agent.id, next); return next },
      }
    }
    return undefined
  },
  sessionController: {
    async create() {
      makeAgent(createdSessionId, targetA)
      return { sessionId: createdSessionId }
    },
    async resolveAgent(sessionId) {
      const found = agents.get(sessionId)
      return found ? { agent: found } : { error: { message: `session ${sessionId} not found` } }
    },
    async selectModel(request) { void request },
    async rename() {},
    async state({ sessionId }) {
      const state = runState.get(sessionId) ?? {}
      return { active: false, running: state.running === true, queue: state.queue ?? [],
        pendingInput: state.pendingInput ?? [] }
    },
    async projections({ sessionId }) {
      return { kind: 'sequenced', values: { workingDirectory: cwdById.get(sessionId),
        permissions: { preset: 'danger-full-access', sandbox: 'danger-full-access', approval: 'never' },
        modelSelection: { lastUsed: { provider: 'deepseek-official', model: 'deepseek-flash' } } } }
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
  const lines = []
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
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  return lines.map(line => JSON.parse(line))
}

async function runTurn(payload, outcome) {
  const socket = connect(socketPath)
  const lines = []
  socket.setEncoding('utf8')
  socket.on('data', chunk => lines.push(...chunk.split('\n').filter(Boolean)))
  await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject) })
  socket.write(JSON.stringify(payload) + '\n')
  for (let i = 0; i < 100 && !lines.some(line => line.includes('"type":"session"')); i++) await new Promise(r => setTimeout(r, 10))
  assert.ok(lines.some(line => line.includes('"type":"session"')), `turn did not start: ${lines.join(' | ')}`)
  if (outcome.kind === 'completed') {
    handlers.get('session/event')?.({ id: payload.sessionId }, { type: 'assistant/message', data: { turn: 1,
      message: { content: [{ type: 'text', text: outcome.text }] } } })
    handlers.get('session/event')?.({ id: payload.sessionId }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  } else {
    handlers.get('session/event')?.({ id: payload.sessionId }, { type: 'turn/end', data: { turn: 1, reason: outcome.reason } })
  }
  for (let i = 0; i < 100 && !lines.some(line => line.includes('"type":"result"')); i++) await new Promise(r => setTimeout(r, 10))
  socket.destroy()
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
assert.equal(second.find(line => line.type === 'sessions').next_offset, null)
const all = await request({ type: 'list', includeSubagent: true, includeBlank: true, includeTemporary: true },
  lines => lines.some(line => line.includes('"type":"sessions"')))
assert.equal(all.find(line => line.type === 'sessions').total, 5)
const opsListed = all.find(line => line.type === 'sessions').sessions.find(session => session.session_id === nativeBare)
assert.equal(opsListed.cwd, nativeRoot)
assert.equal(opsListed.original_cwd, nativeRoot)
assert.equal(opsListed.permission_preset, 'danger-full-access')
assert.equal(opsListed.busy, false)

runState.set(nativeBare, { running: false, queue: [{ placement: 'context' }], pendingInput: [] })
const contextList = await request({ type: 'list', limit: 5 }, lines => lines.some(line => line.includes('"type":"sessions"')))
const contextRow = contextList.find(line => line.type === 'sessions').sessions.find(session => session.session_id === nativeBare)
assert.equal(contextRow.busy, false)
assert.equal(contextRow.queued_user_messages, 0)
runState.set(nativeBare, { running: false, queue: [{ placement: 'queued' }], pendingInput: [] })
const queuedList = await request({ type: 'list', limit: 5 }, lines => lines.some(line => line.includes('"type":"sessions"')))
const queuedRow = queuedList.find(line => line.type === 'sessions').sessions.find(session => session.session_id === nativeBare)
assert.equal(queuedRow.busy, true)
assert.equal(queuedRow.queued_user_messages, 1)
runState.delete(nativeBare)

listFails = true
const listError = await request({ type: 'list' }, lines => lines.some(line => line.includes('"type":"error"')))
assert.equal(listError[0].code, 'EACCES')
assert.match(listError[0].error, /EACCES: permission denied/)
listFails = false

runState.set(nativeBare, { running: true, queue: [] })
const running = await request({ type: 'adopt', sessionId: nativeBare }, lines => lines.some(line => line.includes('"type":"error"')))
assert.equal(running[0].code, 'SESSION_BUSY')
assert.match(running[0].error, /running=true/)
runState.set(nativeBare, { running: false, queue: [{ placement: 'queued' }] })
const queued = await request({ type: 'adopt', sessionId: nativeBare }, lines => lines.some(line => line.includes('"type":"error"')))
assert.equal(queued[0].code, 'SESSION_BUSY')
assert.match(queued[0].error, /queued_user_messages=1/)
runState.set(nativeBare, { running: false, queue: [], pendingInput: ['approval'] })
const approvalWait = await request({ type: 'adopt', sessionId: nativeBare }, lines => lines.some(line => line.includes('"type":"error"')))
assert.equal(approvalWait[0].code, 'SESSION_BUSY')
assert.match(approvalWait[0].error, /pending_input=approval/)

runState.set(nativeBare, { running: false, queue: [{ placement: 'context' }], pendingInput: [] })
assert.deepEqual(sessionBusy(runState.get(nativeBare)), { busy: false, running: false, queuedUserMessages: 0, pendingInput: [] })
const nativeAdopted = await request({ type: 'adopt', sessionId: nativeBare }, lines => lines.some(line => line.includes('"type":"session"')))
assert.equal(nativeAdopted[0].binding, 'native')
assert.equal(nativeAdopted[0].cwd, nativeRoot)
assert.equal(nativeAdopted[0].originalCwd, nativeRoot)
assert.equal(nativeAdopted[0].migrated, false)
assert.equal(bindCalls, 0)
assert.match(await readFile(path.join(socketRoot, 'sessions.json'), 'utf8'), /"binding":"native"/)
const completed = await runTurn({ type: 'start', taskId, prompt: 'native cwd continuation', sessionId: nativeBare, model: 'fixture' },
  { kind: 'completed', text: 'native cwd preserved' })
assert.equal(completed.find(line => line.type === 'result').exitCode, 0)
assert.equal(prompts.at(-1).sessionId, nativeBare)
assert.equal(cwdById.get(nativeBare), nativeRoot)
assert.match(await readFile(path.join(nativeRoot, 'AGENTS.md'), 'utf8'), /Native ops instructions/)
assert.equal(permissionWrites, 0)
assert.equal(approvalWrites, 0)

const migrated = await request({ type: 'adopt', workspaceId: workspaceA, sessionId: migrateId, migrateCwd: true },
  lines => lines.some(line => line.includes('"type":"session"')))
assert.equal(migrated[0].binding, 'workspace')
assert.equal(migrated[0].cwd, targetA)
assert.equal(migrated[0].originalCwd, nativeRoot)
assert.equal(migrated[0].migrated, true)
assert.equal(bindCalls, 1)
await runTurn({ type: 'start', taskId, workspaceId: workspaceA, prompt: 'checkout migration', sessionId: migrateId, model: 'fixture' },
  { kind: 'completed', text: 'checkout continued' })
const released = await request({ type: 'release', sessionId: migrateId, restoreCwd: true },
  lines => lines.some(line => line.includes('"type":"released"')))
assert.equal(released[0].restored, true)
assert.equal(released[0].cwd, nativeRoot)
assert.equal(released[0].originalCwd, nativeRoot)
assert.equal(bindCalls, 2)

const already = await request({ type: 'adopt', workspaceId: workspaceA, sessionId: alreadyRestoredId, migrateCwd: true },
  lines => lines.some(line => line.includes('"type":"session"')))
assert.equal(already[0].binding, 'workspace')
assert.equal(bindCalls, 3)
cwdById.set(alreadyRestoredId, nativeRoot)
const alreadyReleased = await request({ type: 'release', sessionId: alreadyRestoredId, restoreCwd: true },
  lines => lines.some(line => line.includes('"type":"released"')))
assert.equal(alreadyReleased[0].restored, false)
assert.equal(alreadyReleased[0].cwd, nativeRoot)
assert.equal(alreadyReleased[0].externalChange, false)
assert.equal(bindCalls, 3)

const crossWorkspace = await request({ type: 'adopt', workspaceId: workspaceA, sessionId: foreignId, migrateCwd: true },
  lines => lines.some(line => line.includes('"type":"error"')))
assert.equal(crossWorkspace[0].code, 'ADOPT_FAILED')
assert.match(crossWorkspace[0].error, /different RCM workspace/)
const subagent = await request({ type: 'adopt', sessionId: subagentId }, lines => lines.some(line => line.includes('"type":"error"')))
assert.equal(subagent[0].code, 'ADOPT_FAILED')
assert.match(subagent[0].error, /Subagent/)
const invalidWorkspace = await request({ type: 'adopt', workspaceId: 'ws_invalid', sessionId: nativeBare, migrateCwd: true },
  lines => lines.some(line => line.includes('"type":"error"')))
assert.equal(invalidWorkspace[0].code, 'INVALID_ADOPT_REQUEST')

const nativeUnbound = await request({ type: 'release', sessionId: nativeBare, restoreCwd: true },
  lines => lines.some(line => line.includes('"type":"released"')))
assert.equal(nativeUnbound[0].restored, false)
assert.equal(nativeUnbound[0].cwd, nativeRoot)

const failureAdopted = await request({ type: 'adopt', sessionId: failureId }, lines => lines.some(line => line.includes('"type":"session"')))
assert.equal(failureAdopted[0].binding, 'native')
const failureMessages = await runTurn({ type: 'start', taskId, prompt: 'quota fixture', sessionId: failureId, model: 'fixture' },
  { kind: 'error', reason: { kind: 'error', error: { code: 'QUOTA', status: 402,
    message: 'Insufficient Balance; Authorization: Bearer super-secret-token sk-live-secret' } } })
const failureEvent = failureMessages.find(line => line.type === 'failure')
const failed = failureMessages.find(line => line.type === 'result')
assert.equal(failureEvent.code, 'QUOTA')
assert.equal(failureEvent.status, 402)
assert.equal(failed.failureCode, 'QUOTA')
assert.equal(failed.failureStatus, 402)
assert.match(failed.failure, /HTTP 402/)
assert.doesNotMatch(JSON.stringify(failureMessages), /super-secret-token|sk-live-secret/)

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
