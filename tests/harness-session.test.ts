import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import test, { type TestContext } from 'node:test'
import { createManualClient } from '../src/auth/client-registry.js'
import { loadConfig } from '../src/config.js'
import { startRemoteCodingServer, type RunningServer } from '../src/server.js'

const repo = 'demo/session-fixture'
const idleMs = 12 * 60 * 60 * 1000
const init = {
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test-client', version: '1.0.0' } },
}
const rpc = (method: string, params: object = {}) => ({ jsonrpc: '2.0', id: 2, method, params })
const open = (runtime_provider: 'native' | 'dsh') => rpc('tools/call', {
  name: 'open_workspace', arguments: { repository: repo, task: 'session mount fixture', runtime_provider },
})
const sid = (id: string) => ({ 'Mcp-Session-Id': id })
const legacySid = (id: string) => ({ 'X-RCM-Session-Id': id })

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-harness-session-'))
  let server: RunningServer | undefined
  t.after(async () => {
    try { await server?.close() } finally { await fs.rm(root, { recursive: true, force: true }) }
  })
  const registry = path.join(root, 'clients')
  await fs.mkdir(registry, { mode: 0o700 })
  const seed = path.join(root, 'seed')
  const git = (...args: string[]) => execFileSync('git', args, {
    stdio: 'ignore', env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1' },
  })
  git('init', '--initial-branch=main', seed)
  await fs.writeFile(path.join(seed, 'README.md'), 'local fixture\n')
  git('-C', seed, 'add', 'README.md')
  git('-C', seed, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'seed')
  const bridge = path.join(root, 'bridge.mjs')
  await fs.writeFile(bridge, `import { createInterface } from 'node:readline'
for await (const line of createInterface({ input: process.stdin })) {
  const req = JSON.parse(line)
  if (req.id === undefined) continue
  const result = req.method === 'initialize'
    ? { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'session-test', version: '1' } }
    : { tools: [{ name: 'fixture_echo', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }] }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\\n')
}
`)
  const app = await startRemoteCodingServer(loadConfig({
    host: '127.0.0.1', port: 0, publicBaseUrl: 'http://127.0.0.1', dataDir: path.join(root, 'data'),
    workspaceDir: path.join(root, 'workspaces'), deploymentProfile: 'development', execBackend: 'local',
    authMode: 'oauth21', oauthClientRegistry: registry, allowedRepos: [repo], githubToken: '',
    runtimeProvider: 'native', runtimeToolMode: 'compatible', enabledRuntimeProviders: ['native', 'dsh'],
    runtimeInstallPaths: { dsh: bridge },
  }), { testLocalRemotes: new Map([[repo, seed]]) })
  server = app

  async function authorize(name: string): Promise<string> {
    const callback = `https://client.example.test/${name}`
    const secretFile = path.join(root, `${name}.json`)
    const client_id = await createManualClient(registry, name, callback, secretFile)
    const { client_secret } = JSON.parse(await fs.readFile(secretFile, 'utf8')) as { client_secret: string }
    const code_verifier = randomBytes(32).toString('base64url')
    const code_challenge = createHash('sha256').update(code_verifier).digest('base64url')
    const request = new URLSearchParams({ client_id, redirect_uri: callback, response_type: 'code',
      scope: 'mcp:read mcp:write', code_challenge_method: 'S256', code_challenge })
    const authorizeResponse = await fetch(`${app.baseUrl}/oauth/authorize?${request}`, { redirect: 'manual' })
    assert.equal(authorizeResponse.status, 302)
    const code = new URL(authorizeResponse.headers.get('location')!).searchParams.get('code')
    assert.ok(code)
    const token = await fetch(`${app.baseUrl}/oauth/token`, { method: 'POST', body: new URLSearchParams({
      grant_type: 'authorization_code', client_id, client_secret, code, redirect_uri: callback, code_verifier,
    }) })
    assert.equal(token.status, 200)
    return (await token.json() as { access_token: string }).access_token
  }

  function post(token: string, body: object, headers: Record<string, string> = {}, endpoint = '/mcp') {
    return fetch(app.baseUrl + endpoint, { method: 'POST', headers: {
      Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers,
    }, body: JSON.stringify(body) })
  }
  return { app, authorize, post }
}

async function sessionId(response: Response): Promise<string> {
  assert.equal(response.status, 200)
  const id = response.headers.get('mcp-session-id')
  assert.ok(id && /^rcm_sess_[0-9a-f]+$/.test(id))
  assert.equal((await response.json() as { result: { protocolVersion: string } }).result.protocolVersion, init.params.protocolVersion)
  return id
}

