import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { verifyPublicEndpoint } from '../src/cli/https-setup.js'
import { connectGemini, fetchLocalConnectionStatus, runConnect } from '../src/cli/connect.js'
import { listRegisteredClients } from '../src/cli/client.js'
import { resolveLayout } from '../src/cli/layout.js'
import { createOutput } from '../src/cli/util.js'

test('connection preflight probes selected route and detects disabled live provider and proxy redirects', async (t) => {
  let origin = ''
  let enabled = ['native', 'codex']
  let redirect = false
  let seen = ''
  const server = http.createServer((req, res) => {
    const route = req.url
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
    }
    if (route === '/healthz') return reply(200, { ok: true, service: 'remote-coding-mcp', enabled_runtime_providers: enabled })
    if (route === '/.well-known/oauth-protected-resource') return reply(200, { resource: origin + '/mcp', authorization_servers: [origin] })
    if (route === '/.well-known/oauth-authorization-server') return reply(200, { issuer: origin, authorization_endpoint: origin + '/oauth/authorize', token_endpoint: origin + '/oauth/token' })
    if (req.method === 'POST') {
      seen = route ?? ''
      if (redirect && route === '/mcp/codex') return res.writeHead(307, { Location: origin + '/mcp' }).end()
      if (route === '/mcp/codex' || route === '/mcp') return res.writeHead(401, { 'WWW-Authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"` }).end()
    }
    reply(404, {})
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())))
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  origin = `http://127.0.0.1:${addr.port}`
  assert.equal((await verifyPublicEndpoint(origin, { runtime: 'codex' })).ok, true)
  assert.equal(seen, '/mcp/codex')
  enabled = ['native']
  const disabled = await verifyPublicEndpoint(origin, { runtime: 'codex' })
  assert.equal(disabled.ok, false)
  assert.equal(disabled.checks.find(c => c.id === 'runtime-available')?.ok, false)
  enabled = ['native', 'codex']
  redirect = true
  const redirected = await verifyPublicEndpoint(origin, { runtime: 'codex' })
  assert.equal(redirected.ok, false)
  assert.equal(redirected.checks.find(c => c.id === 'mcp-unauthorized')?.httpStatus, 307)
  assert.equal(seen, '/mcp/codex')
  assert.equal((await verifyPublicEndpoint('http://not-loopback.example', { runtime: 'codex' })).ok, false)
  // Read-only check with no client registry: even a passing check cannot create credentials.
  redirect = false
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-check-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const layout = resolveLayout({ prefix: path.join(root, 'app'), etc: path.join(root, 'etc'), varRoot: path.join(root, 'var') })
  await fs.mkdir(layout.etc, { recursive: true })
  await fs.writeFile(layout.envFile, `PUBLIC_BASE_URL=${origin}\n`)
  assert.equal(await runConnect(['--check', '--runtime', 'codex', '--prefix', layout.prefix, '--etc', layout.etc, '--var', layout.varRoot, '--json']), 0)
  await assert.rejects(fs.stat(layout.clientsDir), { code: 'ENOENT' })
})

test('client presets create and reuse independent OAuth clients without changing Gemini default', { skip: process.platform === 'win32' }, async (t) => {
  // macOS TMPDIR lives below /var/folders; the CLI deliberately treats /var
  // as system-owned. Use the same user-home boundary as native onboarding.
  const base = process.platform === 'darwin' ? os.homedir() : os.tmpdir()
  const root = await fs.mkdtemp(path.join(base, 'rcm-connect-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const layout = resolveLayout({ prefix: path.join(root, 'app'), etc: path.join(root, 'etc'), varRoot: path.join(root, 'var') })
  await fs.mkdir(layout.clientsDir, { recursive: true, mode: 0o700 })
  await fs.mkdir(layout.clientSecretsDir, { recursive: true, mode: 0o700 })
  await fs.writeFile(layout.envFile, 'PUBLIC_BASE_URL=https://mcp.example.test\n')
  const options = { layout, output: createOutput(true), fetchHealthFn: async () => ({ health: null, status: null, error: 'offline', rawBody: '' }) }
  const gemini = await connectGemini(options)
  const chatgpt = await connectGemini({ ...options, clientPreset: 'chatgpt' })
  assert.notEqual(gemini.clientId, chatgpt.clientId)
  assert.equal(chatgpt.redirectUri, 'https://chatgpt.com/connector_platform_oauth_redirect')
  assert.equal((await connectGemini({ ...options, clientPreset: 'chatgpt' })).clientId, chatgpt.clientId)
  assert.equal((await connectGemini(options)).clientId, gemini.clientId)
  assert.equal((await listRegisteredClients(layout)).length, 2)
})

test('rotation confirmation rejects old handshake telemetry', async () => {
  const rec = { oauth_authorized_at: '2026-01-01T00:00:00.000Z', mcp_initialized_at: '2026-01-01T00:00:01.000Z', tools_listed_at: '2026-01-01T00:00:02.000Z' }
  const opts = { dataDir: '/unused', httpRequestFn: async () => ({ status: 200, headers: {}, body: JSON.stringify({ client: rec, handshake_complete: true }) }) }
  assert.equal((await fetchLocalConnectionStatus(3101, 'rcm_old', opts)).complete, true)
  assert.equal((await fetchLocalConnectionStatus(3101, 'rcm_old', { ...opts, notBefore: Date.parse('2026-01-02') })).complete, false)
})
