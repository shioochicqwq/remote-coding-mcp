import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { createManualClient } from '../src/auth/client-registry.js'
import { loadConfig } from '../src/config.js'
import { JobManager } from '../src/runtime/job-manager.js'
import { startRemoteCodingServer, type RunningServer } from '../src/server.js'
import { StateStore } from '../src/workspace/store.js'

const repository = 'demo/deps-fixture'

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-deps-local-'))
  let server: RunningServer | undefined
  t.after(async () => {
    try { await server?.close() } finally { await fs.rm(root, { recursive: true, force: true }) }
  })
  const registry = path.join(root, 'clients')
  await fs.mkdir(registry, { mode: 0o700 })
  const seed = path.join(root, 'seed')
  const bare = path.join(root, 'remote.git')
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: root, timeout: 5_000, stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1' },
  })
  git('init', '--initial-branch=main', seed)
  await fs.writeFile(path.join(seed, 'README.md'), 'fixture\n')
  git('-C', seed, 'add', 'README.md')
  git('-C', seed, '-c', 'user.name=Deps Test', '-c', 'user.email=deps@example.test', 'commit', '-m', 'seed')
  git('clone', '--bare', seed, bare)

  const app = await startRemoteCodingServer(loadConfig({
    host: '127.0.0.1', port: 0, publicBaseUrl: 'http://127.0.0.1',
    dataDir: path.join(root, 'control'), workspaceDir: path.join(root, 'workspaces'),
    deploymentProfile: 'isolated', execBackend: 'local', allowUnsandboxedExec: true,
    authMode: 'oauth21', oauthClientRegistry: registry, oauthAdminPassword: '',
    allowedRepos: [repository], githubToken: 'fixture-unused', githubApiBaseUrl: 'https://api.github.com',
    allowProtectedBranchPush: false, modelBrokerSocket: '',
    runtimeProvider: 'native', runtimeToolMode: 'compatible', enabledRuntimeProviders: ['native'],
    maxConcurrentJobs: 2, maxJobTimeoutMs: 20_000,
    dependencyAllowHosts: ['registry.npmjs.org'],
  }), { testLocalRemotes: new Map([[repository, bare]]) })
  server = app

  // Manual OAuth client, authorization code + PKCE, then an MCP bearer token.
  const callback = 'https://client.example.test/deps'
  const secretFile = path.join(root, 'client.json')
  const clientId = await createManualClient(registry, 'deps-client', callback, secretFile)
  const { client_secret: clientSecret } = JSON.parse(await fs.readFile(secretFile, 'utf8')) as { client_secret: string }
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const authorize = await fetch(`${app.baseUrl}/oauth/authorize?` + new URLSearchParams({
    client_id: clientId, redirect_uri: callback, response_type: 'code', scope: 'mcp:read mcp:write',
    code_challenge: challenge, code_challenge_method: 'S256',
  }), { redirect: 'manual' })
  assert.equal(authorize.status, 302)
  const code = new URL(authorize.headers.get('location')!).searchParams.get('code')!
  const tokenResponse = await fetch(`${app.baseUrl}/oauth/token`, {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId, client_secret: clientSecret, code, redirect_uri: callback, code_verifier: verifier }),
  })
  assert.equal(tokenResponse.status, 200)
  const { access_token: token } = await tokenResponse.json() as { access_token: string }

  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }
  const call = async (name: string, args: object, timeoutMs = 30_000) => {
    const response = await fetch(`${app.baseUrl}/mcp`, {
      method: 'POST', headers, signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })
    assert.equal(response.status, 200)
    const rpc = await response.json() as { result?: { isError?: boolean; content: { text: string }[] } }
    assert.ok(rpc.result, 'tool result')
    return rpc.result
  }
  const opened = await call('open_workspace', { repository, task: 'deps fixture' })
  assert.ok(!opened.isError, opened.content[0].text)
  const workspaceId = (JSON.parse(opened.content[0].text) as { workspace_id: string }).workspace_id
  return { app, call, workspaceId, root }
}