async function noSession(response: Response): Promise<void> {
  assert.equal(response.status, 404)
  assert.equal(response.headers.get('mcp-session-id'), null)
  assert.equal(response.headers.get('x-rcm-active-harness'), null)
  assert.deepEqual(await response.json(), { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Session not found' } })
}

async function catalog(response: Response, provider: 'native' | 'dsh'): Promise<void> {
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('mcp-session-id'), null)
  assert.equal(response.headers.get('x-rcm-active-harness'), provider)
  const { result } = await response.json() as { result: { tools: { name: string }[] } }
  const names = result.tools.map(tool => tool.name)
  assert.ok(names.includes(provider === 'native' ? 'batch_edit' : 'fixture_echo'))
  assert.ok(!names.includes(provider === 'native' ? 'fixture_echo' : 'batch_edit'))
}

async function mount(response: Response, provider: 'native' | 'dsh', mounted: boolean): Promise<void> {
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('mcp-session-id'), null)
  const { result } = await response.json() as { result: { isError?: boolean; content: { text: string }[] } }
  assert.ok(!result.isError, result.content[0].text)
  const info = JSON.parse(result.content[0].text)
  assert.equal(info.runtime_provider, provider)
  assert.equal(info.mounted_to_session, mounted)
  if (mounted) assert.equal(response.headers.get('x-rcm-active-harness'), provider)
}

test('dynamic MCP session IDs are server-issued and isolate harness reads and mounts between OAuth principals', { timeout: 15_000 }, async (t) => {
  const { app, authorize, post } = await fixture(t)
  const alice = await authorize('alice')
  const bob = await authorize('bob')
  const list = rpc('tools/list')

  const invalid = await post(alice, { ...init, params: {} })
  assert.equal(invalid.headers.get('mcp-session-id'), null)
  assert.ok((await invalid.json() as { error?: unknown }).error)
  const refusedMedia = await post(alice, init, { Accept: 'application/json' })
  assert.equal(refusedMedia.status, 406)
  assert.equal(refusedMedia.headers.get('mcp-session-id'), null)
  await refusedMedia.body?.cancel()
  await noSession(await post(alice, init, sid('client-chosen-id')))
  await noSession(await post(alice, list, legacySid('invalid id')))
  await catalog(await post(alice, list), 'native')
  const staticInit = await post(alice, init, {}, '/mcp/native')
  assert.equal(staticInit.status, 200)
  assert.equal(staticInit.headers.get('mcp-session-id'), null)
  await staticInit.body?.cancel()

  const a = await sessionId(await post(alice, init))
  const b = await sessionId(await post(bob, init, {}, '/mcp/v1'))
  assert.notEqual(a, b)
  await noSession(await post(bob, open('native'), sid(a))) // ownership exists before the first mount
  const initialized = await post(alice, { jsonrpc: '2.0', method: 'notifications/initialized' }, {
    ...sid(a), 'Mcp-Protocol-Version': init.params.protocolVersion,
  })
  assert.equal(initialized.status, 202)
  assert.equal(initialized.headers.get('mcp-session-id'), null)
  const get = (token: string) => fetch(app.baseUrl + '/mcp', { headers: { Authorization: `Bearer ${token}`, ...sid(a) } })
  const noSse = await get(alice)
  assert.equal(noSse.status, 405)
  await noSse.body?.cancel()
  await noSession(await get(bob))

  await mount(await post(alice, open('dsh'), sid(a)), 'dsh', true)
  await noSession(await post(bob, list, sid(a)))
  await noSession(await post(bob, open('native'), legacySid(a), '/mcp/v1'))
  await noSession(await post(bob, init, sid(a)))
  await noSession(await post(alice, list, { ...sid(a), ...legacySid(b) }))
  const repeatedInit = await post(alice, init, sid(a))
  assert.equal(repeatedInit.status, 400)
  assert.equal(repeatedInit.headers.get('mcp-session-id'), null)
  await repeatedInit.body?.cancel()
  assert.equal((await app.store.listWorkspaces()).length, 1, 'foreign requests did not start workspace creation')
  await catalog(await post(alice, list, legacySid(a), '/mcp/v1'), 'dsh')
  await catalog(await post(bob, list, sid(b)), 'native')
  await mount(await post(bob, open('native'), sid(b)), 'native', true)
  await noSession(await post(alice, list, sid(b)))
  await mount(await post(alice, open('native'), sid(a), '/mcp/native'), 'native', false)
  await catalog(await post(alice, list, sid(a), '/mcp/native'), 'native')
  await catalog(await post(alice, list, sid(a)), 'dsh')
  await catalog(await post(alice, list), 'native')
})

test('owned MCP activity renews the idle timeout, but expiration cannot be reversed by a slow mount', { timeout: 15_000 }, async (t) => {
  const { app, authorize, post } = await fixture(t)
  const alice = await authorize('alice')
  const bob = await authorize('bob')
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const a = sid(await sessionId(await post(alice, init)))
  const list = rpc('tools/list')
  now += idleMs - 1
  await catalog(await post(alice, list, a), 'native')
  now += idleMs - 1
  await noSession(await post(bob, list, a))
  now += 1
  await noSession(await post(alice, list, a))
  await noSession(await post(alice, init, a))

  const fresh = sid(await sessionId(await post(alice, init)))
  assert.notDeepEqual(fresh, a)
  const openWorkspace = app.workspaces.openWorkspace.bind(app.workspaces)
  t.mock.method(app.workspaces, 'openWorkspace', async (input: Parameters<typeof openWorkspace>[0]) => {
    const ws = await openWorkspace(input)
    now += idleMs
    return ws
  })
  await mount(await post(alice, open('dsh'), fresh), 'dsh', false)
  await noSession(await post(alice, list, fresh))
})
