import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import http, { type RequestListener } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { createManualClient } from '../src/auth/client-registry.js'
import { assertSafeStartup, loadConfig, type ServerConfig } from '../src/config.js'
import { MODEL_BROKER_MAX_RESPONSE_BYTES, ModelBrokerClient } from '../src/net/model-broker.js'
import { startRemoteCodingServer } from '../src/server.js'

const repo = 'fixture/model-broker'
const workspace_id = `ws_${'1'.repeat(24)}`
const args = { workspace_id, model: 'gpt-6.2-sol' as const, prompt: '  Explicit request only.\n你好  ' }
const brokerInput = { model: args.model, prompt: args.prompt, max_output_tokens: 1024 }

type ToolResult = { isError?: boolean; content: { type: string; text: string }[] }
type Tool = { name: string; inputSchema: { properties: Record<string, object>; required: string[]; additionalProperties: boolean } }

async function socketServer(t: TestContext, listener: RequestListener) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-model-'))
  const socketPath = path.join(root, 'broker.sock')
  const server = http.createServer(listener)
  t.after(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await fs.rm(root, { recursive: true, force: true })
  })
  const listening = once(server, 'listening')
  server.listen(socketPath)
  await listening
  return { root, socketPath }
}

async function appFixture(t: TestContext, root: string, overrides: Partial<ServerConfig> = {}) {
  const registry = await fs.mkdtemp(path.join(root, 'clients-'))
  const dataDir = await fs.mkdtemp(path.join(root, 'rcm-'))
  const config = loadConfig({
    host: '127.0.0.1', port: 0, publicBaseUrl: 'https://mcp-fixture.example.test', deploymentProfile: 'isolated',
    authMode: 'oauth21', oauthClientRegistry: registry, oauthAdminPassword: '', githubToken: 'fixture-not-sent',
    githubApiBaseUrl: 'https://api.github.com', allowProtectedBranchPush: false, execBackend: 'local', allowUnsandboxedExec: true,
    dataDir, workspaceDir: path.join(dataDir, 'workspaces'), allowedRepos: [repo], runtimeProvider: 'native', runtimeToolMode: 'compatible',
    runtimeInstallPaths: {}, enabledRuntimeProviders: ['native'], modelBrokerSocket: '', ...overrides,
  })
  const app = await startRemoteCodingServer(config)
  t.after(() => app.close())

  async function authorize(name: string, scope = 'mcp:read mcp:write') {
    const redirect_uri = `https://client.example.test/${name}`
    const secretFile = path.join(registry, `../${path.basename(registry)}-${name}.json`)
    const client_id = await createManualClient(registry, name, redirect_uri, secretFile)
    const { client_secret } = JSON.parse(await fs.readFile(secretFile, 'utf8')) as { client_secret: string }
    const code_verifier = randomBytes(32).toString('base64url')
    const code_challenge = createHash('sha256').update(code_verifier).digest('base64url')
    const authorizeResponse = await fetch(`${app.baseUrl}/oauth/authorize?${new URLSearchParams({
      client_id, redirect_uri, scope, code_challenge, response_type: 'code', code_challenge_method: 'S256',
    })}`, { redirect: 'manual' })
    assert.equal(authorizeResponse.status, 302)
    const code = new URL(authorizeResponse.headers.get('location')!).searchParams.get('code')!
    assert.ok(code)
    const token = await fetch(`${app.baseUrl}/oauth/token`, { method: 'POST', body: new URLSearchParams({
      grant_type: 'authorization_code', client_id, client_secret, code, redirect_uri, code_verifier,
    }) })
    assert.equal(token.status, 200)
    return { principal: client_id, token: (await token.json() as { access_token: string }).access_token }
  }

  function post(method: string, params: object, token?: string, endpoint = '/mcp') {
    return fetch(app.baseUrl + endpoint, { method: 'POST', headers: {
      'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
  }
  async function rpc<T>(method: string, params: object, token?: string, endpoint?: string) {
    const response = await post(method, params, token, endpoint)
    assert.equal(response.status, 200)
    return (await response.json() as { result: T }).result
  }
  function call(token?: string, input: object = args, endpoint?: string) {
    return rpc<ToolResult>('tools/call', { name: 'call_model', arguments: input }, token, endpoint)
  }
  async function catalog(token?: string, endpoint?: string) {
    return (await rpc<{ tools: Tool[] }>('tools/list', {}, token, endpoint)).tools
  }
  async function health() {
    return (await (await fetch(`${app.baseUrl}/healthz`)).json()) as Record<string, unknown>
  }
  return { app, config, authorize, post, call, catalog, health }
}

async function fixtureDshBridge(root: string) {
  const bridge = path.join(root, 'bridge.mjs')
  await fs.writeFile(bridge, `import { createInterface } from 'node:readline'
for await (const line of createInterface({ input: process.stdin })) {
  const req = JSON.parse(line)
  if (req.id === undefined) continue
  const result = req.method === 'initialize'
    ? { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
    : { tools: ['fixture_echo', 'call_model'].map(name => ({ name, inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } })) }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\\n')
}
`)
  return { enabledRuntimeProviders: ['native', 'dsh'], runtimeInstallPaths: { dsh: bridge } } satisfies Partial<ServerConfig>
}

test('call_model is shared across harnesses, but only an authenticated writer owning the workspace can send a prompt', { timeout: 15_000 }, async (t) => {
  const seen: unknown[] = []
  const { root, socketPath } = await socketServer(t, async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization, cookie: req.headers.cookie,
      contentType: req.headers['content-type'], body: JSON.parse(body) })
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ text: '你好 from the broker' }))
  })
  const { app, config, authorize, post, call, catalog, health } = await appFixture(t, root, {
    modelBrokerSocket: socketPath, ...await fixtureDshBridge(root),
  })
  const alice = await authorize('alice')
  const bob = await authorize('bob')
  const reader = await authorize('reader', 'mcp:read')
  const record = {
    id: workspace_id, repository: repo, principal: alice.principal, branch: `task/${workspace_id}`,
    baseCommit: 'fixture-only', baseRef: 'main', task: 'implicit task must not be sent', runtimeProvider: 'native' as const,
    checkoutDir: path.join(config.workspaceDir, workspace_id, 'checkout'), createdAt: 1, updatedAt: 1,
  }
  await app.store.saveWorkspace(record)
  const ownerless = `ws_${'2'.repeat(24)}`
  await app.store.saveWorkspace({ ...record, id: ownerless, principal: undefined, checkoutDir: path.join(config.workspaceDir, ownerless, 'checkout') })

  const models = ['deepseek-v4.1-flash', 'gpt-6.2-sol']
  const native = (await catalog(alice.token, '/mcp/native')).find(tool => tool.name === 'call_model')
  assert.ok(native)
  const dsh = await catalog(alice.token, '/mcp/dsh')
  assert.ok(dsh.some(tool => tool.name === 'fixture_echo'))
  assert.deepEqual(dsh.filter(tool => tool.name === 'call_model'), [native])
  assert.deepEqual(Object.keys(native.inputSchema.properties).sort(), ['max_output_tokens', 'model', 'prompt', 'workspace_id'])
  assert.deepEqual(native.inputSchema.required, ['workspace_id', 'model', 'prompt'])
  assert.deepEqual(native.inputSchema.properties.model, { type: 'string', enum: models, description: 'Public model alias.' })
  assert.equal(native.inputSchema.additionalProperties, false)
  assert.deepEqual((await health()).model_broker_models, models)

  assert.equal((await post('tools/call', { name: 'call_model', arguments: args })).status, 401)
  assert.ok(!(await catalog(reader.token, '/mcp/dsh')).some(tool => tool.name === 'call_model'))
  assert.equal((await call(reader.token)).isError, true)
  const hidden = await call(bob.token)
  assert.deepEqual(hidden, { isError: true, content: [{ type: 'text', text: 'Error: Workspace not found or not accessible.' }] })
  for (const id of [ownerless, 'missing-workspace']) assert.deepEqual(await call(alice.token, { ...args, workspace_id: id }), hidden)
  for (const invalid of [
    { model: 'gpt-6.2-sol/other' }, { max_output_tokens: 0 }, { max_output_tokens: 4097 }, { max_output_tokens: 1.5 },
    { prompt: '😀'.repeat(8_193) }, { prompt: '' }, { url: 'https://unused.example.test' }, { headers: {} }, { tools: [] },
  ]) assert.equal((await call(alice.token, { ...args, ...invalid })).isError, true, Object.keys(invalid)[0])
  assert.deepEqual(seen, [])

  const expected = { content: [{ type: 'text', text: '你好 from the broker' }] }
  assert.deepEqual(await call(alice.token, args, '/mcp/dsh'), expected, 'the workspace is bound to native, but call_model is common')
  assert.deepEqual(await call(alice.token, { ...args, model: models[0], max_output_tokens: 4096 }), expected)
  const request = { method: 'POST', url: '/generate', authorization: undefined, cookie: undefined, contentType: 'application/json', body: brokerInput }
  assert.deepEqual(seen, [request, { ...request, body: { ...brokerInput, model: models[0], max_output_tokens: 4096 } }])
})

