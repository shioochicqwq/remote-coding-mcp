import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { findQuickOrigin, isQuickPublicPath, startQuickGate, tunnelEnvironment } from '../src/cli/quick-tunnel.js'
import { ensurePrivateDirectory, issueQuickClient, issueStableClient, takeQuickLock } from '../src/cli/quick.js'
import { parseProviderOrigin, parseTunnelProvider, stableProvider, sshTunnelArgs } from '../src/cli/tunnel-provider.js'
import { listManualClients } from '../src/auth/client-registry.js'

test('Quick Tunnel parser accepts only provider-issued HTTPS hostnames; child environment contains no credentials', () => {
  assert.equal(findQuickOrigin('| https://one-two-3.trycloudflare.com |\n'), 'https://one-two-3.trycloudflare.com')
  for (const value of ['https://a.trycloudflare.com.evil.test', 'http://a.trycloudflare.com', 'https://evil.test/https://a.trycloudflare.com', 'https://a.trycloudflare.com/path', 'https://a.trycloudflare.com@evil.test']) {
    assert.equal(findQuickOrigin(value), null, value)
  }
  const env = tunnelEnvironment('/private/session', { PATH: '/bin', GITHUB_TOKEN: 'private', TUNNEL_TOKEN: 'private', OAUTH_ADMIN_PASSWORD: 'private', HOME: '/real/home' })
  assert.equal(env.HOME, '/private/session')
  assert.equal(env.PATH, '/bin')
  for (const key of ['GITHUB_TOKEN', 'TUNNEL_TOKEN', 'OAUTH_ADMIN_PASSWORD']) assert.equal(env[key], undefined)
})

test('loopback gate refuses traffic before startup and blocks internal routes even after binding', async (t) => {
  const gate = await startQuickGate()
  t.after(() => gate.close())
  const base = `http://127.0.0.1:${gate.port}`
  assert.equal((await fetch(base + '/healthz')).status, 503)
  assert.equal((await fetch(base + '/internal/connection-status')).status, 404)
  assert.equal(isQuickPublicPath('/oauth/token?x=1'), true)
  assert.equal(isQuickPublicPath('/mcp/../internal/connection-status'), false)
  assert.equal(isQuickPublicPath('/oauth/register'), false)
  const backend = http.createServer((req, res) => {
    assert.equal(req.headers.authorization, 'Bearer test-only')
    assert.equal(req.headers['x-forwarded-for'], '127.0.0.1')
    assert.equal(req.headers['x-real-ip'], undefined)
    res.writeHead(401, { 'WWW-Authenticate': 'Bearer test' }).end('fixture')
  })
  await new Promise<void>(resolve => backend.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>(resolve => backend.close(() => resolve())))
  const addr = backend.address()
  assert.ok(addr && typeof addr !== 'string')
  gate.setTarget(addr.port)
  assert.equal((await fetch(base + '/internal/connection-status')).status, 404)
  const resp = await fetch(base + '/mcp', { method: 'POST', body: '{}', headers: { Authorization: 'Bearer test-only', 'X-Real-IP': '192.0.2.1' } })
  assert.equal(resp.status, 401)
  assert.equal(resp.headers.get('x-rcm-quick-session'), gate.sessionId)
  assert.equal(resp.headers.get('www-authenticate'), 'Bearer test')
  assert.equal(await resp.text(), 'fixture')
  gate.setTarget(null)
  assert.equal((await fetch(base + '/healthz')).status, 503)
})

test('persistent quick profile locks concurrent starts and rotates credentials without losing workspace principal', { skip: process.platform === 'win32' }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-quick-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const registry = path.join(root, 'registry')
  await ensurePrivateDirectory(registry)
  const release = await takeQuickLock(root)
  await assert.rejects(takeQuickLock(root), /active or was interrupted/)
  const first = path.join(root, 'first.json')
  const second = path.join(root, 'second.json')
  const callback = 'https://gemini.google.com/oauth/callback'
  const id = await issueQuickClient(registry, first, callback)
  const prior = (await listManualClients(registry))[0]
  assert.equal(await issueQuickClient(registry, second, callback), id)
  const current = (await listManualClients(registry))[0]
  assert.notEqual(current.clientSecretHash, prior.clientSecretHash)
  assert.notEqual(current.credentialGeneration, prior.credentialGeneration)
  await release()
  await (await takeQuickLock(root))()
})

test('stable provider keeps the same client secret and rejects silent issuer changes', { skip: process.platform === 'win32' }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-stable-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const registry = path.join(root, 'registry')
  await ensurePrivateDirectory(registry)
  const origin = 'https://fixture.tunnl.gg'
  const callback = 'https://gemini.google.com/oauth/callback'
  const first = await issueStableClient(root, registry, origin, callback, false)
  const original = (await listManualClients(registry))[0]
  const second = await issueStableClient(root, registry, origin, callback, false)
  assert.equal(second.reused, true)
  assert.equal(second.clientId, first.clientId)
  assert.equal(second.secretFile, first.secretFile)
  assert.deepEqual((await listManualClients(registry))[0], original)
  await assert.rejects(issueStableClient(root, registry, 'https://new.tunnl.gg', callback, false), /origin or callback changed/)
  assert.deepEqual((await listManualClients(registry))[0], original)
  const rebound = await issueStableClient(root, registry, 'https://new.tunnl.gg', callback, true)
  assert.equal(rebound.clientId, first.clientId)
  assert.notEqual(rebound.secretFile, first.secretFile)
  assert.notEqual((await listManualClients(registry))[0].clientSecretHash, original.clientSecretHash)
  await assert.rejects(fs.stat(first.secretFile), { code: 'ENOENT' })
})

test('provider parsers only accept provider-owned HTTPS origins and SSH never disables verification', () => {
  assert.equal(parseProviderOrigin('{"url":"https://example.ngrok-free.dev"}', ['ngrok-free.dev']), 'https://example.ngrok-free.dev')
  assert.equal(parseProviderOrigin('https://example.tunnl.gg', ['tunnl.gg']), 'https://example.tunnl.gg')
  assert.equal(parseProviderOrigin('https://node.network.ts.net', ['ts.net']), 'https://node.network.ts.net')
  assert.equal(parseProviderOrigin('https://example.tunnl.gg.attacker.test', ['tunnl.gg']), null)
  assert.equal(parseProviderOrigin('https://example.tunnl.gg@attacker.test', ['tunnl.gg']), null)
  assert.equal(parseProviderOrigin('https://example.tunnl.gg/path', ['tunnl.gg']), null)
  assert.equal(stableProvider(parseTunnelProvider('ngrok')), true)
  assert.equal(stableProvider(parseTunnelProvider('auto')), false)
  assert.throws(() => parseTunnelProvider('unexpected'))
  const args = sshTunnelArgs('tunnl', 12345)
  assert.ok(args.includes('StrictHostKeyChecking=yes'))
  assert.ok(args.includes('IdentityAgent=none'))
  assert.ok(args.includes('80:127.0.0.1:12345'))
  assert.throws(() => sshTunnelArgs('tunnl-stable', 12345, 'relative'))
})
