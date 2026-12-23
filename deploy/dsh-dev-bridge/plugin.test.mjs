import assert from 'node:assert/strict'
import { connect } from 'node:net'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { apply, parseSessionState, readableRcmTitle, sessionBusy, turnFailure } from './plugin.mjs'

const root = await mkdtemp(path.join(process.cwd(), '.rcm-dev-bridge-plugin-'))
const socketRoot = await mkdtemp('/tmp/rcm-bridge-')
const socketPath = path.join(socketRoot, 'b.sock')
const visibleRoot = path.join(root, 'views')
const workspaceA = 'ws_' + 'a'.repeat(24)
const workspaceB = 'ws_' + 'b'.repeat(24)
const taskId = 'agent_task_' + 'b'.repeat(24)
const catalogTaskId = 'agent_task_' + 'c'.repeat(24)
const ambiguousTaskId = 'agent_task_' + 'd'.repeat(24)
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
const nativeRoot = path.join(root, 'native-project')
assert.equal(readableRcmTitle(`任务 ${workspaceA} ${taskId}`), '任务')
assert.equal(readableRcmTitle('AGY 步级压缩兼容性'), 'AGY 步级压缩兼容性')
assert.equal(readableRcmTitle('RCM DSH 迁移'), 'DSH 迁移')
assert.ok(Buffer.byteLength(`rcm_${readableRcmTitle('任'.repeat(100))}`, 'utf8') <= 80)
await import('node:fs/promises').then(fs => Promise.all([
  fs.mkdir(targetA, { recursive: true }), fs.mkdir(targetB, { recursive: true }),
  fs.mkdir(nativeRoot, { recursive: true }),
]))
await writeFile(path.join(nativeRoot, 'AGENTS.md'), '# Native ops instructions\n')
await writeFile(path.join(nativeRoot, 'read-probe.txt'), 'RCM session read probe\nsecond line\n')
await writeFile(path.join(root, 'outside.txt'), 'must not be readable through the session\n')
await import('node:fs/promises').then(fs => fs.symlink('/etc/passwd', path.join(nativeRoot, 'escape-link')))