test('missing broker, preview and anonymous mode never expose call_model', { timeout: 15_000 }, async (t) => {
  let calls = 0
  const { root, socketPath } = await socketServer(t, (_req, res) => { calls++; res.writeHead(500).end() })
  const normal = await appFixture(t, root, await fixtureDshBridge(root))
  const preview = await appFixture(t, root, { deploymentProfile: 'preview', githubToken: '', modelBrokerSocket: socketPath })
  const anonymous = await appFixture(t, root, { deploymentProfile: 'development', publicBaseUrl: 'http://127.0.0.1', authMode: 'none', modelBrokerSocket: socketPath })
  const bearer = await appFixture(t, root, { deploymentProfile: 'development', publicBaseUrl: 'http://127.0.0.1', authMode: 'bearer', bearerToken: 'legacy-bearer-fixture', modelBrokerSocket: socketPath })
  for (const [app, token] of [
    [normal, (await normal.authorize('alice')).token], [preview, (await preview.authorize('alice')).token],
    [anonymous, undefined], [bearer, 'legacy-bearer-fixture'],
  ] as const) {
    assert.equal((await app.health()).model_broker_models, undefined)
    assert.ok(!(await app.catalog(token)).some(tool => tool.name === 'call_model'))
    assert.equal((await app.call(token)).isError, true)
  }
  const dshTools = await normal.catalog((await normal.authorize('dsh')).token, '/mcp/dsh')
  assert.ok(dshTools.some(tool => tool.name === 'fixture_echo'))
  assert.ok(!dshTools.some(tool => tool.name === 'call_model'), 'reserve the name even when broker is disabled')
  assert.equal(calls, 0)
})

