import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { loadConfig, SERVICE_VERSION } from '../src/config.js'
import { startRemoteCodingServer } from '../src/server.js'

test('preview fails closed and exposes only read-only workspace listing', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-preview-'))
  const owner = crypto.randomBytes(32).toString('base64url')
  const origin = 'https://preview.example.test'
  const config = loadConfig({
    host: '127.0.0.1', port: 0, publicBaseUrl: origin, dataDir, allowedRepos: [],
    authMode: 'oauth21', oauthAdminPassword: owner, deploymentProfile: 'preview',
    githubToken: '', allowProtectedBranchPush: false,
  })
  try {
    await assert.rejects(startRemoteCodingServer({ ...config, githubToken: 'fixture-only' }), /no GitHub token/)
    await assert.rejects(startRemoteCodingServer({ ...config, authMode: 'none' }), /require OAuth/)
    await assert.rejects(startRemoteCodingServer({ ...config, deploymentProfile: 'development' }), /local only/)
    const app = await startRemoteCodingServer(config)
    try {
      const endpoint = (route: string) => `${app.baseUrl}${route}`
      const health = await (await fetch(endpoint('/healthz'))).json() as Record<string, unknown>
      assert.equal(health.version, SERVICE_VERSION)
      assert.equal(health.exec_backend, 'disabled')
      assert.equal(health.deployment_profile, 'preview')

      const metadata = await (await fetch(endpoint('/.well-known/oauth-protected-resource'))).json() as Record<string, unknown>
      assert.equal(metadata.resource, `${origin}/mcp`)
      assert.deepEqual(metadata.authorization_servers, [origin])
      const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: {
        protocolVersion: '2025-11-25', clientInfo: { name: 'preview-test', version: '1' }, capabilities: {},
      } }
      const rpc = (body: object, token?: string) => fetch(endpoint('/mcp'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
      })
      const unauthorized = await rpc(initialize)
      assert.equal(unauthorized.status, 401)
      assert.match(unauthorized.headers.get('www-authenticate') ?? '', /resource_metadata/)

      const callback = 'https://oauth-redirect.googleusercontent.com/r/preview-test'
      const registration = await fetch(endpoint('/oauth/register'), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_name: 'Preview Test', redirect_uris: [callback] }),
      })
      assert.equal(registration.status, 201)
      const { client_id, client_secret } = await registration.json() as { client_id: string; client_secret: string }
      const verifier = crypto.randomBytes(32).toString('base64url')
      const consentParams = new URLSearchParams({
        client_id, redirect_uri: callback, state: 'fixture-state', scope: 'mcp:read mcp:write',
        code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
        response_type: 'code', code_challenge_method: 'S256',
      })
      const consentForm = await fetch(endpoint(`/oauth/authorize?${consentParams}`))
      assert.equal(consentForm.status, 200)
      assert.equal(consentForm.headers.get('content-security-policy')?.split('; ')[2],
        "form-action 'self' https://oauth-redirect.googleusercontent.com")
      const consent = await fetch(endpoint('/oauth/authorize'), {
        method: 'POST', redirect: 'manual', headers: { Origin: origin },
        body: new URLSearchParams({ consent_id: /name="consent_id" value="([^"]+)"/.exec(await consentForm.text())![1], password: owner }),
      })
      assert.equal(consent.status, 302)
      const code = new URL(consent.headers.get('location')!).searchParams.get('code')!
      const exchange = await fetch(endpoint('/oauth/token'), {
        method: 'POST', body: new URLSearchParams({
          client_id, client_secret, grant_type: 'authorization_code', code, redirect_uri: callback, code_verifier: verifier,
        }),
      })
      assert.equal(exchange.status, 200)
      const { access_token: token } = await exchange.json() as { access_token: string }
      const init = await (await rpc(initialize, token)).json() as { result: { serverInfo: { version: string } } }
      assert.equal(init.result.serverInfo.version, SERVICE_VERSION)
      const list = await (await rpc({ jsonrpc: '2.0', method: 'tools/list', id: 2, params: {} }, token)).json() as {
        result: { tools: { name: string }[] }
      }
      assert.deepEqual(list.result.tools.map((tool) => tool.name), ['list_workspaces'])
      const call = await (await rpc({ jsonrpc: '2.0', method: 'tools/call', id: 3, params: { name: 'list_workspaces' } }, token)).json() as {
        result: { content: { type: string; text: string }[] }
      }
      const content = call.result.content
      assert.equal(content[0].type, 'text')
      assert.deepEqual(JSON.parse(content[0].text), { count: 0, workspaces: [] })
    } finally {
      await app.close()
    }
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})
