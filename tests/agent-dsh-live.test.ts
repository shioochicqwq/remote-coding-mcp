import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createManualClient } from '../src/auth/client-registry.js'
import { loadConfig } from '../src/config.js'
import { startRemoteCodingServer, type RunningServer } from '../src/server.js'

const runtimeDir = process.env.RCM_TEST_AGENT_DSH_RUNTIME
const nodePath = process.env.RCM_TEST_AGENT_DSH_NODE
const liveUrl = process.env.RCM_TEST_AGENT_DSH_MODEL_URL
const liveKey = process.env.RCM_TEST_AGENT_DSH_MODEL_KEY_FILE
const model = process.env.RCM_TEST_AGENT_DSH_MODEL ?? 'deepseek-flash'
const fixtureKey = 'fixture-harness-upstream-key'
const fullRoot = process.env.RCM_TEST_AGENT_FULL_ACCESS_ROOT
const workerUid = Number(process.env.RCM_TEST_AGENT_FULL_ACCESS_UID ?? 65534)

// A deterministic Messages endpoint, not a substitute for a real model acceptance.
function scriptedModel() {
  let calls = 0
  let resumeHistory = false
  let holdReached = false
  let boundaryObserved = false
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    assert.equal(req.url, '/v1/messages')
    assert.equal(req.headers['x-api-key'], fixtureKey)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    assert.equal(body.model, model)
    assert.ok(body.tools.some((tool: { name: string }) => tool.name === 'bash'))
    assert.equal(body.tools.some((tool: { name: string }) => /subagent|workflow/i.test(tool.name)), false)
    const messages = JSON.stringify(body.messages)
    if (body.messages.at(-1)?.content?.some?.((part: { type?: string; content?: unknown }) => part.type === 'tool_result' &&
      JSON.stringify(part.content).includes('rcm-fixture-boundary-ok'))) boundaryObserved = true
    if (messages.includes('RCM_FAIL')) {
      res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'synthetic upstream failure' } }))
      return
    }
    if (messages.includes('RCM_HOLD')) {
      holdReached = true
      // Allow the test to interrupt a genuine DSH turn waiting on the model.
      return
    }
    const turnTwo = messages.includes('RCM_REVISION')
    if (turnTwo && messages.includes('RCM_INITIAL')) resumeHistory = true
    const toolDone = messages.includes(turnTwo ? 'check-revised-ok' : 'check-initial-ok')
    const readDone = messages.includes(turnTwo ? 'initial' : 'original') && body.messages.at(-1)?.content?.some?.((part: { type?: string; content?: unknown }) => part.type === 'tool_result')
    const makeTool = (command: string) => ({ type: 'tool_use' as const, id: `toolu_${++calls}`, name: 'bash', input: { description: 'Check and update fixture file', command, timeoutMs: 3000 } })
    const historyContinued = messages.includes('RCM_INITIAL')
    const block = toolDone ? { type: 'text' as const, text: `Changed note.txt and verified with grep. ${turnTwo ? 'Revision' : 'Initial'} complete. History: ${historyContinued ? 'session-history-continued' : 'fresh'}.` }
      : readDone ? makeTool(turnTwo
        ? `printf 'revised\\n' > note.txt; grep -qx revised note.txt && echo check-revised-ok`
        : `printf 'initial\\n' > note.txt; grep -qx initial note.txt && echo check-initial-ok`)
        : makeTool(fullRoot
          ? `test -r /etc/hostname && test "$(id -u)" = ${workerUid} && test ! -r '${fullRoot}/private/model.key' && : > /dev/tcp/127.0.0.1/${(server.address() as { port: number }).port} && printf 'rcm-fixture-boundary-ok\\n' && cat note.txt`
          : `test ! -e /etc/hostname && ! ( : > /dev/tcp/127.0.0.1/${(server.address() as { port: number }).port} ) 2>/dev/null && printf 'rcm-fixture-boundary-ok\\n' && cat note.txt`)
    const reason = block.type === 'tool_use' ? 'tool_use' : 'end_turn'
    const id = `msg_${calls}`
    if (!body.stream) {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id, type: 'message', role: 'assistant', model, content: [block], stop_reason: reason, usage: { input_tokens: 10, output_tokens: 10 } }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const send = (type: string, fields = {}) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`)
    send('message_start', { message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } })
    send('content_block_start', { index: 0, content_block: block.type === 'tool_use' ? { ...block, input: {} } : { type: 'text', text: '' } })
    send('content_block_delta', { index: 0, delta: block.type === 'tool_use' ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } : { type: 'text_delta', text: block.text } })
    send('content_block_stop', { index: 0 })
    send('message_delta', { delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 10 } })
    send('message_stop')
    res.end()
  })
  return { server, history: () => resumeHistory, held: () => holdReached, checkedBoundary: () => boundaryObserved }
}

test(`real DSH in RCM ${fullRoot ? 'Full Access worker' : 'sandbox'} via MCP: tool loop, reconnect, follow-up, permissions and cancellation`, {
  skip: !runtimeDir || !nodePath || process.platform !== 'linux', timeout: 400_000,
}, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-agent-dsh-test-'))
  const repo = 'demo/agent-fixture'
  const registry = path.join(root, 'clients')
  const seed = path.join(root, 'seed')
  const bare = path.join(root, 'remote.git')
  if (fullRoot) assert.match(fullRoot, /^\/var\/tmp\/rcm-agent-worker-[a-zA-Z0-9]+$/)
  const keyPath = fullRoot ? path.join(fullRoot, 'private', 'model.key') : path.join(root, 'model.key')
  const importRoot = path.join(root, 'dsh-import')
  await fs.mkdir(importRoot, { recursive: true })
  const fixture = liveUrl ? undefined : scriptedModel()
  let app: RunningServer | undefined
  t.after(async () => {
    try { await app?.close() } finally {
      if (fixture) await new Promise<void>(resolve => { fixture.server.close(() => resolve()); fixture.server.closeAllConnections() })
      await fs.rm(root, { recursive: true, force: true })
    }
  })
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, timeout: 7000, stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH, HOME: root } })
  await fs.mkdir(registry, { mode: 0o700 })
  git('init', '--initial-branch=main', seed)
  await fs.writeFile(path.join(seed, 'note.txt'), 'original\n')
  git('-C', seed, 'add', 'note.txt')
  git('-C', seed, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'seed')
  git('clone', '--bare', seed, bare)
  let messagesUrl = liveUrl
  if (fixture) {
    await fs.writeFile(keyPath, fixtureKey, { mode: 0o600, flag: 'wx' })
    await new Promise<void>(resolve => fixture.server.listen(0, '127.0.0.1', resolve))
    const address = fixture.server.address()
    assert.ok(address && typeof address !== 'string')
    messagesUrl = `http://127.0.0.1:${address.port}/v1/messages`
  }
  const config = loadConfig({ host: '127.0.0.1', port: 0, publicBaseUrl: 'http://127.0.0.1',
    dataDir: fullRoot ? path.join(fullRoot, 'control') : path.join(root, 'state'), workspaceDir: path.join(fullRoot ?? root, 'workspaces'),
    deploymentProfile: 'isolated', execBackend: fullRoot ? 'local' : 'sandbox', allowUnsandboxedExec: Boolean(fullRoot),
    workerIdentity: fullRoot ? { socketPath: path.join(fullRoot, 'socket', 'worker.sock'), workspaceDir: path.join(fullRoot, 'workspaces'),
      scratchDir: path.join(fullRoot, 'scratch'), uid: workerUid } : undefined,
    authMode: 'oauth21', oauthClientRegistry: registry, oauthAdminPassword: '', allowedRepos: [repo],
    githubToken: 'fixture-unused', githubApiBaseUrl: 'https://api.github.com',
    runtimeProvider: 'native', runtimeToolMode: 'compatible', enabledRuntimeProviders: ['native'], workspaceSharing: 'all',
    agentDsh: { runtimeDir: runtimeDir!, nodePath: nodePath!, modelKeyFile: liveKey ?? keyPath, messagesUrl: messagesUrl!, models: [model], importRoot },
  })
  const boot = () => startRemoteCodingServer(config, { testLocalRemotes: new Map([[repo, bare]]) })
  app = await boot()

  async function register(name: string) {
    const redirect_uri = `https://client.example.test/${name}`
    const output = path.join(root, `${name}.json`)
    const client_id = await createManualClient(registry, name, redirect_uri, output)
    const { client_secret } = JSON.parse(await fs.readFile(output, 'utf8'))
    return { client_id, client_secret, redirect_uri }
  }
  async function connect(client: Awaited<ReturnType<typeof register>>) {
    const code_verifier = randomBytes(32).toString('base64url')
    const challenge = createHash('sha256').update(code_verifier).digest('base64url')
    const query = new URLSearchParams({ client_id: client.client_id, redirect_uri: client.redirect_uri, response_type: 'code', code_challenge_method: 'S256', code_challenge: challenge })
    const authorize = await fetch(`${app!.baseUrl}/oauth/authorize?${query}`, { redirect: 'manual' })
    assert.equal(authorize.status, 302)
    await authorize.body?.cancel()
    const code = new URL(authorize.headers.get('location')!).searchParams.get('code')!
    const response = await fetch(`${app!.baseUrl}/oauth/token`, { method: 'POST', body: new URLSearchParams({ ...client, code, code_verifier, grant_type: 'authorization_code' }) })
    assert.equal(response.status, 200)
    const { access_token } = await response.json() as { access_token: string }
    return async (name: string, args = {}, allowError = false) => {
      const reply = await fetch(app!.baseUrl + '/mcp', { method: 'POST', signal: AbortSignal.timeout(20_000), headers: {
        Authorization: `Bearer ${access_token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })
      assert.equal(reply.status, 200, name)
      const json = await reply.json() as { result?: { isError?: boolean; content: { text: string }[] } }
      assert.ok(json.result, `${name} returned no tool result`)
      const text = json.result.content[0].text
      if (allowError) return json.result
      assert.ok(!json.result.isError, `${name}: ${text}`)
      return name.startsWith('agent_') || name === 'open_workspace' ? JSON.parse(text) : text
    }
  }
  const owner = await register('owner')
  let call = await connect(owner)
  const other = await connect(await register('other'))
  const caps = await call('agent_capabilities')
  assert.equal(caps.harnesses[0].id, 'dsh')
  assert.equal(caps.isolation, fullRoot ? 'rcm_full_access_worker' : 'rcm_linux_bubblewrap')
  assert.equal(caps.limits.default_timeout_ms, null)
  assert.equal(caps.limits.max_timeout_ms, null)
  const { workspace_id } = await call('open_workspace', { repository: repo, task: 'DSH turn fixture' })
  const prompt = 'RCM_INITIAL: Read note.txt with bash, replace its content with exactly initial followed by a newline, and verify with grep -qx initial note.txt. Report the result. No other changes.'
  assert.ok((await other('agent_submit', { workspace_id, prompt }, true)).isError)
  const input = { workspace_id, prompt, client_request_id: 'fixture-initial' }
  const task = await call('agent_submit', input)
  assert.equal((await call('agent_submit', input)).task_id, task.task_id)
  assert.ok((await call('agent_submit', { ...input, prompt: 'different input' }, true)).isError)
  assert.ok((await other('agent_status', { task_id: task.task_id }, true)).isError)
  // Replace the OAuth/HTTP client while the task is independent of MCP.
  call = await connect(owner)
  async function poll(taskId: string, expected: string) {
    const deadline = Date.now() + 150_000
    let cursor = 0
    const events: any[] = []
    for (;;) {
      const status = await call('agent_status', { task_id: taskId, cursor, limit: 2, wait_ms: 3000 })
      cursor = status.next_cursor
      events.push(...status.events)
      if (!['queued', 'running'].includes(status.status) && !status.has_more) {
        assert.equal(status.status, expected, JSON.stringify({ status: status.status, failure: status.failure, events }).slice(0, 1800))
        return { status, events }
      }
      assert.ok(Date.now() < deadline, 'task did not settle')
    }
  }
  const first = await poll(task.task_id, 'completed')
  assert.equal(first.status.exit_code, 0)
  assert.ok(first.events.some(event => event.kind === 'tool' && event.name === 'bash'))
  assert.match(await call('read', { workspace_id, file_path: 'note.txt' }), /1\|initial/)
  assert.match(await call('exec', { workspace_id, command: 'grep -qx initial note.txt', sync_wait_ms: 1000 }), /exit_code: 0/)
  assert.match(JSON.stringify(first.status.changes), /note\.txt/)
  await app.close()
  app = await boot()
  call = await connect(owner)
  assert.equal((await call('agent_status', { task_id: task.task_id })).status, 'completed')
  const revision = await call('agent_message', { session_id: task.session_id,
    prompt: 'RCM_REVISION: Read note.txt with bash again, replace initial with exactly revised and a newline, verify with grep -qx revised note.txt, and report. No other changes.', client_request_id: 'fixture-revision' })
  assert.equal(revision.session_id, task.session_id)
  await poll(revision.task_id, 'completed')
  assert.match(await call('read', { workspace_id, file_path: 'note.txt' }), /1\|revised/)
  assert.match(await call('exec', { workspace_id, command: 'grep -qx revised note.txt', sync_wait_ms: 1000 }), /exit_code: 0/)
  if (fixture) {
    assert.ok(fixture.checkedBoundary(), 'the DSH bash tool observed the expected execution boundary')
    assert.ok(fixture.history(), 'native DSH supplied the first turn on resume')
    // Copy the real DSH session into an import root, then adopt it through MCP.
    const sessionsRoot = path.join(config.dataDir, 'agent-delegation', 'sessions', revision.session_id)
    const projects = await fs.readdir(sessionsRoot)
    const project = projects.find(name => name.startsWith('--workspace'))
    assert.ok(project, 'imported session directory exists')
    const nativeId = (await fs.readdir(path.join(sessionsRoot, project!)))[0]
    assert.ok(nativeId)
    const destination = path.join(importRoot, project!, nativeId!)
    await fs.mkdir(destination, { recursive: true })
    await fs.copyFile(path.join(sessionsRoot, project!, nativeId!, 'session.v4.jsonl.zstd'), path.join(destination, 'session.v4.jsonl.zstd'))
    const listed = await call('agent_sessions')
    assert.ok(listed.sessions.some((item: { native_session_id: string }) => item.native_session_id === nativeId), 'advertised session is listed')
    assert.ok((await call('agent_adopt', { workspace_id, native_session_id: nativeId, prompt: 'RCM_REVISION: continue', model }, true)).isError, 'adoption needs explicit consent')
    const adopted = await call('agent_adopt', { workspace_id, native_session_id: nativeId, prompt: 'RCM_REVISION: continue the adopted conversation', consent_adopt: true, model, client_request_id: 'adopt-' + nativeId!.slice(-8) })
    assert.ok(adopted.session_id && adopted.session_id !== revision.session_id)
    const adoptedResult = await poll(adopted.task.task_id, 'completed')
    assert.match(adoptedResult.status.final_report ?? '', /session-history-continued/, 'adopted session carried the old conversation')
    assert.match(await call('read', { workspace_id, file_path: 'note.txt' }), /revised/)

    const abnormal = await call('agent_submit', { workspace_id, prompt: 'RCM_FAIL', timeout_ms: 30000 })
    const failed = await poll(abnormal.task_id, 'failed')
    assert.match(failed.status.failure, /upstream.*400/i)
    const holding = await call('agent_submit', { workspace_id, prompt: 'RCM_HOLD', timeout_ms: 30000 })
    for (let i = 0; i < 100; i++) {
      if (fixture.held()) break
      await delay(50)
    }
    assert.equal(fixture.held(), true, 'actual DSH process was waiting on the model')
    assert.ok((await call('agent_message', { session_id: holding.session_id, prompt: 'cannot inject while running' }, true)).isError)
    assert.ok((await call('exec', { workspace_id, command: 'true' }, true)).isError, 'active DSH holds the existing write lease')
    await call('agent_cancel', { task_id: holding.task_id })
    await poll(holding.task_id, 'cancelled')
    assert.match(await call('read', { workspace_id, file_path: 'note.txt' }), /1\|revised/)
  }
})
