import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:https'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { loadConfig } from '../src/config.js'
import { createAgyRemoteAgentAdapter, listAgySessions } from '../src/delegation/agy-remote.js'
import { AgentManager, type AgentAdapter, type AgentEvent } from '../src/delegation/manager.js'
import { WorkspaceManager } from '../src/workspace/manager.js'
import { StateStore } from '../src/workspace/store.js'

test('AGY Remote HTTPS adapter: existing and new sessions, model, cwd, authorization, receipts, cancel and restart', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-agy-'))
  const workspaceRoot = '/fixture/remote-visible'
  const token = 'fixture-AGY-token-do-not-disclose'
  const tokenFile = path.join(root, 'token')
  const keyFile = path.join(root, 'key.pem')
  const certFile = path.join(root, 'cert.pem')
  const owner = 'agy-owner'
  const workspaceId = 'ws_' + 'a'.repeat(24)
  const checkout = path.join(root, 'workspaces', workspaceId, 'checkout')
  await fs.mkdir(checkout, { recursive: true })
  await fs.writeFile(tokenFile, token, { mode: 0o600 })
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', keyFile, '-out', certFile], { stdio: 'ignore' })
  type Event = { seq: number; type: string; data: Record<string, unknown> }
  type Row = { id: string; cwd: string; title: string; model: string; events: Event[]; turn: number; live: boolean; lastActivity: number }
  const rows = new Map<string, Row>()
  const receipts = new Map<string, Record<string, unknown>>()
  const existing = 'agy_00000000-0000-4000-8000-000000000001'
  const tempSession = 'agy_00000000-0000-4000-8000-000000000099'
  const nativeCwd = '/fixture/existing'
  rows.set(existing, { id: existing, cwd: nativeCwd, title: 'Existing', model: 'native-model', events: [], turn: 0, live: true, lastActivity: Date.now() })
  rows.set(tempSession, { id: tempSession, cwd: '/tmp/rcm-agy-temp-fixture', title: 'Temp', model: 'native-model', events: [], turn: 0, live: false, lastActivity: Date.now() - 1000 })
  let creates = 0, sends = 0, stops = 0, configReads = 0
  const add = (row: Row, type: string, data: Record<string, unknown>) =>
    row.events.push({ seq: row.events.length + 1, type, data })
  const server = createServer({ key: await fs.readFile(keyFile), cert: await fs.readFile(certFile) }, (req, res) => {
    void (async () => {
      const json = (status: number, value: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)) }
      if (req.headers['x-mobile-token'] !== token) return json(401, { error: 'auth-required' })
      const url = new URL(req.url ?? '', 'https://localhost')
      const route = url.pathname.replace(/^\/agy\/m\/api/, '')
      let body: any = {}
      if (req.method === 'POST') {
        let raw = ''; for await (const chunk of req) raw += chunk.toString()
        body = JSON.parse(raw)
      }
      const id = body.sessionId ?? url.searchParams.get('sessionId')
      if (route === '/sessions' && req.method === 'GET') return json(200, { ok: true, sessions: [...rows.values()].map(({ events, ...row }) => row) })
      if (route === '/sessions' && req.method === 'POST') {
        assert.equal(body.harness, 'agy'); assert.equal(body.cwd, path.join(workspaceRoot, workspaceId, 'checkout'))
        const id = 'agy_00000000-0000-4000-8000-' + String(++creates + 1).padStart(12, '0')
        rows.set(id, { id, cwd: body.cwd, title: 'Created', model: body.model ?? 'native-model', events: [], turn: 0, live: true, lastActivity: Date.now() })
        return json(200, { ok: true, sessionId: id })
      }
      if (route === '/events') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(': test\n\n'); return }
      const row = rows.get(id)
      if (!row) return json(404, { error: 'agy-session-not-found' })
      if (route === '/session-config') { configReads++; return json(200, { ok: true, config: { model: row.model } }) }
      if (route === '/history') {
        const after = url.searchParams.get('after')
        const events = after === null ? row.events.slice(-1) : row.events.filter(e => e.seq > Number(after))
        return json(200, { ok: true, sessionId: id, events, after: events.at(-1)?.seq ?? 0 })
      }
      if (route === '/send') {
        sends++; const messageId = 'm_' + sends
        assert.equal(body.mode, 'followup'); assert.match(body.requestId, /^[A-Za-z0-9-]+$/)
        const result = { ok: true, accepted: true, agentId: id, messageId, mode: 'followup' }
        receipts.set(id + ':' + body.requestId, result)
        const turn = ++row.turn
        add(row, 'user/message', { messageId, text: body.text }); add(row, 'turn/start', { turn })
        add(row, 'tool/call', { turn, name: 'read_file' })
        if (body.text !== 'hold') {
          add(row, 'assistant/message', { turn, text: 'Report ' + token })
          add(row, 'turn/end', { turn, stopReason: 'end_turn', reason: { kind: 'completed' } })
        }
        if (body.text === 'receipt') { req.socket.destroy(); return }
        return json(200, result)
      }
      if (route === '/send-receipt') {
        const result = receipts.get(id + ':' + url.searchParams.get('requestId'))
        return result ? json(200, { ok: true, receipt: { status: 'done', result } }) : json(404, { error: 'receipt-not-found' })
      }
      if (route === '/sessions/stop') {
        stops++; add(row, 'turn/end', { turn: row.turn, stopReason: 'cancelled', reason: { kind: 'aborted' } })
        return json(200, { ok: true, accepted: true })
      }
      json(404, { error: 'not-found' })
    })().catch(err => { res.destroy(err) })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await fs.rm(root, { recursive: true, force: true }) })
  const config = loadConfig({
    dataDir: path.join(root, 'control'), workspaceDir: path.join(root, 'workspaces'), oauthClientRegistry: '',
    authMode: 'oauth21', deploymentProfile: 'development', allowedRepos: ['demo/repo'], maxConcurrentJobs: 2,
    workspaceSharing: 'explicit', agentDevBridge: undefined,
    agentAgyRemote: { url: 'https://127.0.0.1:' + address.port + '/agy/m', tokenFile, caFile: certFile,
      workspaceRoot, models: ['native-default', 'explicit-model'], defaultModel: 'native-default', clientIds: [owner] },
  })
  const store = new StateStore(config.dataDir); await store.init()
  const workspaces = new WorkspaceManager(config, store); await workspaces.init()
  await store.saveWorkspace({ id: workspaceId, repository: 'demo/repo', baseRef: 'main', baseCommit: 'fixture',
    branch: 'task/fixture', task: 'fixture', checkoutDir: checkout, createdAt: Date.now(), updatedAt: Date.now(), principal: owner })
  const agy = createAgyRemoteAgentAdapter(config)!
  const dsh: AgentAdapter = { id: 'dsh', models: ['fixture'], defaultModel: 'fixture',
    async run(input) { await input.emit({ kind: 'session', nativeSessionId: 'session-dsh-fixture' }); return { exitCode: 0, finalReport: 'DSH' } } }
  const list = await listAgySessions(config.agentAgyRemote!)
  assert.equal(list.sessions.length, 1)
  assert.equal(list.sessions[0].session_id, existing)
  assert.equal('running' in list.sessions[0], false)
  const listWithTemp = await listAgySessions(config.agentAgyRemote!, { includeTemporary: true })
  assert.equal(listWithTemp.sessions.length, 2)
  let manager = new AgentManager(config, workspaces, [dsh, agy]); await manager.init()
  t.after(async () => { await manager.close() })
  assert.deepEqual(manager.capabilities(owner).harnesses.map(a => a.id), ['dsh', 'antigravity'])
  assert.deepEqual(manager.capabilities('other').harnesses.map(a => a.id), ['dsh'])
  await assert.rejects(manager.adopt('other', { harness: 'antigravity', nativeSessionId: existing }), /not authorized/)
  await assert.rejects(manager.submit(owner, { workspaceId, harness: 'antigravity', model: 'unlisted', prompt: 'test' }), /model is unavailable/)
  const adopted = await manager.adopt(owner, { harness: 'antigravity', nativeSessionId: existing })
  assert.equal(adopted.cwd, nativeCwd); assert.equal(adopted.binding, 'native')
  assert.equal(adopted.model_changed, false); assert.equal(configReads, 0)
  const wait = async (task: { task_id: string }, expected: string) => {
    for (let i = 0; i < 100; i++) {
      const result = await manager.status(owner, task.task_id)
      if (result.status === expected) return result
      if (!['queued', 'running'].includes(result.status)) assert.fail(JSON.stringify(result))
      await delay(40)
    }
    assert.fail('Agent task did not settle: ' + task.task_id)
  }
  const first = await manager.message(owner, adopted.session_id, 'receipt')
  const result = await wait(first, 'completed')
  assert.equal(result.final_report, 'Report [redacted]')
  assert.equal(sends, 1, 'receipt recovery must not resend')
  assert.equal(creates, 0, 'adoption must not create an empty AGY session')
  const fresh = await manager.submit(owner, { harness: 'antigravity', workspaceId, model: 'explicit-model', prompt: 'new' })
  await wait(fresh, 'completed')
  assert.equal(creates, 1); assert.equal(configReads, 1)
  const ordinary = await manager.submit(owner, { workspaceId, prompt: 'still DSH' })
  assert.equal((await wait(ordinary, 'completed')).final_report, 'DSH')
  const held = await manager.message(owner, adopted.session_id, 'hold')
  for (let i = 0; i < 100 && sends < 3; i++) await delay(20)
  assert.equal(sends, 3)
  await manager.cancel(owner, held.task_id)
  await wait(held, 'cancelled')
  assert.equal(stops, 1)
  await manager.close()
  manager = new AgentManager(config, workspaces, [dsh, agy]); await manager.init()
  await wait(await manager.message(owner, adopted.session_id, 'resume'), 'completed')
  assert.equal(creates, 1, 'restart must continue same Remote session')
  assert.equal(configReads, 1, 'adopted session model must not be changed')
  const denied = await agy.run({ taskId: 'agent_task_' + 'b'.repeat(24), principal: 'other', nativeCwd,
    nativeSessionId: existing, sessionDirectory: root, model: 'native-default', prompt: 'not authorized',
    signal: new AbortController().signal, emit: async (_event: AgentEvent) => {} })
  assert.notEqual(denied.exitCode, 0)
  assert.equal(sends, 4)
})