test('full-access dependencies mode routes package managers through the allowlisted proxy', { timeout: 180_000 }, async (t) => {
  const { call, workspaceId } = await fixture(t)

  const probe = await call('exec', {
    workspace_id: workspaceId,
    command: `node -e "const p=process.env;console.log('ENV',JSON.stringify({h:p.HTTPS_PROXY,n:p.npm_config_proxy,no:p.NO_PROXY}))"`,
    network: 'dependencies',
    sync_wait_ms: 10_000,
  })
  assert.ok(!probe.isError, probe.content[0].text)
  const env = JSON.parse(/ENV (\{.*\})/.exec(probe.content[0].text)?.[1] ?? '{}') as { h?: string; n?: string; no?: string }
  assert.match(env.h ?? '', /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.equal(env.n, env.h)
  assert.equal(env.no, '127.0.0.1,localhost')

  // A command that bypasses the injected proxy settings reaches the host network in full access,
  // but anything routed through the proxy is still limited to the allowlist.
  const denied = await call('exec', {
    workspace_id: workspaceId,
    command: `node -e "const net=require('node:net');const u=new URL(process.env.HTTPS_PROXY);const s=net.connect(Number(u.port),u.hostname);s.on('connect',()=>{s.write('CONNECT example.com:443 HTTP/1.1\\r\\nHost: example.com:443\\r\\n\\r\\n')});s.on('data',d=>{console.log('PROXY',d.toString().split('\\r\\n')[0]);s.end()});s.on('error',e=>console.log('PROXYERR',e.message))"`,
    network: 'dependencies',
    sync_wait_ms: 15_000,
  })
  assert.ok(!denied.isError, denied.content[0].text)
  assert.match(denied.content[0].text, /PROXY HTTP\/1\.1 403|PROXYERR/)

  const install = await call('exec', {
    workspace_id: workspaceId,
    command: `npm install --no-fund --no-audit --loglevel=error is-number@7.0.0 && node -e "console.log('RESULT',require('is-number')(3))"`,
    network: 'dependencies',
    timeout_ms: 120_000,
    sync_wait_ms: 30_000,
  })
  assert.ok(!install.isError, install.content[0].text)
  assert.match(install.content[0].text, /RESULT true/)
})

test('two concurrent full-access dependency jobs use distinct loopback bridges', { timeout: 120_000 }, async (t) => {
  const { call, workspaceId } = await fixture(t)
  // The lease keeps one job per checkout, so concurrency is exercised across two workspaces.
  const otherOpened = await call('open_workspace', { repository, task: 'deps fixture 2' })
  assert.ok(!otherOpened.isError, otherOpened.content[0].text)
  const otherId = (JSON.parse(otherOpened.content[0].text) as { workspace_id: string }).workspace_id
  const command = `node -e "const u=new URL(process.env.HTTPS_PROXY);console.log('PORT',u.port)"`
  const [first, second] = await Promise.all([
    call('exec', { workspace_id: workspaceId, command, network: 'dependencies', sync_wait_ms: 20_000 }, 60_000),
    call('exec', { workspace_id: otherId, command, network: 'dependencies', sync_wait_ms: 20_000 }, 60_000),
  ])
  const portOf = (result: { isError?: boolean; content: { text: string }[] }) => {
    assert.ok(!result.isError, result.content[0].text)
    return /PORT (\d+)/.exec(result.content[0].text)?.[1]
  }
  const ports = [portOf(first), portOf(second)]
  assert.ok(ports.every((port) => port && port !== '8899'), `expected ephemeral ports, got ${ports.join(',')}`)
  assert.notEqual(ports[0], ports[1])
})

test('dependencies mode fails closed without an allowlist, and stays off by default', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-deps-empty-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const config = () => loadConfig({
    host: '127.0.0.1', port: 0, publicBaseUrl: 'http://127.0.0.1',
    dataDir: path.join(root, 'control'), workspaceDir: path.join(root, 'workspaces'),
    deploymentProfile: 'isolated', execBackend: 'local', allowUnsandboxedExec: true,
    authMode: 'bearer', bearerToken: 'e'.repeat(32), oauthClientRegistry: '', oauthAdminPassword: '',
    allowedRepos: ['demo/never'], githubToken: 'fixture-unused', githubApiBaseUrl: 'https://api.github.com',
    allowProtectedBranchPush: false, modelBrokerSocket: '',
    runtimeProvider: 'native', runtimeToolMode: 'compatible', enabledRuntimeProviders: ['native'],
    dependencyAllowHosts: [],
  })
  const empty = config()
  const store = new StateStore(empty.dataDir)
  const workspaces = {
    requireWorkspace: async () => ({ id: 'ws_000000000000000000000000', checkoutDir: path.join(empty.workspaceDir, 'x', 'checkout'), repository }),
    reserveWorkspace: () => () => {},
    resolveWorkingDir: undefined,
  }
  const jobs = new JobManager(empty, store, workspaces as never)
  await assert.rejects(() => jobs.execCommand({
    workspaceId: 'ws_000000000000000000000000', command: 'true', network: 'dependencies', principal: 'rcm_' + '0'.repeat(24),
  }), /DEPENDENCY_ALLOW_HOSTS is empty/)

  const sandboxed = loadConfig({ ...empty, dependencyAllowHosts: ['registry.npmjs.org'], execBackend: 'podman' })
  const podmanJobs = new JobManager(sandboxed, store, workspaces as never)
  await assert.rejects(() => podmanJobs.execCommand({
    workspaceId: 'ws_000000000000000000000000', command: 'true', network: 'dependencies', principal: 'rcm_' + '0'.repeat(24),
  }), /bubblewrap sandbox or the local \(full access\) backend/)
})