test('MODEL_BROKER_SOCKET is opt-in and startup rejects non-filesystem or oversized socket paths', () => {
  const old = process.env.MODEL_BROKER_SOCKET
  const config = () => loadConfig({ deploymentProfile: 'development', publicBaseUrl: 'http://127.0.0.1', host: '127.0.0.1' })
  try {
    delete process.env.MODEL_BROKER_SOCKET
    assert.equal(config().modelBrokerSocket, '')
    for (const invalid of ['relative.sock', 'http://127.0.0.1', '/tmp/test\0sock', `/${'é'.repeat(54)}`]) {
      assert.throws(() => assertSafeStartup({ ...config(), modelBrokerSocket: invalid }), { message: 'MODEL_BROKER_SOCKET must be an absolute Unix socket path of at most 107 bytes.' })
    }
    process.env.MODEL_BROKER_SOCKET = '/tmp/fixture.sock'
    assert.equal(config().modelBrokerSocket, '/tmp/fixture.sock')
    assert.doesNotThrow(() => assertSafeStartup(config()))
  } finally {
    if (old === undefined) delete process.env.MODEL_BROKER_SOCKET
    else process.env.MODEL_BROKER_SOCKET = old
  }
})

test('model broker bounds and sanitizes status, malformed responses, connection failure and wall timeout', { timeout: 5_000 }, async (t) => {
  let response = (_req: http.IncomingMessage, res: http.ServerResponse) => { res.writeHead(429).end('sensitive upstream detail') }
  const { root, socketPath } = await socketServer(t, (req, res) => { req.resume(); response(req, res) })
  const client = new ModelBrokerClient(socketPath, 200)
  const issue = () => client.generate(brokerInput)
  const failure = { message: 'Model broker request failed.' }
  await assert.rejects(issue(), failure)
  response = (_req, res) => { res.end('{"text":') }
  await assert.rejects(issue(), failure)
  response = (_req, res) => { res.end('{"text":123}') }
  await assert.rejects(issue(), failure)
  response = (_req, res) => { res.writeHead(200, { 'Content-Length': MODEL_BROKER_MAX_RESPONSE_BYTES + 1 }); res.end() }
  await assert.rejects(issue(), failure)
  response = (_req, res) => { res.write('{"text":"'); res.end('x'.repeat(MODEL_BROKER_MAX_RESPONSE_BYTES) + '"}') }
  await assert.rejects(issue(), failure)
  await assert.rejects(new ModelBrokerClient(path.join(root, 'missing.sock')).generate(brokerInput), failure)
  response = (_req, res) => {
    res.write('{"text":"')
    const timer = setInterval(() => res.write('x'), 10)
    res.once('close', () => clearInterval(timer))
  }
  await assert.rejects(issue(), { message: 'Model broker request timed out.' })
  response = (_req, res) => { res.end('{"text":"OK"}') }
  assert.equal(await issue(), 'OK', 'failures release the request slot')
})

test('model broker caps in-flight work and releases slots on cancellation or drain', { timeout: 5_000 }, async (t) => {
  let calls = 0
  let started!: () => void
  const allStarted = new Promise<void>((resolve) => { started = resolve })
  const { socketPath } = await socketServer(t, (req, res) => {
    req.resume()
    calls++
    if (calls === 4) started()
    if (calls === 5) res.end('{"text":"after cancel"}')
  })
  const client = new ModelBrokerClient(socketPath, 2000)
  const cancel = new AbortController()
  const cancelled = assert.rejects(client.generate(brokerInput, cancel.signal), { message: 'Model broker request cancelled.' })
  const draining = Array.from({ length: 3 }, () => assert.rejects(client.generate(brokerInput), { message: 'Model broker is unavailable.' }))
  await allStarted
  await assert.rejects(client.generate(brokerInput), { message: 'Model broker is busy; try again later.' })
  assert.equal(calls, 4)
  cancel.abort(new Error('sensitive caller reason'))
  await cancelled
  assert.equal(await client.generate(brokerInput), 'after cancel')
  client.close()
  await Promise.all(draining)
  await assert.rejects(client.generate(brokerInput), { message: 'Model broker is unavailable.' })
  assert.equal(calls, 5)
})
