import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createManualClient } from '../src/auth/client-registry.js'
import { resolveLayout } from '../src/cli/layout.js'
import { loadConfig } from '../src/config.js'
import { startRemoteCodingServer } from '../src/server.js'
import { createRealUiAdapter } from '../src/ui/adapters.js'
import { FIXTURE_CLIENT_ID, FIXTURE_CLIENT_SECRET } from '../src/ui/fixtures.js'
import { startUiServer, type RunningUiServer } from '../src/ui/server.js'

interface RawResponse {
  status: number
  headers: http.IncomingHttpHeaders
  body: string
}

function rawRequest(
  port: number,
  options: {
    method?: string
    path: string
    headers?: Record<string, string>
    body?: string
  },
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
      },
    )
    req.on('error', reject)
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

async function bootstrapSession(ui: RunningUiServer): Promise<{ sessionToken: string; csrfToken: string }> {
  const res = await rawRequest(ui.port, {
    method: 'POST',
    path: '/api/v1/auth/bootstrap',
    headers: {
      Host: `127.0.0.1:${ui.port}`,
      Origin: `http://127.0.0.1:${ui.port}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ token: ui.bootstrapToken }),
  })
  assert.equal(res.status, 200, `bootstrap failed: ${res.body}`)
  assert.equal(res.headers['set-cookie'], undefined)
  const parsed = JSON.parse(res.body) as { sessionToken: string; csrfToken: string }
  assert.ok(parsed.sessionToken.length >= 32)
  assert.ok(parsed.csrfToken.length >= 32)
  return parsed
}

async function makeTempLayout(prefix: string) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  const layout = resolveLayout({
    prefix: path.join(root, 'app'),
    etc: path.join(root, 'etc'),
    varRoot: path.join(root, 'var'),
    unitDir: path.join(root, 'systemd'),
  })
  return { root, layout }
}

test('unauthenticated requests to /api/v1/* return 401 and bootstrap token is one-time only', async () => {
  const { root, layout } = await makeTempLayout('rcm-ui-sec-auth-')
  const ui = await startUiServer({ layout, mode: 'fixture' })
  try {
    for (const route of [
      '/api/v1/capabilities',
      '/api/v1/status',
      '/api/v1/workspaces',
      '/api/v1/runtimes',
      '/api/v1/clients',
      '/api/v1/diagnostics',
      '/api/v1/logs',
      '/api/v1/events',
    ]) {
      const res = await rawRequest(ui.port, {
        path: route,
        headers: { Host: `127.0.0.1:${ui.port}` },
      })
      assert.equal(res.status, 401, `expected 401 on ${route}, got ${res.status}`)
      assert.equal(res.headers['cache-control'], 'no-store')
      assert.match(String(res.headers['content-security-policy'] ?? ''), /frame-ancestors 'none'/)
      assert.equal(res.headers['x-frame-options'], 'DENY')
      assert.equal(res.headers['x-content-type-options'], 'nosniff')
      assert.equal(res.headers['referrer-policy'], 'no-referrer')
    }

    // Wrong token fails
    const bad = await rawRequest(ui.port, {
      method: 'POST',
      path: '/api/v1/auth/bootstrap',
      headers: {
        Host: `127.0.0.1:${ui.port}`,
        Origin: `http://127.0.0.1:${ui.port}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ token: 'wrong-token' }),
    })
    assert.equal(bad.status, 401)

    // Query-string token is rejected
    const queryToken = await rawRequest(ui.port, {
      path: `/api/v1/status?token=${encodeURIComponent(ui.bootstrapToken)}`,
      headers: { Host: `127.0.0.1:${ui.port}` },
    })
    assert.equal(queryToken.status, 400)

    // First valid bootstrap succeeds
    const { sessionToken } = await bootstrapSession(ui)

    // Replay of the same bootstrap token fails
    const replay = await rawRequest(ui.port, {
      method: 'POST',
      path: '/api/v1/auth/bootstrap',
      headers: {
        Host: `127.0.0.1:${ui.port}`,
        Origin: `http://127.0.0.1:${ui.port}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ token: ui.bootstrapToken }),
    })
    assert.equal(replay.status, 401)

    // Authenticated GET succeeds
    const ok = await rawRequest(ui.port, {
      path: '/api/v1/status',
      headers: { Host: `127.0.0.1:${ui.port}`, 'X-RCM-Session': sessionToken },
    })
    assert.equal(ok.status, 200)
  } finally {
    await ui.close()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('the bootstrap and event stream honor their separate expiry deadlines', { timeout: 5000 }, async () => {
  const { root, layout } = await makeTempLayout('rcm-ui-expiry-')
  const expired = await startUiServer({ layout, mode: 'fixture', bootstrapTtlMs: 0 })
  const active = await startUiServer({ layout, mode: 'fixture', sessionTtlMs: 1000, sseHeartbeatMs: 25 })
  try {
    const boot = await rawRequest(expired.port, {
      path: '/api/v1/auth/bootstrap', method: 'POST', headers: { Origin: expired.baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: expired.bootstrapToken }),
    })
    assert.equal(boot.status, 401)
    const { sessionToken } = await bootstrapSession(active)
    const headers = { 'X-RCM-Session': sessionToken }
    const stream = await fetch(active.baseUrl + '/api/v1/events', { headers })
    assert.equal(stream.status, 200)
    assert.match(await stream.text(), /event: ready/)
    const status = await fetch(active.baseUrl + '/api/v1/status', { headers })
    assert.equal(status.status, 401)
  } finally {
    await Promise.all([expired.close(), active.close()])
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('DNS rebinding Host, cross-origin Origin, proxy headers, CSRF, and GET read-only invariants are enforced', async () => {
  const { root, layout } = await makeTempLayout('rcm-ui-sec-guards-')
  const ui = await startUiServer({ layout, mode: 'fixture' })
  try {
    const { sessionToken, csrfToken } = await bootstrapSession(ui)

    // Wrong Host header (DNS rebinding) -> 403
    const badHost = await rawRequest(ui.port, {
      path: '/api/v1/status',
      headers: { Host: `evil.attacker.test:${ui.port}`, 'X-RCM-Session': sessionToken },
    })
    assert.equal(badHost.status, 403)

    // Cross-origin Origin header -> 403
    const badOrigin = await rawRequest(ui.port, {
      path: '/api/v1/status',
      headers: {
        Host: `127.0.0.1:${ui.port}`,
        Origin: 'https://evil.attacker.test',
        'X-RCM-Session': sessionToken,
      },
    })
    assert.equal(badOrigin.status, 403)

    // Missing Origin on POST -> 403
    const missingOriginPost = await rawRequest(ui.port, {
      method: 'POST',
      path: '/api/v1/connections/plan',
      headers: {
        Host: `127.0.0.1:${ui.port}`,
        'X-RCM-Session': sessionToken,
        'X-RCM-CSRF': csrfToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ provider: 'auto', repos: 'octocat/hello-world' }),
    })
    assert.equal(missingOriginPost.status, 403)

    // Proxy headers -> 403
    for (const [headerName, headerValue] of [
      ['X-Forwarded-For', '203.0.113.10'],
      ['Forwarded', 'for=203.0.113.10'],
      ['CF-Connecting-IP', '203.0.113.10'],
      ['X-Real-IP', '203.0.113.10'],
    ] as const) {
      const proxied = await rawRequest(ui.port, {
        path: '/api/v1/status',
        headers: {
          Host: `127.0.0.1:${ui.port}`,
          'X-RCM-Session': sessionToken,
          [headerName]: headerValue,
        },
      })
      assert.equal(proxied.status, 403, `expected 403 when ${headerName} is present`)
    }

    // Mutating POST without X-RCM-CSRF -> 403
    const noCsrf = await rawRequest(ui.port, {
      method: 'POST',
      path: '/api/v1/connections/plan',
      headers: {
        Host: `127.0.0.1:${ui.port}`,
        Origin: `http://127.0.0.1:${ui.port}`,
        'X-RCM-Session': sessionToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ provider: 'auto', repos: 'octocat/hello-world' }),
    })
    assert.equal(noCsrf.status, 403)

    // Mutating POST with wrong X-RCM-CSRF -> 403
    const badCsrf = await rawRequest(ui.port, {
      method: 'POST',
      path: '/api/v1/connections/plan',
      headers: {
        Host: `127.0.0.1:${ui.port}`,
        Origin: `http://127.0.0.1:${ui.port}`,
        'X-RCM-Session': sessionToken,
        'X-RCM-CSRF': 'forged-csrf-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ provider: 'auto', repos: 'octocat/hello-world' }),
    })
    assert.equal(badCsrf.status, 403)

    // GET on mutating endpoints returns 405 and never mutates
    for (const mutatingPath of [
      '/api/v1/connections/plan',
      '/api/v1/connections/start',
      '/api/v1/connections/stop',
      '/api/v1/operations/op_1/cancel',
      `/api/v1/clients/${FIXTURE_CLIENT_ID}/reveal`,
    ]) {
      const getMut = await rawRequest(ui.port, {
        method: 'GET',
        path: mutatingPath,
        headers: { Host: `127.0.0.1:${ui.port}`, 'X-RCM-Session': sessionToken },
      })
      assert.equal(getMut.status, 405, `expected 405 on GET ${mutatingPath}`)
    }

    // Path traversal on static assets is rejected
    const traversal = await rawRequest(ui.port, {
      path: '/../../package.json',
      headers: { Host: `127.0.0.1:${ui.port}` },
    })
    assert.equal(traversal.status, 403)

    // HTML placeholder carries strict CSP + no-store
    const html = await rawRequest(ui.port, {
      path: '/',
      headers: { Host: `127.0.0.1:${ui.port}` },
    })
    assert.equal(html.status, 200)
    assert.equal(html.headers['cache-control'], 'no-store')
    assert.match(String(html.headers['content-security-policy'] ?? ''), /default-src 'self'/)
    assert.match(String(html.headers['content-security-policy'] ?? ''), /frame-ancestors 'none'/)
  } finally {
    await ui.close()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('real UI does not reveal credentials for existing, unmanaged clients', async () => {
  const { root, layout } = await makeTempLayout('rcm-ui-sec-redact-')
  await fs.mkdir(layout.etc, { recursive: true, mode: 0o700 })
  await fs.mkdir(layout.clientsDir, { recursive: true, mode: 0o700 })
  await fs.mkdir(layout.clientSecretsDir, { recursive: true, mode: 0o700 })
  await fs.mkdir(path.join(layout.dataDir, 'state'), { recursive: true, mode: 0o700 })

  const secretGithubToken = ['ghp_', 'SuperSecretTokenValue1234567890abcd'].join('')
  await fs.writeFile(layout.githubTokenFile, `${secretGithubToken}\n`, { mode: 0o600 })
  await fs.writeFile(
    layout.envFile,
    [
      'DEPLOYMENT_PROFILE=isolated',
      'EXEC_BACKEND=sandbox',
      'AUTH_MODE=oauth21',
      'HOST=127.0.0.1',
      'PORT=3101',
      'PUBLIC_BASE_URL=https://mcp.example.test',
      `OAUTH_CLIENT_REGISTRY=${layout.clientsDir}`,
      'ALLOWED_REPOS=octocat/hello-world',
      `DATA_DIR=${layout.dataDir}`,
      `WORKSPACE_DIR=${layout.workspaceDir}`,
      `GITHUB_TOKEN=${secretGithubToken}`,
    ].join('\n') + '\n',
    { mode: 0o600 },
  )

  const secretFile = path.join(layout.clientSecretsDir, 'gemini-test.json')
  const clientId = await createManualClient(layout.clientsDir, 'Gemini', 'https://gemini.google.com/oauth/callback', secretFile)
  const secretRecord = JSON.parse(await fs.readFile(secretFile, 'utf8')) as { client_secret: string }
  const clientSecret = secretRecord.client_secret
  const regRecord = JSON.parse(await fs.readFile(path.join(layout.clientsDir, `${clientId}.json`), 'utf8')) as {
    clientSecretHash: string
  }

  const adapter = createRealUiAdapter(layout, {
    fetchHealthFn: async () => ({ health: null, status: null, error: 'offline', rawBody: '' }),

  })

  const ui = await startUiServer({ layout, adapter })
  try {
    const { sessionToken, csrfToken } = await bootstrapSession(ui)

    for (const route of ['/api/v1/status', '/api/v1/clients', '/api/v1/diagnostics', '/api/v1/logs']) {
      const res = await rawRequest(ui.port, {
        path: route,
        headers: { Host: `127.0.0.1:${ui.port}`, 'X-RCM-Session': sessionToken },
      })
      assert.equal(res.status, 200, `failed GET ${route}: ${res.body}`)
      assert.equal(res.body.includes(secretGithubToken), false, `${route} leaked GitHub token`)
      assert.equal(res.body.includes(clientSecret), false, `${route} leaked client_secret`)
      assert.equal(res.body.includes(regRecord.clientSecretHash), false, `${route} leaked clientSecretHash`)
      assert.equal(res.body.includes(secretFile), false, `${route} leaked secret file path`)
    }

    // Reveal without CSRF fails with 403
    const revealNoCsrf = await rawRequest(ui.port, {
      method: 'POST',
      path: `/api/v1/clients/${clientId}/reveal`,
      headers: {
        Host: `127.0.0.1:${ui.port}`,
        Origin: `http://127.0.0.1:${ui.port}`,
        'X-RCM-Session': sessionToken,
      },
      body: '{}',
    })
    assert.equal(revealNoCsrf.status, 403)

    // Even an authenticated request cannot reveal a client not managed by this UI.
    const revealOk = await rawRequest(ui.port, {
      method: 'POST',
      path: `/api/v1/clients/${clientId}/reveal`,
      headers: {
        Host: `127.0.0.1:${ui.port}`,
        Origin: `http://127.0.0.1:${ui.port}`,
        'X-RCM-Session': sessionToken,
        'X-RCM-CSRF': csrfToken,
        'Content-Type': 'application/json',
      },
      body: '{}',
    })
    assert.equal(revealOk.status, 404)
    assert.equal(revealOk.headers['cache-control'], 'no-store')
    assert.equal(revealOk.body.includes(clientSecret), false)
  } finally {
    await ui.close()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('fixture mode reveal returns labeled demo secret only on authenticated CSRF POST', async () => {
  const { root, layout } = await makeTempLayout('rcm-ui-sec-fixture-reveal-')
  const ui = await startUiServer({ layout, mode: 'fixture' })
  try {
    const { sessionToken, csrfToken } = await bootstrapSession(ui)
    const clientsRes = await rawRequest(ui.port, {
      path: '/api/v1/clients',
      headers: { Host: `127.0.0.1:${ui.port}`, 'X-RCM-Session': sessionToken },
    })
    assert.equal(clientsRes.status, 200)
    assert.equal(clientsRes.body.includes(FIXTURE_CLIENT_SECRET), false, 'GET /api/v1/clients must never include secret')

    const revealRes = await rawRequest(ui.port, {
      method: 'POST',
      path: `/api/v1/clients/${FIXTURE_CLIENT_ID}/reveal`,
      headers: {
        Host: `127.0.0.1:${ui.port}`,
        Origin: `http://127.0.0.1:${ui.port}`,
        'X-RCM-Session': sessionToken,
        'X-RCM-CSRF': csrfToken,
        'Content-Type': 'application/json',
      },
      body: '{}',
    })
    assert.equal(revealRes.status, 200)
    assert.equal(revealRes.headers['cache-control'], 'no-store')
    const parsed = JSON.parse(revealRes.body) as { clientSecret: string; demo: boolean }
    assert.equal(parsed.clientSecret, FIXTURE_CLIENT_SECRET)
    assert.equal(parsed.demo, true)
  } finally {
    await ui.close()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('public MCP server (src/server.ts) does NOT expose /api/v1/* or UI admin routes', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-mcp-no-ui-'))
  const registry = path.join(root, 'clients')
  const dataDir = path.join(root, 'data')
  await fs.mkdir(registry, { mode: 0o700 })

  const app = await startRemoteCodingServer(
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
  try {
    for (const route of [
      '/api/v1/status',
      '/api/v1/capabilities',
      '/api/v1/auth/bootstrap',
      '/api/v1/clients',
      '/api/v1/logs',
      '/api/v1/events',
    ]) {
      const res = await fetch(`${app.baseUrl}${route}`)
      assert.equal(res.status, 404, `public MCP server must return 404 for ${route}, got ${res.status}`)
    }
  } finally {
    await app.close()
    await fs.rm(root, { recursive: true, force: true })
  }
})
