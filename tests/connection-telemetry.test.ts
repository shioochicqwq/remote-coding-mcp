import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createManualClient } from '../src/auth/client-registry.js'
import { isHandshakeComplete, readConnectionTelemetryFile, telemetryFilePath } from '../src/auth/connection-telemetry.js'
import { loadConfig } from '../src/config.js'
import { startRemoteCodingServer } from '../src/server.js'

test('connection telemetry records oauth_authorized_at, mcp_initialized_at, and tools_listed_at without leaking secrets', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-conn-telemetry-'))
  const registry = path.join(root, 'clients')
  const secretFile = path.join(root, 'gemini-secret.json')
  const dataDir = path.join(root, 'data')
  const callback = 'https://gemini.google.com/oauth-redirect'
  await fs.mkdir(registry, { mode: 0o700 })

  let app: Awaited<ReturnType<typeof startRemoteCodingServer>> | undefined
  try {
    app = await startRemoteCodingServer(
      loadConfig({
        host: '127.0.0.1',
        port: 0,
        dataDir,
        deploymentProfile: 'preview',
        authMode: 'oauth21',
        oauthClientRegistry: registry,
        oauthAdminPassword: '',
        publicBaseUrl: 'https://mcp.example.test',
        githubToken: '',
        allowedRepos: [],
      }),
    )

    const clientId = await createManualClient(registry, 'Gemini', callback, secretFile)
    const secretJson = JSON.parse(await fs.readFile(secretFile, 'utf8')) as { client_secret: string }
    const clientSecret = secretJson.client_secret

    // Initially empty
    const initialSnap = await readConnectionTelemetryFile(dataDir)
    assert.equal(initialSnap.global.oauth_authorized_at, null)
    assert.equal(initialSnap.global.mcp_initialized_at, null)
    assert.equal(initialSnap.global.tools_listed_at, null)
    assert.equal(initialSnap.clients[clientId], undefined)

    // OAuth authorize -> issue code
    const verifier = crypto.randomBytes(32).toString('base64url')
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url')
    const authUrl = `${app.baseUrl}/oauth/authorize?` + new URLSearchParams({
      client_id: clientId,
      redirect_uri: callback,
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'gemini-handshake-test',
    })
    const authRes = await fetch(authUrl, { redirect: 'manual' })
    assert.equal(authRes.status, 302)
    const code = new URL(authRes.headers.get('location')!).searchParams.get('code')!

    // Failed token exchange (wrong secret) must NOT record oauth_authorized_at
    const badTokenRes = await fetch(`${app.baseUrl}/oauth/token`, {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: callback,
        code_verifier: verifier,
        client_id: clientId,
        client_secret: 'wrong_secret_value_0123456789012',
      }),
    })
    assert.equal(badTokenRes.status, 401)
    assert.equal((await readConnectionTelemetryFile(dataDir)).global.oauth_authorized_at, null)

    // Successful token exchange records oauth_authorized_at
    const tokenRes = await fetch(`${app.baseUrl}/oauth/token`, {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: callback,
        code_verifier: verifier,
        client_id: clientId,
        client_secret: clientSecret,
      }),
    })
    assert.equal(tokenRes.status, 200)
    const tokens = (await tokenRes.json()) as { access_token: string; refresh_token: string }

    const afterOAuth = await readConnectionTelemetryFile(dataDir)
    assert.ok(afterOAuth.clients[clientId]?.oauth_authorized_at, 'oauth_authorized_at should be set')
    assert.equal(afterOAuth.clients[clientId]?.mcp_initialized_at, null)
    assert.equal(afterOAuth.clients[clientId]?.tools_listed_at, null)
    assert.equal(isHandshakeComplete(afterOAuth.clients[clientId]), false)

    // MCP initialize records mcp_initialized_at
    const initRes = await fetch(`${app.baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'Gemini App', version: '1.0' },
        },
      }),
    })
    assert.equal(initRes.status, 200)
    const initBody = (await initRes.json()) as { result?: { serverInfo?: { name?: string } } }
    assert.equal(initBody.result?.serverInfo?.name, 'remote-coding-mcp')
    const sessionId = initRes.headers.get('mcp-session-id')
    assert.ok(sessionId)

    const afterInit = await readConnectionTelemetryFile(dataDir)
    assert.ok(afterInit.clients[clientId]?.mcp_initialized_at, 'mcp_initialized_at should be set')
    assert.equal(afterInit.clients[clientId]?.last_client_name, 'Gemini App')
    assert.equal(afterInit.clients[clientId]?.last_provider, 'native')
    assert.equal(afterInit.clients[clientId]?.tools_listed_at, null)
    assert.equal(isHandshakeComplete(afterInit.clients[clientId]), false)

    // MCP tools/list records tools_listed_at
    const listRes = await fetch(`${app.baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        'Mcp-Session-Id': sessionId,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
        params: {},
      }),
    })
    assert.equal(listRes.status, 200)
    const listBody = (await listRes.json()) as { result?: { tools?: unknown[] } }
    assert.ok(Array.isArray(listBody.result?.tools))

    const afterTools = await readConnectionTelemetryFile(dataDir)
    assert.ok(afterTools.clients[clientId]?.tools_listed_at, 'tools_listed_at should be set')
    assert.equal(isHandshakeComplete(afterTools.clients[clientId]), true)
    assert.ok(afterTools.global.oauth_authorized_at)
    assert.ok(afterTools.global.mcp_initialized_at)
    assert.ok(afterTools.global.tools_listed_at)

    // Loopback-only status endpoint returns handshake_complete=true and rejects proxied headers
    const statusRes = await fetch(`${app.baseUrl}/internal/connection-status?client_id=${encodeURIComponent(clientId)}`)
    assert.equal(statusRes.status, 200)
    const statusBody = (await statusRes.json()) as {
      ok: boolean
      handshake_complete: boolean
      client: { oauth_authorized_at: string; mcp_initialized_at: string; tools_listed_at: string }
    }
    assert.equal(statusBody.ok, true)
    assert.equal(statusBody.handshake_complete, true)
    assert.ok(statusBody.client.oauth_authorized_at)
    assert.ok(statusBody.client.mcp_initialized_at)
    assert.ok(statusBody.client.tools_listed_at)

    const proxiedRes = await fetch(`${app.baseUrl}/internal/connection-status`, {
      headers: { 'X-Forwarded-For': '203.0.113.10' },
    })
    assert.equal(proxiedRes.status, 403)

    // Verify no secrets leaked into telemetry file or status response
    const rawFile = await fs.readFile(telemetryFilePath(dataDir), 'utf8')
    const rawStatus = JSON.stringify(statusBody)
    for (const secret of [clientSecret, tokens.access_token, tokens.refresh_token, code, verifier]) {
      assert.equal(rawFile.includes(secret), false, 'telemetry file must not contain secrets')
      assert.equal(rawStatus.includes(secret), false, 'status response must not contain secrets')
    }
    assert.equal((await fs.stat(telemetryFilePath(dataDir))).mode & 0o777, 0o600)
  } finally {
    await app?.close()
    await fs.rm(root, { recursive: true, force: true })
  }
})
