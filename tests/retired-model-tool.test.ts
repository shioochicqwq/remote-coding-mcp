import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { createManualClient } from '../src/auth/client-registry.js'
import { loadConfig, type ServerConfig } from '../src/config.js'
import { startRemoteCodingServer } from '../src/server.js'

const repo = 'fixture/model-broker'
const workspace_id = `ws_${'1'.repeat(24)}`
const args = { workspace_id, model: 'fixture-model' as const, prompt: '  Explicit request only.\n你好  ' }

type ToolResult = { isError?: boolean; content: { type: string; text: string }[] }
type Tool = { name: string; inputSchema: { properties: Record<string, object>; required: string[]; additionalProperties: boolean } }

async function appFixture(t: TestContext, root: string, overrides: Partial<ServerConfig> = {}) {
  const registry = await fs.mkdtemp(path.join(root, 'clients-'))
  const dataDir = await fs.mkdtemp(path.join(root, 'rcm-'))
  const config = loadConfig({
    host: '127.0.0.1', port: 0, publicBaseUrl: 'https://mcp-fixture.example.test', deploymentProfile: 'isolated',
    authMode: 'oauth21', oauthClientRegistry: registry, oauthAdminPassword: '', githubToken: 'fixture-not-sent',
    githubApiBaseUrl: 'https://api.github.com', allowProtectedBranchPush: false, execBackend: 'local', allowUnsandboxedExec: true,
    dataDir, workspaceDir: path.join(dataDir, 'workspaces'), allowedRepos: [repo], runtimeProvider: 'native', runtimeToolMode: 'compatible',
    runtimeInstallPaths: {}, enabledRuntimeProviders: ['native'], ...overrides,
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

test('retired call_model is absent in all modes and reserved against external tools', { timeout: 15_000 }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-no-model-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const normal = await appFixture(t, root, await fixtureDshBridge(root))
  const preview = await appFixture(t, root, { deploymentProfile: 'preview', githubToken: '' })
  const anonymous = await appFixture(t, root, { deploymentProfile: 'development', publicBaseUrl: 'http://127.0.0.1', authMode: 'none' })
  const bearer = await appFixture(t, root, { deploymentProfile: 'development', publicBaseUrl: 'http://127.0.0.1', authMode: 'bearer', bearerToken: 'legacy-bearer-fixture' })
  for (const [app, token] of [
    [normal, (await normal.authorize('alice')).token], [preview, (await preview.authorize('alice')).token],
    [anonymous, undefined], [bearer, 'legacy-bearer-fixture'],
  ] as const) {
    assert.equal((await app.health()).model_broker_models, undefined)
    assert.ok(!(await app.catalog(token)).some(tool => tool.name === 'call_model'))
    assert.equal((await app.call(token)).isError, true)
  }
  const token = (await normal.authorize('dsh')).token
  const dshTools = await normal.catalog(token, '/mcp/dsh')
  assert.ok(dshTools.some(tool => tool.name === 'fixture_echo'))
  assert.ok(!dshTools.some(tool => tool.name === 'call_model'), 'reserve the retired name')
  assert.equal((await normal.call(token, args, '/mcp/dsh')).isError, true)
})

