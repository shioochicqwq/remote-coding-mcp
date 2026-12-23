import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createManualClient, listManualClients, revokeManualClient, rotateManualClient, setManualClientAccess, clientAccess, validManualRedirect } from '../src/auth/client-registry.js'
import { loadConfig } from '../src/config.js'
import { startRemoteCodingServer } from '../src/server.js'

test('manual registry authorizes a non-Gemini client without a password and supports refresh and revocation', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-oauth-manual-'))
  const registry = path.join(root, 'clients')
  const secretFile = path.join(root, 'private.json')
  const callback = 'https://client.example.test/auth/complete?source=mcp'
  await fs.mkdir(registry, { mode: 0o700 })
  let app: Awaited<ReturnType<typeof startRemoteCodingServer>> | undefined
  try {
    app = await startRemoteCodingServer(loadConfig({ host: '127.0.0.1', port: 0, dataDir: path.join(root, 'data'),
      deploymentProfile: 'preview', authMode: 'oauth21', oauthClientRegistry: registry, oauthAdminPassword: '',
      publicBaseUrl: 'https://preview.example.test', githubToken: '', allowedRepos: [] }))
    const base = app.baseUrl
    const post = (route: string, fields: Record<string, string>, headers: Record<string, string> = {}) =>
      fetch(base + route, { method: 'POST', body: new URLSearchParams(fields), headers, redirect: 'manual' })
    const metadata = await (await fetch(base + '/.well-known/oauth-authorization-server')).json() as Record<string, unknown>
    assert.equal(metadata.registration_endpoint, undefined)
    assert.equal((await post('/oauth/register', {})).status, 404)
    const id = await createManualClient(registry, 'Other app', callback, secretFile)
    assert.equal((await fs.stat(secretFile)).mode & 0o777, 0o600)
    const secret = JSON.parse(await fs.readFile(secretFile, 'utf8')).client_secret as string
    assert.equal((await listManualClients(registry))[0].clientId, id)
    assert.equal((await fs.readFile(path.join(registry, `${id}.json`), 'utf8')).includes(secret), false)
    const verifier = crypto.randomBytes(32).toString('base64url')
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url')
    const request = new URLSearchParams({ client_id: id, redirect_uri: callback, response_type: 'code',
      code_challenge: challenge, code_challenge_method: 'S256', state: 'fixture-state' })
    const start = await fetch(base + '/oauth/authorize?' + request, { redirect: 'manual' })
    assert.equal(start.status, 302)
    const result = new URL(start.headers.get('location')!)
    assert.equal(result.origin, 'https://client.example.test')
    assert.equal(result.searchParams.get('state'), 'fixture-state')
    assert.equal(result.searchParams.get('source'), 'mcp')
    assert.equal((await fetch(base + '/oauth/authorize?' + new URLSearchParams({ ...Object.fromEntries(request), redirect_uri: 'https://client.example.test/auth/other' }), { redirect: 'manual' })).status, 400)
    const grant = { grant_type: 'authorization_code', code: result.searchParams.get('code')!, redirect_uri: callback, code_verifier: verifier }
    assert.equal((await post('/oauth/token', { ...grant, client_id: id })).status, 401)
    const token = await post('/oauth/token', grant, { Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}` })
    assert.equal(token.status, 200)
    assert.equal((await post('/oauth/token', { ...grant, client_id: id, client_secret: secret })).status, 400)
    const { refresh_token, scope: issuedScope } = await token.json() as { refresh_token: string; scope: string }
    assert.equal(issuedScope, 'mcp:read mcp:write')
    await setManualClientAccess(registry, id, 'read-only')
    assert.equal(clientAccess((await listManualClients(registry))[0]), 'read-only')
    const refresh = await post('/oauth/token', { grant_type: 'refresh_token', client_id: id, client_secret: secret, refresh_token })
    assert.equal(refresh.status, 200)
    const { access_token, scope: refreshedScope } = await refresh.json() as { access_token: string; scope: string }
    assert.equal(refreshedScope, 'mcp:read')
    const mcp = (bearer: string) => fetch(base + '/mcp', { headers: { Authorization: `Bearer ${bearer}` } })
    assert.equal((await mcp(access_token)).status, 405)

    const pending = await fetch(base + '/oauth/authorize?' + request, { redirect: 'manual' })
    assert.equal(pending.status, 302)
    const pendingCode = new URL(pending.headers.get('location')!).searchParams.get('code')!
    const newSecretFile = path.join(root, 'rotated.json')
    await assert.rejects(rotateManualClient(registry, id, callback, secretFile), { code: 'EEXIST' })
    assert.equal((await mcp(access_token)).status, 405, 'failed rotation must leave existing access intact')
    await rotateManualClient(registry, id, callback, newSecretFile)
    assert.equal((await listManualClients(registry))[0].clientId, id, 'workspace principal is unchanged')
    const newSecret = JSON.parse(await fs.readFile(newSecretFile, 'utf8')).client_secret as string
    assert.equal((await mcp(access_token)).status, 401, 'prior access tokens are invalidated immediately')
    const refreshGrant = { grant_type: 'refresh_token', client_id: id, client_secret: newSecret, refresh_token }
    assert.equal((await post('/oauth/token', refreshGrant)).status, 400, 'prior refresh grants do not survive')
    assert.equal((await post('/oauth/token', { ...refreshGrant, client_secret: secret })).status, 401)
    assert.equal((await post('/oauth/token', { ...grant, code: pendingCode, client_id: id, client_secret: newSecret })).status, 400)

    await setManualClientAccess(registry, id, 'development')
    const newAuth = await fetch(base + '/oauth/authorize?' + request, { redirect: 'manual' })
    assert.equal(newAuth.status, 302)
    const newCode = new URL(newAuth.headers.get('location')!).searchParams.get('code')!
    const newGrant = await post('/oauth/token', { ...grant, code: newCode, client_id: id, client_secret: newSecret })
    assert.equal(newGrant.status, 200)
    const fresh = await newGrant.json() as { access_token: string; refresh_token: string }
    assert.equal((await mcp(fresh.access_token)).status, 405)
    await revokeManualClient(registry, id)
    assert.equal((await mcp(fresh.access_token)).status, 401)
    assert.equal((await post('/oauth/token', { ...refreshGrant, refresh_token: fresh.refresh_token })).status, 401)
  } finally {
    await app?.close()
    await fs.rm(root, { force: true, recursive: true })
  }
})

test('manual redirects allow regular HTTPS and explicit loopback only for HTTP', () => {
  assert.equal(validManualRedirect('https://other.example.test/return?app=test'), true)
  assert.equal(validManualRedirect('http://127.0.0.1:6201/return'), true)
  for (const url of ['http://other.example.test/return', 'data:text/plain,hello', 'https://other.example.test/return#hash',
    'https://user@other.example.test/return', 'https://other.example.test/return?state=fixed']) assert.equal(validManualRedirect(url), false)
})