const handlers = new Map()
const disposers = []
const prompts = []
const selectedModels = []
const createdRequests = []
const archivedSessions = []
const renamedTitles = []
const titleRefreshes = []
const titleState = new Map()
let listFails = false
let catalogFails = false
let selectModelError = null
let createdCounter = 0
let bindCalls = 0
let permissionWrites = 0
let approvalWrites = 0
const runState = new Map()
const modelSelections = new Map()
const projectionKinds = new Map()
modelSelections.set(nativeBare, {
  lastUsed: { provider: 'deepseek-official', model: 'deepseek-flash' },
  next: { provider: 'magpie', model: 'gpt-6.3-astra', reasoningEffort: 'high' },
})
const agents = new Map()
const cwdById = new Map()
const historyById = new Map()
const migrationSessions = new Set()
const notFoundSessions = new Set()
const emptySessions = new Set()
const conflictSessions = new Set()
const staleSessions = new Set()
let historyReadEvents = 0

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
      projections: { kind: 'sequenced', asOfSeq: 42, values: { title: 'Native ops', workingDirectory: cwdById.get(nativeBare),
        permissions: { preset: 'danger-full-access', sandbox: 'danger-full-access', approval: 'never' },
        modelSelection: modelSelections.get(nativeBare) } } },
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
    if (name === 'sessions') return { get: sessionId => agents.get(sessionId) }
    if (name === 'sessionPersistence') {
      return {
        async stat(sessionId) {
          if (notFoundSessions.has(sessionId)) return undefined
          return { header: { id: sessionId }, formatStatus: migrationSessions.has(sessionId) ? 'migration-required' : 'current' }
        },
      }
    }
    if (name === 'workspaceController') {
      return {
        async archiveSession({ sessionId }) { archivedSessions.push(sessionId) },
      }
    }
    if (name === 'agentPresets') {
      return {
        defaultId: 'standard',
        async list() {
          return [
            { id: 'standard', name: 'Standard', description: 'Default DSH preset' },
            { id: 'agy-native', name: 'AGY Native', description: 'AGY native loop' },
            { id: 'agy-dsh-standard', name: 'AGY DSH Standard', description: 'AGY with DSH tools' },
            { id: 'agy-optimized-e2', name: 'AGY Optimized E2' },
            { id: 'unlisted-preset', name: 'Unlisted Preset' },
            { id: 'broken-preset', name: 'Broken Preset', broken: 'missing plugin' },
          ]
        },
      }
    }
    if (name === 'workingDirectory') {
      return {
        get(session) { return cwdById.get(session?.id) ?? session?.header?.cwd },
        async set(agent, next) { bindCalls++; cwdById.set(agent.id, next); return next },
      }
    }
    if (name === 'sessionTitle') {
      return {
        get(session) { return titleState.get(session?.id) },
        async refresh(session) {
          titleRefreshes.push(session.id)
          const snapshot = {
            title: 'Fixture RCM native title',
            source: { kind: 'provider' },
            eventSeq: 1,
          }
          titleState.set(session.id, snapshot)
          return snapshot
        },
      }
    }
    return undefined
  },
  sessionController: {
    async create(request) {
      createdRequests.push(request)
      const id = createdCounter++ === 0 ? createdSessionId : `session-12345678-abcd-abcd-abcd-${String(100 + createdCounter).padStart(12, '0')}`
      makeAgent(id, targetA)
      return { sessionId: id, ...(request?.agentPreset === undefined ? {} : { agentPreset: request.agentPreset }) }
    },
    async resolveAgent(sessionId) {
      const found = agents.get(sessionId)
      return found ? { agent: found } : { error: { message: `session ${sessionId} not found` } }
    },
    async selectModel(request) {
      if (selectModelError) throw selectModelError
      const selected = {
        provider: request.provider,
        model: request.model,
        ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort }),
      }
      selectedModels.push(selected)
      return { selected }
    },
    async modelCatalog() {
      if (catalogFails) throw new Error('catalog offline')
      return { groups: [
        { id: 'fixture', models: [{ id: 'fixture' }] },
        { id: 'agy2dsh', models: [
          { id: 'agy2dsh-model', reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'high' } },
          { id: 'ambiguous-model' },
          { id: 'shared-model' },
          { id: 'unlisted-live-model' },
        ] },
        { id: 'other-provider', models: [
          { id: 'ambiguous-model' },
          { id: 'shared-model' },
        ] },
      ] }
    },
    async rename(request) {
      renamedTitles.push(request.title)
      return { title: request.title, seq: renamedTitles.length }
    },
    async state({ sessionId }) {
      const state = runState.get(sessionId) ?? {}
      return { active: false, running: state.running === true, queue: state.queue ?? [],
        pendingInput: state.pendingInput ?? [] }
    },
    async projections({ sessionId }) {
      const kind = projectionKinds.get(sessionId) ?? 'sequenced'
      return { kind, ...(kind === 'sequenced' ? { asOfSeq: 42 } : {}), values: { workingDirectory: cwdById.get(sessionId),
        agentPreset: 'standard',
        permissions: { preset: 'danger-full-access', sandbox: 'danger-full-access', approval: 'never' },
        modelSelection: modelSelections.get(sessionId) ?? { lastUsed: { provider: 'fixture-provider', model: 'fixture-model' } } } }
    },
    async list() {
      if (listFails) throw Object.assign(new Error("EACCES: permission denied, scandir '/srv/dsh-home/.dsh/sessions/--srv-dsh-home--/private'"), { code: 'EACCES' })
      return listed()
    },
    async events(request) {
      historyReadEvents++
      const sessionId = request?.address?.sessionId
      if (notFoundSessions.has(sessionId)) {
        throw Object.assign(new Error(`session "${sessionId}" not found`), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
      }
      if (conflictSessions.has(sessionId)) {
        throw Object.assign(new Error('session revision changed during the read'), { code: 'SESSION_QUERY_SOURCE_CONFLICT' })
      }
      if (staleSessions.has(sessionId)) {
        throw Object.assign(new Error('session history cut 99 exceeds 10'), { code: 'gateway/bad-request' })
      }
      const events = emptySessions.has(sessionId) ? [] : historyById.get(sessionId)
      if (!events) throw Object.assign(new Error(`session "${sessionId}" not found`), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
      const throughSeq = request?.throughSeq === undefined ? events.length - 1 : request.throughSeq
      if (throughSeq > events.length - 1) {
        throw Object.assign(new Error(`session history cut ${throughSeq} exceeds ${events.length - 1}`), { code: 'gateway/bad-request' })
      }
      const end = Math.min(throughSeq + 1, request?.beforeSeq ?? throughSeq + 1)
      let count = 0
      let cut = 0
      for (let index = end - 1; index >= 0; index--) {
        const event = events[index]
        const message = event.type === 'user/message' || event.type === 'assistant/message'
        if (message && event.surfaceOp === 'append') {
          count++
          if (count >= (request?.maxMessages ?? 50)) {
            cut = index
            break
          }
        }
      }
      return { cursor: throughSeq, hasMore: cut > 0, records: events.slice(cut, end).map(event => ({ type: 'event', event })) }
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
  models: [
    { id: 'fixture', provider: 'fixture' },
    { id: 'agy2dsh-model' },
    { id: 'ambiguous-model' },
    { id: 'shared-model', provider: 'agy2dsh' },
    { id: 'shared-model', provider: 'other-provider' },
    { id: 'gone-model', provider: 'removed-provider' },
  ],
  presets: ['standard', 'agy-native', 'agy-dsh-standard', 'agy-optimized-e2', 'broken-preset'],
  defaultModel: 'fixture', approvalPolicy: 'ask' })
await new Promise(resolve => setTimeout(resolve, 80))

const restoredState = parseSessionState([
  { sessionId: nativeBare, binding: 'native', cwd: nativeRoot, originalCwd: nativeRoot },
  { sessionId: nativePrefixed, workspaceId: workspaceA, cwd: targetA, originalCwd: nativeRoot },
  { sessionId: 'x', binding: 'native', cwd: nativeRoot },
  { sessionId: nativeBare, binding: 'workspace', cwd: nativeRoot },
])
assert.deepEqual(restoredState, [
  { sessionId: nativeBare, binding: 'native', cwd: nativeRoot, originalCwd: nativeRoot },
  { sessionId: nativePrefixed, binding: 'workspace', workspaceId: workspaceA, cwd: targetA, originalCwd: nativeRoot },
])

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
  const announced = lines.map(line => JSON.parse(line)).find(line => line.type === 'session')
  const sessionId = announced.sessionId
  if (outcome.kind === 'completed') {
    handlers.get('session/event')?.({ id: sessionId }, { type: 'assistant/message', data: { turn: 1,
      message: { content: [{ type: 'text', text: outcome.text }] } } })
    handlers.get('session/event')?.({ id: sessionId }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  } else {
    handlers.get('session/event')?.({ id: sessionId }, { type: 'turn/end', data: { turn: 1, reason: outcome.reason } })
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
assert.deepEqual(opsListed.model, { provider: 'magpie', model: 'gpt-6.3-astra', reasoning_effort: 'high' })
assert.equal(opsListed.model_state.current_source, 'pending_selection')
assert.equal(opsListed.model_state.last_used.provider, 'deepseek-official')
assert.equal(opsListed.model_state.last_used.model, 'deepseek-flash')
assert.equal(opsListed.model_state.source, 'dsh_session_list')
assert.equal(opsListed.model_state.freshness, 'live')

projectionKinds.set(nativePrefixed, 'migration-required')
const meta = await request({ type: 'session_meta', sessionIds: [nativeBare, nativePrefixed] },
  lines => lines.some(line => line.includes('"type":"session_meta"')))
const nativeMeta = meta[0].sessions.find(session => session.session_id === nativeBare)
assert.equal(nativeMeta.found, true)
assert.deepEqual(nativeMeta.model_state.current, { provider: 'magpie', model: 'gpt-6.3-astra', reasoning_effort: 'high' })
assert.equal(nativeMeta.model_state.current_source, 'pending_selection')
assert.equal(nativeMeta.model_state.last_used.provider, 'deepseek-official')
assert.equal(nativeMeta.model_state.source, 'dsh_projection')
assert.equal(nativeMeta.model_state.freshness, 'live')
const cachedMeta = meta[0].sessions.find(session => session.session_id === nativePrefixed)
assert.equal(cachedMeta.model_state.source, 'dsh_projection_cache')
assert.equal(cachedMeta.model_state.freshness, 'cached')

runState.set(nativeBare, { running: false, queue: [{ placement: 'context' }], pendingInput: [] })
const contextList = await request({ type: 'list', limit: 5 }, lines => lines.some(line => line.includes('"type":"sessions"')))
const contextRow = contextList.find(line => line.type === 'sessions').sessions.find(session => session.session_id === nativeBare)
assert.equal(contextRow.busy, false)
assert.equal(contextRow.queued_user_messages, 0)
runState.set(nativeBare, { running: false, queue: [], pendingInput: ['question'] })
const staleQuestionList = await request({ type: 'list', limit: 5 }, lines => lines.some(line => line.includes('"type":"sessions"')))
const staleQuestionRow = staleQuestionList.find(line => line.type === 'sessions').sessions.find(session => session.session_id === nativeBare)
assert.equal(staleQuestionRow.busy, false)
assert.deepEqual(staleQuestionRow.pending_input, [])
assert.deepEqual(sessionBusy(runState.get(nativeBare)), { busy: false, running: false, queuedUserMessages: 0, pendingInput: [] })
runState.set(nativeBare, { running: true, queue: [], pendingInput: ['question'] })
const liveQuestion = await request({ type: 'list', limit: 5 }, lines => lines.some(line => line.includes('"type":"sessions"')))
const liveQuestionRow = liveQuestion.find(line => line.type === 'sessions').sessions.find(session => session.session_id === nativeBare)
assert.equal(liveQuestionRow.busy, true)
assert.deepEqual(liveQuestionRow.pending_input, ['question'])
assert.deepEqual(liveQuestionRow.model, { provider: 'magpie', model: 'gpt-6.3-astra', reasoning_effort: 'high' })
assert.equal(liveQuestionRow.model_state.current_source, 'pending_selection')
assert.deepEqual(sessionBusy(runState.get(nativeBare)), { busy: true, running: true, queuedUserMessages: 0, pendingInput: ['question'] })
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

const readProbe = await request({ type: 'session_read', sessionId: nativeBare, filePath: 'read-probe.txt', limit: 10 },
  lines => lines.some(line => line.includes('"type":"session_read"')))
const readProbeResult = readProbe.find(line => line.type === 'session_read')
assert.equal(readProbeResult.file_path, 'read-probe.txt')
assert.match(readProbeResult.text, /RCM session read probe\nsecond line/)
assert.equal(readProbeResult.read_only, undefined)
assert.equal(readProbeResult.truncated, false)

const traversalRead = await request({ type: 'session_read', sessionId: nativeBare, filePath: '../outside.txt' },
  lines => lines.some(line => line.includes('"type":"error"')))
assert.equal(traversalRead[0].code, 'PATH_OUTSIDE_SESSION')
const symlinkRead = await request({ type: 'session_read', sessionId: nativeBare, filePath: 'escape-link' },
  lines => lines.some(line => line.includes('"type":"error"')))
assert.equal(symlinkRead[0].code, 'PATH_OUTSIDE_SESSION')
const absoluteRead = await request({ type: 'session_read', sessionId: nativeBare, filePath: '/etc/passwd' },
  lines => lines.some(line => line.includes('"type":"error"')))
assert.equal(absoluteRead[0].code, 'INVALID_READ_REQUEST')
const subagentRead = await request({ type: 'session_read', sessionId: subagentId, filePath: 'AGENTS.md' },
  lines => lines.some(line => line.includes('"type":"error"')))
assert.equal(subagentRead[0].code, 'SESSION_NOT_READABLE')
const blankRead = await request({ type: 'session_read', sessionId: 'session-12345678-abcd-abcd-abcd-000000000006', filePath: 'AGENTS.md' },
  lines => lines.some(line => line.includes('"type":"error"')))
assert.equal(blankRead[0].code, 'SESSION_NOT_READABLE')

runState.set(nativeBare, { running: true, queue: [] })
const running = await request({ type: 'adopt', sessionId: nativeBare }, lines => lines.some(line => line.includes('"type":"error"')))
assert.equal(running[0].code, 'SESSION_BUSY')
assert.match(running[0].error, /running=true/)
runState.set(nativeBare, { running: false, queue: [{ placement: 'queued' }] })
const queued = await request({ type: 'adopt', sessionId: nativeBare }, lines => lines.some(line => line.includes('"type":"error"')))
assert.equal(queued[0].code, 'SESSION_BUSY')
assert.match(queued[0].error, /queued_user_messages=1/)
runState.set(nativeBare, { running: true, queue: [], pendingInput: ['approval'] })
const approvalWait = await request({ type: 'adopt', sessionId: nativeBare }, lines => lines.some(line => line.includes('"type":"error"')))
assert.equal(approvalWait[0].code, 'SESSION_BUSY')
assert.match(approvalWait[0].error, /pending_input=approval/)

runState.set(nativeBare, { running: false, queue: [{ placement: 'context' }], pendingInput: ['question'] })
assert.deepEqual(sessionBusy(runState.get(nativeBare)), { busy: false, running: false, queuedUserMessages: 0, pendingInput: [] })
const nativeAdopted = await request({ type: 'adopt', sessionId: nativeBare }, lines => lines.some(line => line.includes('"type":"session"')))
assert.equal(nativeAdopted[0].binding, 'native')
assert.equal(nativeAdopted[0].cwd, nativeRoot)
assert.equal(nativeAdopted[0].originalCwd, nativeRoot)
assert.equal(nativeAdopted[0].migrated, false)
assert.deepEqual(nativeAdopted[0].model, { provider: 'magpie', model: 'gpt-6.3-astra', reasoningEffort: 'high' })
assert.equal(nativeAdopted[0].model_state.current_source, 'pending_selection')
assert.equal(nativeAdopted[0].model_state.last_used.model, 'deepseek-flash')
assert.equal(nativeAdopted[0].model_state.source, 'dsh_projection')
assert.equal(nativeAdopted[0].model_state.freshness, 'live')
assert.equal(bindCalls, 0)
assert.match(await readFile(path.join(socketRoot, 'sessions.json'), 'utf8'), /"binding":"native"/)
const refreshesBeforeResume = titleRefreshes.length
const completed = await runTurn({ type: 'start', taskId, prompt: 'native cwd continuation', sessionId: nativeBare, model: 'fixture' },
  { kind: 'completed', text: 'native cwd preserved' })
assert.equal(completed.find(line => line.type === 'result').exitCode, 0)
assert.equal(prompts.at(-1).sessionId, nativeBare)
assert.equal(titleRefreshes.length, refreshesBeforeResume, 'continuing a Session must not refresh its title')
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

const catalogTurn = await runTurn({ type: 'start', taskId: catalogTaskId, workspaceId: workspaceA,
  prompt: 'catalog provider turn', model: 'agy2dsh-model', agentPreset: 'agy-dsh-standard', reasoningEffort: 'high' },
  { kind: 'completed', text: 'catalog provider ok' })
assert.equal(catalogTurn.find(line => line.type === 'result').exitCode, 0)
assert.equal(catalogTurn.find(line => line.type === 'session').agentPreset, 'agy-dsh-standard')
assert.equal(createdRequests.at(-1).agentPreset, 'agy-dsh-standard')
assert.deepEqual(selectedModels.at(-1), { provider: 'agy2dsh', model: 'agy2dsh-model', reasoningEffort: 'high' })
await new Promise(resolve => setTimeout(resolve, 25))
assert.ok(titleRefreshes.includes(createdSessionId), 'a newly created RCM session must use the native title service')
assert.equal(renamedTitles.at(-1), 'rcm_Fixture RCM native title')
assert.ok(renamedTitles.every(title => !title.includes(workspaceA) && !title.includes(taskId)))

const bridgeCatalog = (await request({ type: 'catalog' }, lines => lines.some(line => line.includes('"type":"catalog"')))).find(line => line.type === 'catalog')
assert.deepEqual(bridgeCatalog.models.map(m => m.id), ['fixture', 'agy2dsh-model', 'agy2dsh/shared-model', 'other-provider/shared-model'])
assert.ok(!bridgeCatalog.models.some(m => m.id === 'unlisted-live-model' || m.model === 'unlisted-live-model'))
assert.ok(!bridgeCatalog.models.some(m => m.model === 'gone-model' || m.model === 'ambiguous-model'))
assert.deepEqual(bridgeCatalog.models.find(m => m.id === 'agy2dsh-model').reasoning_efforts, ['low', 'high'])
assert.equal(bridgeCatalog.models.find(m => m.id === 'agy2dsh-model').default_reasoning_effort, 'high')
assert.equal(bridgeCatalog.default_model, 'fixture')
assert.equal(bridgeCatalog.default_canonical, 'fixture/fixture')
assert.deepEqual(bridgeCatalog.presets.map(p => p.id), ['standard', 'agy-native', 'agy-dsh-standard', 'agy-optimized-e2'])
assert.equal(bridgeCatalog.host_default_preset, 'standard')

const beforeRejectCreates = createdRequests.length
const unlistedModel = await request({ type: 'start', taskId: ambiguousTaskId, workspaceId: workspaceA,
  prompt: 'unlisted model turn', model: 'unlisted-live-model' }, lines => lines.some(line => line.includes('"type":"error"')))
assert.equal(unlistedModel[0].code, 'MODEL_NOT_ALLOWED')
const missingProvider = await request({ type: 'start', taskId: ambiguousTaskId, workspaceId: workspaceA,
  prompt: 'gone provider turn', model: 'gone-model' }, lines => lines.some(line => line.includes('"type":"error"')))
assert.equal(missingProvider[0].code, 'MODEL_UNAVAILABLE')
const ambiguousModel = await request({ type: 'start', taskId: ambiguousTaskId, workspaceId: workspaceA,
  prompt: 'ambiguous provider turn', model: 'ambiguous-model' }, lines => lines.some(line => line.includes('"type":"error"')))
assert.equal(ambiguousModel[0].code, 'MODEL_AMBIGUOUS')
assert.match(ambiguousModel[0].error, /multiple DSH providers/)
const ambiguousAllowlist = await request({ type: 'start', taskId: ambiguousTaskId, workspaceId: workspaceA,
  prompt: 'ambiguous allowlist turn', model: 'shared-model' }, lines => lines.some(line => line.includes('"type":"error"')))
assert.equal(ambiguousAllowlist[0].code, 'MODEL_AMBIGUOUS')
const badEffort = await request({ type: 'start', taskId: ambiguousTaskId, workspaceId: workspaceA,
  prompt: 'fake effort turn', model: 'agy2dsh-model', reasoningEffort: 'ultra' }, lines => lines.some(line => line.includes('"type":"error"')))
assert.equal(badEffort[0].code, 'REASONING_EFFORT_UNAVAILABLE')
const unsupportedEffort = await request({ type: 'start', taskId: ambiguousTaskId, workspaceId: workspaceA,
  prompt: 'effort on non-reasoning model', model: 'fixture', reasoningEffort: 'low' }, lines => lines.some(line => line.includes('"type":"error"')))
assert.equal(unsupportedEffort[0].code, 'REASONING_EFFORT_UNAVAILABLE')
const unlistedPreset = await request({ type: 'start', taskId: ambiguousTaskId, workspaceId: workspaceA,
  prompt: 'unlisted preset', model: 'fixture', agentPreset: 'unlisted-preset' }, lines => lines.some(line => line.includes('"type":"error"')))
assert.equal(unlistedPreset[0].code, 'PRESET_NOT_ALLOWED')
const brokenPreset = await request({ type: 'start', taskId: ambiguousTaskId, workspaceId: workspaceA,
  prompt: 'broken preset', model: 'fixture', agentPreset: 'broken-preset' }, lines => lines.some(line => line.includes('"type":"error"')))
assert.equal(brokenPreset[0].code, 'PRESET_UNAVAILABLE')
catalogFails = true
const catalogOffline = await request({ type: 'start', taskId: ambiguousTaskId, workspaceId: workspaceA,
  prompt: 'catalog offline', model: 'fixture' }, lines => lines.some(line => line.includes('"type":"error"')))
assert.equal(catalogOffline[0].code, 'MODEL_CATALOG_UNAVAILABLE')
catalogFails = false
assert.equal(createdRequests.length, beforeRejectCreates, 'preflight rejections must never create orphan DSH sessions')

const canonicalTurn = await runTurn({ type: 'start', taskId: ambiguousTaskId, workspaceId: workspaceA,
  prompt: 'canonical provider/model turn', model: 'other-provider/shared-model', agentPreset: 'agy-optimized-e2' },
  { kind: 'completed', text: 'canonical ok' })
assert.equal(canonicalTurn.find(line => line.type === 'result').exitCode, 0)
assert.deepEqual(selectedModels.at(-1), { provider: 'other-provider', model: 'shared-model' })
assert.equal(createdRequests.at(-1).agentPreset, 'agy-optimized-e2')

const sessionsBeforeOrphan = await readFile(path.join(socketRoot, 'sessions.json'), 'utf8')
selectModelError = Object.assign(new Error('Select an available model before sending a message.'), { code: 'session/model-unavailable' })
const selectModelRejected = await request({ type: 'start', taskId: ambiguousTaskId, workspaceId: workspaceA,
  prompt: 'selectModel rejection cleanup', model: 'fixture' }, lines => lines.some(line => line.includes('"type":"error"')))
selectModelError = null
assert.equal(selectModelRejected[0].code, 'MODEL_UNAVAILABLE')
assert.equal(archivedSessions.length, 1, 'failed selectModel must archive the orphan blank session')
assert.equal(await readFile(path.join(socketRoot, 'sessions.json'), 'utf8'), sessionsBeforeOrphan, 'failed selectModel must not persist an orphan session binding')

const failureAdopted = await request({ type: 'adopt', sessionId: failureId }, lines => lines.some(line => line.includes('"type":"session"')))
assert.equal(failureAdopted[0].binding, 'native')
assert.equal(failureAdopted[0].agentPreset, 'standard')
const resumeRejectPreset = await request({ type: 'start', taskId, prompt: 'reject preset switch on resume',
  sessionId: failureId, model: 'fixture', agentPreset: 'agy-native' }, lines => lines.some(line => line.includes('"type":"error"')))
assert.equal(resumeRejectPreset[0].code, 'INVALID_REQUEST')
const resumeRejectEffort = await request({ type: 'start', taskId, prompt: 'reject effort switch on resume',
  sessionId: failureId, model: 'fixture', reasoningEffort: 'low' }, lines => lines.some(line => line.includes('"type":"error"')))
assert.equal(resumeRejectEffort[0].code, 'INVALID_REQUEST')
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

// ── Native history ─────────────────────────────────────────────────────────

const emptyHistoryId = 'session-12345678-abcd-abcd-abcd-000000000010'
const migrationHistoryId = 'session-12345678-abcd-abcd-abcd-000000000011'
const missingHistoryId = 'session-12345678-abcd-abcd-abcd-000000000012'
emptySessions.add(emptyHistoryId)
migrationSessions.add(migrationHistoryId)

const historyEvents = [
  { type: 'system/message', seq: 0, time: 1000, surfaceOp: 'append', data: { turn: 1, step: 1,
    message: { id: 'msg-system', role: 'system', source: { kind: 'system-prompt' },
      content: [{ type: 'text', text: 'system secret prompt' }] } } },
  { type: 'user/message', seq: 1, time: 1001, surfaceOp: 'append', data: { id: 'msg-synthetic', role: 'user',
    source: { kind: 'agent' }, content: [{ type: 'text', text: 'synthetic context' }] } },
  { type: 'user/message', seq: 2, time: 1002, surfaceOp: 'append', data: { id: 'msg-user-1', role: 'user',
    source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] } },
  { type: 'assistant/message', seq: 3, time: 1003, surfaceOp: 'append', data: { turn: 1, step: 1,
    message: { id: 'msg-assistant-1', role: 'assistant', source: { kind: 'model', provider: 'fixture', model: 'fixture' },
      content: [
        { type: 'reasoning', text: 'reasoning secret' },
        { type: 'text', text: 'Visible answer' },
        { type: 'tool-call', id: 'call-1', name: 'bash', arguments: '{"command":"tool argument secret"}' },
      ] }, stream: [] } },
  { type: 'developer/message', seq: 4, time: 1004, surfaceOp: 'append', data: { turn: 1, step: 1,
    message: { id: 'msg-developer', role: 'developer', source: { kind: 'system-prompt' },
      content: [{ type: 'text', text: 'developer secret' }] } } },
  { type: 'tool/result', seq: 5, time: 1005, surfaceOp: 'append', data: { turn: 1, step: 1,
    message: { id: 'msg-tool', role: 'tool', source: { kind: 'tool', callId: 'call-1' },
      content: [{ type: 'text', text: 'tool output secret' }] } } },
  { type: 'user/message', seq: 6, time: 1006, surfaceOp: 'append', data: { id: 'msg-user-secret', role: 'user',
    source: { kind: 'user' }, content: [{ type: 'text', text: 'Authorization: Bearer super-secret-token sk-live-secret' }] } },
  { type: 'assistant/message', seq: 7, time: 1007, surfaceOp: { op: 'replace', startSeq: 3, endSeq: 3 },
    data: { turn: 1, step: 1, message: { id: 'msg-replacement', role: 'assistant',
      source: { kind: 'model', provider: 'fixture', model: 'fixture' },
      content: [{ type: 'text', text: 'replacement must not appear' }] }, stream: [] } },
  { type: 'assistant/message', seq: 8, time: 1008, surfaceOp: 'append', data: { turn: 1, step: 1,
    message: { id: 'msg-empty', role: 'assistant', source: { kind: 'model', provider: 'fixture', model: 'fixture' },
      content: [] }, stream: [] } },
  { type: 'assistant/message', seq: 9, time: 1009, surfaceOp: 'append', data: { turn: 2, step: 1,
    message: { id: 'msg-long', role: 'assistant', source: { kind: 'model', provider: 'fixture', model: 'fixture' },
      content: [{ type: 'text', text: 'L'.repeat(10000) }] }, stream: [] } },
  { type: 'user/message', seq: 10, time: 1010, surfaceOp: 'append', data: { id: 'msg-newest', role: 'user',
    source: { kind: 'user' }, content: [{ type: 'text', text: 'newest user' }] } },
]
historyById.set(nativeBare, historyEvents)

const promptsBeforeHistory = prompts.length
runState.set(nativeBare, { running: true, queue: [] })
const historyFirst = (await request({ type: 'history', sessionId: nativeBare, limit: 20 },
  lines => lines.some(line => line.includes('"type":"history"')))).find(line => line.type === 'history')
assert.equal(historyFirst.session_id, nativeBare)
assert.equal(historyFirst.through_seq, 10)
assert.equal(historyFirst.has_more, false)
assert.deepEqual(historyFirst.messages.map(message => message.role), ['user', 'assistant', 'user', 'assistant', 'user'])
assert.deepEqual(historyFirst.messages.map(message => message.seq), [2, 3, 6, 9, 10])
assert.equal(historyFirst.messages[0].message_id, 'msg-user-1')
assert.equal(historyFirst.messages[1].message_id, 'msg-assistant-1')
assert.equal(historyFirst.messages[1].text, 'Visible answer')
assert.match(historyFirst.messages[2].text, /Authorization=\[redacted\]/)
assert.doesNotMatch(JSON.stringify(historyFirst), /super-secret|sk-live|reasoning secret|tool argument secret|tool output secret|developer secret|replacement must not appear|synthetic context/)
const longMessage = historyFirst.messages.find(message => message.seq === 9)
assert.equal(longMessage.text.length, 8192)
assert.equal(longMessage.truncated, true)
assert.equal(longMessage.next_offset, 8192)
assert.equal(historyFirst.messages.at(-1).text, 'newest user')
assert.equal(prompts.length, promptsBeforeHistory, 'history must never submit a prompt')

const historyContinued = (await request({ type: 'history', sessionId: nativeBare, limit: 20,
  beforeSeq: 10, throughSeq: 10, textSeq: 9, textOffset: 8192 },
lines => lines.some(line => line.includes('"type":"history"')))).find(line => line.type === 'history')
const longRemainder = historyContinued.messages.find(message => message.seq === 9)
assert.equal(longRemainder.text, 'L'.repeat(1808))
assert.equal(longRemainder.truncated, undefined)
assert.equal(longRemainder.offset, 8192)
assert.equal(historyContinued.messages.some(message => message.seq === 10), false)

// A pinned cut stays stable even when the Session appends more events.
historyEvents.push({ type: 'user/message', seq: 11, time: 1011, surfaceOp: 'append', data: { id: 'msg-later', role: 'user',
  source: { kind: 'user' }, content: [{ type: 'text', text: 'later event' }] } })
const historyPinned = (await request({ type: 'history', sessionId: nativeBare, limit: 20, throughSeq: 10 },
  lines => lines.some(line => line.includes('"type":"history"')))).find(line => line.type === 'history')
assert.equal(historyPinned.through_seq, 10)
assert.equal(historyPinned.messages.some(message => message.seq === 11), false)
assert.equal(historyPinned.messages.at(-1).text, 'newest user')
historyEvents.pop()

runState.set(nativeBare, { running: false, queue: [], pendingInput: ['approval'] })
const approvalHistory = (await request({ type: 'history', sessionId: nativeBare, limit: 5 },
  lines => lines.some(line => line.includes('"type":"history"')))).find(line => line.type === 'history')
assert.equal(approvalHistory.type, 'history')
assert.ok(approvalHistory.messages.length > 0, 'pending owner input must not hide persisted history')
runState.delete(nativeBare)

const emptyHistory = (await request({ type: 'history', sessionId: emptyHistoryId },
  lines => lines.some(line => line.includes('"type":"history"') || line.includes('"type":"error"'))))[0]
assert.equal(emptyHistory.type, 'history')
assert.deepEqual(emptyHistory.messages, [])
assert.equal(emptyHistory.has_more, false)

const migrationHistory = (await request({ type: 'history', sessionId: migrationHistoryId },
  lines => lines.some(line => line.includes('"type":"error"'))))[0]
assert.equal(migrationHistory.code, 'HISTORY_FORMAT_UNSUPPORTED')

const missingHistory = (await request({ type: 'history', sessionId: missingHistoryId },
  lines => lines.some(line => line.includes('"type":"error"'))))[0]
assert.equal(missingHistory.code, 'SESSION_NOT_FOUND')

conflictSessions.add(missingHistoryId)
const concurrentHistory = (await request({ type: 'history', sessionId: missingHistoryId },
  lines => lines.some(line => line.includes('"type":"error"'))))[0]
assert.equal(concurrentHistory.code, 'HISTORY_CONCURRENT_UPDATE')
conflictSessions.delete(missingHistoryId)

staleSessions.add(missingHistoryId)
const staleHistory = (await request({ type: 'history', sessionId: missingHistoryId, throughSeq: 99 },
  lines => lines.some(line => line.includes('"type":"error"'))))[0]
assert.equal(staleHistory.code, 'HISTORY_CURSOR_STALE')
staleSessions.delete(missingHistoryId)

const invalidHistory = (await request({ type: 'history', sessionId: 'not a session id' },
  lines => lines.some(line => line.includes('"type":"error"'))))[0]
assert.equal(invalidHistory.code, 'INVALID_HISTORY_REQUEST')

const badOffset = (await request({ type: 'history', sessionId: nativeBare, textOffset: -1 },
  lines => lines.some(line => line.includes('"type":"error"'))))[0]
assert.equal(badOffset.code, 'INVALID_HISTORY_REQUEST')
assert.ok(historyReadEvents > 0)

for (const dispose of disposers.reverse()) { try { await dispose?.() } catch {} }
await rm(root, { recursive: true, force: true })
await rm(socketRoot, { recursive: true, force: true })
console.log('dev bridge plugin fixture passed')
