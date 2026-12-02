import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { resolveLayout } from '../src/cli/layout.js'
import type { QuickSessionHooks } from '../src/cli/quick-controller.js'
import { planUiStartup, validateUiPort } from '../src/cli/ui.js'
import { listWorkspaceSummaries } from '../src/cli/workspace.js'
import { createRealUiAdapter } from '../src/ui/adapters.js'
import { createFixtureUiAdapter, FIXTURE_EXISTING_ORIGIN } from '../src/ui/fixtures.js'
import { OperationTracker } from '../src/ui/operations.js'
import { startUiServer, type RunningUiServer } from '../src/ui/server.js'
import type { CapabilitiesDto, ConnectionPlanResponse, OperationDto } from '../src/ui/types.js'

function apiRequest(
  port: number,
  options: {
    method?: string
    path: string
    headers?: Record<string, string>
    body?: unknown
  },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: {
          Host: `127.0.0.1:${port}`,
          ...(payload !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...options.headers,
        },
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
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

async function authenticate(ui: RunningUiServer): Promise<{ cookie: string; csrfToken: string }> {
  const res = await apiRequest(ui.port, {
    method: 'POST',
    path: '/api/v1/auth/bootstrap',
    headers: { Origin: `http://127.0.0.1:${ui.port}` },
    body: { token: ui.bootstrapToken },
  })
  assert.equal(res.status, 200)
  const cookie = res.headers['set-cookie']![0]!.split(';')[0]!
  const { csrfToken } = JSON.parse(res.body) as { csrfToken: string }
  return { cookie, csrfToken }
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

test('listWorkspaceSummaries returns sanitized summaries with running/idle/unknown job state', async () => {
  const { root, layout } = await makeTempLayout('rcm-ws-summaries-')
  try {
    const stateDir = path.join(layout.dataDir, 'state')
    const checkoutA = path.join(layout.workspaceDir, 'ws_a', 'checkout')
    const checkoutB = path.join(layout.workspaceDir, 'ws_b', 'checkout')
    await fs.mkdir(stateDir, { recursive: true })
    await fs.mkdir(checkoutA, { recursive: true })
    await fs.mkdir(checkoutB, { recursive: true })

    await fs.writeFile(
      path.join(stateDir, 'workspaces.json'),
      JSON.stringify({
        ws_a: {
          id: 'ws_a',
          repository: 'octocat/hello-world',
          branch: 'task/ws_a/demo',
          runtimeProvider: 'pi',
          checkoutDir: checkoutA,
          updatedAt: 1700000000000,
          principal: 'rcm_secret_owner',
        },
        ws_b: {
          id: 'ws_b',
          repository: 'octocat/spoon-knife',
          branch: 'task/ws_b/idle',
          checkoutDir: checkoutB,
          updatedAt: 1700000100000,
        },
        ws_c: {
          id: 'ws_c',
          repository: 'octocat/missing',
          branch: 'main',
          checkoutDir: path.join(layout.workspaceDir, 'ws_c', 'missing'),
        },
      }),
    )

    await fs.writeFile(
      path.join(stateDir, 'jobs.json'),
      JSON.stringify({
        job_1: { workspaceId: 'ws_a', status: 'running' },
        job_2: { workspaceId: 'ws_b', status: 'succeeded' },
      }),
    )

    const summaries = await listWorkspaceSummaries(layout)
    assert.equal(summaries.length, 3)
    const byId = new Map(summaries.map((s) => [s.id, s]))

    assert.deepEqual(byId.get('ws_a'), {
      id: 'ws_a',
      repo: 'octocat/hello-world',
      branch: 'task/ws_a/demo',
      runtime: 'pi',
      status: 'running',
      updatedAt: new Date(1700000000000).toISOString(),
    })
    assert.equal(byId.get('ws_b')?.status, 'idle')
    assert.equal(byId.get('ws_b')?.runtime, 'native')
    assert.equal(byId.get('ws_c')?.status, 'unknown')
    // Ensure checkoutDir and principal are never serialized
    const serialized = JSON.stringify(summaries)
    assert.equal(serialized.includes(checkoutA), false)
    assert.equal(serialized.includes('rcm_secret_owner'), false)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('OperationTracker enforces cancellation, single active op, and stale-generation event suppression', () => {
  const tracker = new OperationTracker()
  const first = tracker.start('connection.start', 'preflight')
  assert.equal(first.operation.status, 'running')
  assert.equal(first.generation, 1)

  // Parallel start while running is rejected
  assert.throws(() => tracker.start('connection.start', 'preflight'), /already running/i)

  assert.equal(tracker.recordEvent(first.operation.id, first.generation, 'allocating', 'Allocating tunnel'), true)

  // Cancel increments generation and aborts signal
  const cancelled = tracker.cancel(first.operation.id, 'User pressed cancel')
  assert.equal(cancelled?.status, 'cancelled')
  assert.equal(first.signal.aborted, true)

  // Stale events / completion for old generation are suppressed
  assert.equal(tracker.recordEvent(first.operation.id, first.generation, 'ready', 'Stale ready event'), false)
  assert.equal(tracker.complete(first.operation.id, first.generation, 'ready'), false)
  assert.equal(tracker.get(first.operation.id)?.status, 'cancelled')

  // Starting a new operation gets a strictly higher generation
  const second = tracker.start('connection.start', 'preflight')
  assert.ok(second.generation > first.generation)
  assert.equal(tracker.recordEvent(second.operation.id, first.generation, 'bad', 'Wrong gen'), false)
  assert.equal(tracker.complete(second.operation.id, second.generation, 'ready'), true)
  assert.equal(tracker.get(second.operation.id)?.status, 'succeeded')
})

test('connections/plan enforces same-origin rebind rule, changed temporary host warning, and repo/URL validation', async () => {
  const { root, layout } = await makeTempLayout('rcm-ui-api-plan-')
  const ui = await startUiServer({ layout, mode: 'fixture' })
  try {
    const { cookie, csrfToken } = await authenticate(ui)
    const postPlan = async (body: Record<string, unknown>) => {
      const res = await apiRequest(ui.port, {
        method: 'POST',
        path: '/api/v1/connections/plan',
        headers: {
          Origin: `http://127.0.0.1:${ui.port}`,
          Cookie: cookie,
          'X-RCM-CSRF': csrfToken,
        },
        body,
      })
      assert.equal(res.status, 200)
      return JSON.parse(res.body) as ConnectionPlanResponse
    }

    // Same origin => reusable credentials, no explicit rebind required
    const sameOriginPlan = await postPlan({
      provider: 'custom',
      customUrl: FIXTURE_EXISTING_ORIGIN,
      repos: 'octocat/hello-world',
      securityMode: 'sandboxed',
    })
    assert.equal(sameOriginPlan.valid, true)
    assert.equal(sameOriginPlan.rebind.sameOrigin, true)
    assert.equal(sameOriginPlan.rebind.requiresExplicitRebind, false)

    // Changed origin => explicit rebind required + warning
    const changedOriginPlan = await postPlan({
      provider: 'custom',
      customUrl: 'https://new-origin.example.com',
      repos: 'octocat/hello-world',
    })
    assert.equal(changedOriginPlan.valid, true)
    assert.equal(changedOriginPlan.rebind.sameOrigin, false)
    assert.equal(changedOriginPlan.rebind.requiresExplicitRebind, true)
    assert.ok(changedOriginPlan.warnings.some((w) => w.code === 'origin-changed-rebind-required'))

    // Temporary provider with existing origin => explicit rebind + repeat-binding warning
    const tempPlan = await postPlan({
      provider: 'auto',
      repos: 'octocat/hello-world',
    })
    assert.equal(tempPlan.valid, true)
    assert.equal(tempPlan.rebind.requiresExplicitRebind, true)
    assert.ok(tempPlan.warnings.some((w) => w.code === 'temporary-url-repeat-binding'))
    assert.ok(tempPlan.warnings.some((w) => w.code === 'temporary-origin-rebind-required'))

    // Invalid repo pattern (owner/*) and non-HTTPS custom URL are rejected
    const invalidPlan = await postPlan({
      provider: 'custom',
      customUrl: 'http://example.com',
      repos: 'octocat/*',
    })
    assert.equal(invalidPlan.valid, false)
    assert.ok(invalidPlan.errors.length >= 2)
  } finally {
    await ui.close()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('platform feature gating on win32 requires experimental Windows + full-access consent and gates unsupported providers', async () => {
  const { root, layout } = await makeTempLayout('rcm-ui-api-win32-')
  const winAdapter = createRealUiAdapter(layout, {
    platform: 'win32',
    fetchHealthFn: async () => ({ health: null, status: null, error: 'offline', rawBody: '' }),
  })
  const ui = await startUiServer({ layout, adapter: winAdapter })
  try {
    const { cookie, csrfToken } = await authenticate(ui)

    const capsRes = await apiRequest(ui.port, {
      path: '/api/v1/capabilities',
      headers: { Cookie: cookie },
    })
    assert.equal(capsRes.status, 200)
    const caps = JSON.parse(capsRes.body) as CapabilitiesDto
    assert.equal(caps.supportsNativeOAuth, true)
    assert.equal(caps.operations.start, true)
    assert.equal(caps.operations.stop, true)
    assert.equal(caps.operations.cancel, true)
    assert.deepEqual(
      caps.clientPresets.map((p) => p.id),
      ['gemini', 'claude', 'codex', 'cursor', 'chatgpt'],
    )
    const tailscale = caps.providers.find((p) => p.id === 'tailscale')
    assert.equal(tailscale?.availability, 'unavailable')
    const custom = caps.providers.find((p) => p.id === 'custom')
    assert.equal(custom?.availability, 'available')

    const planRes = await apiRequest(ui.port, {
      method: 'POST',
      path: '/api/v1/connections/plan',
      headers: {
        Origin: `http://127.0.0.1:${ui.port}`,
        Cookie: cookie,
        'X-RCM-CSRF': csrfToken,
      },
      body: { provider: 'custom', customUrl: 'https://win.example.test', repos: 'octocat/hello-world' },
    })
    const plan = JSON.parse(planRes.body) as ConnectionPlanResponse
    assert.equal(plan.valid, true)
    assert.equal(plan.securityMode, 'full-access')
    assert.equal(plan.requiredConsents.consentPublicAccess, true)
    assert.equal(plan.requiredConsents.consentUnsandboxed, true)
    assert.equal(plan.requiredConsents.consentExperimentalWindows, true)
    assert.ok(plan.warnings.some((w) => w.code === 'experimental-windows-opt-in'))

    // Unsupported provider on win32 (tailscale) is blocked in plan
    const blockedPlanRes = await apiRequest(ui.port, {
      method: 'POST',
      path: '/api/v1/connections/plan',
      headers: {
        Origin: `http://127.0.0.1:${ui.port}`,
        Cookie: cookie,
        'X-RCM-CSRF': csrfToken,
      },
      body: { provider: 'tailscale', repos: 'octocat/hello-world' },
    })
    const blockedPlan = JSON.parse(blockedPlanRes.body) as ConnectionPlanResponse
    assert.equal(blockedPlan.valid, false)
    assert.ok(blockedPlan.warnings.some((w) => w.code === 'provider-unsupported-platform' && w.severity === 'block'))

    // Missing consentExperimentalWindows -> 400
    const missingWinConsent = await apiRequest(ui.port, {
      method: 'POST',
      path: '/api/v1/connections/start',
      headers: {
        Origin: `http://127.0.0.1:${ui.port}`,
        Cookie: cookie,
        'X-RCM-CSRF': csrfToken,
      },
      body: {
        provider: 'custom',
        customUrl: 'https://win.example.test',
        repos: 'octocat/hello-world',
        securityMode: 'full-access',
        consentPublicAccess: true,
        consentUnsandboxed: true,
        consentExperimentalWindows: false,
      },
    })
    assert.equal(missingWinConsent.status, 400)
  } finally {
    await ui.close()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('real mode wires QuickSessionController: consent, SSE progression, fresh vs historic telemetry, revealSecret, stop & cancel lock release', async () => {
  const { root, layout } = await makeTempLayout('rcm-ui-api-real-ctrl-')
  const quickBaseDir = path.join(root, 'quick')
  const testGithubToken = ['ghp_', 'RealControllerTestToken1234567890ab'].join('')

  let gateClosed = false
  let tunnelClosed = false
  let serverClosed = false
  let nowMs = Date.parse('2026-12-03T10:00:00.000Z')
  let telemetryState = {
    oauth_authorized_at: '2026-12-01T08:00:00.000Z',
    mcp_initialized_at: null as string | null,
    tools_listed_at: null as string | null,
    last_seen_at: '2026-12-01T08:00:00.000Z',
    last_provider: 'native',
    last_client_name: 'Gemini',
  }

  const makeHooks = (opts: { hangTunnel?: boolean } = {}): QuickSessionHooks => ({
    isRoot: () => false,
    which: (cmd) => (cmd === 'bwrap' || cmd === 'cloudflared' || cmd === 'ssh' ? `/usr/bin/${cmd}` : null),
    now: () => nowMs,
    preflightRetries: 0,
    preflightDelayMs: 5,
    telemetryPollMs: 15,
    startQuickGate: async () => ({
      port: 41234,
      sessionId: 'sess-test-1',
      setTarget: () => {},
      close: async () => {
        gateClosed = true
      },
    }),
    startProvider: async ({ signal }) => {
      let resolveExit!: (v: { code: number | null; signal: string | null }) => void
      const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
        resolveExit = resolve
      })
      const originPromise = opts.hangTunnel
        ? new Promise<string>((_, reject) => {
            signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
        : Promise.resolve('https://real-test-tunnel.trycloudflare.com')
      return {
        origin: originPromise,
        exited,
        close: async () => {
          tunnelClosed = true
          resolveExit({ code: 0, signal: null })
        },
      }
    },
    startServer: async () => ({
      port: 41235,
      telemetry: {
        getClientStatus: async () => ({
          ...telemetryState,
          client_id: 'mock',
        }),
      },
      close: async () => {
        serverClosed = true
      },
    }),
    verifyPublicEndpoint: async () => ({
      ok: true,
      origin: 'https://real-test-tunnel.trycloudflare.com',
      reachable: true,
      tlsValid: true,
      health: null,
      summary: 'Public OAuth endpoint verified',
      checks: [],
      nextSteps: [],
    }),
    checkGateSession: async () => true,
  })

  const realAdapter = createRealUiAdapter(layout, {
    platform: 'linux',
    quickBaseDir,
    sessionHooks: makeHooks(),
    fetchHealthFn: async () => ({ health: null, status: null, error: 'offline', rawBody: '' }),
    resolveGithubTokenFn: async () => ({ token: testGithubToken, source: 'environment' }),
  })
  const ui = await startUiServer({ layout, adapter: realAdapter, sseHeartbeatMs: 5000 })

  try {
    const { cookie, csrfToken } = await authenticate(ui)
    const authHeaders = {
      Origin: `http://127.0.0.1:${ui.port}`,
      Cookie: cookie,
      'X-RCM-CSRF': csrfToken,
    }

    // 1. Missing unsandboxed consent -> 400
    const noConsent = await apiRequest(ui.port, {
      method: 'POST',
      path: '/api/v1/connections/start',
      headers: authHeaders,
      body: {
        provider: 'auto',
        repos: 'octocat/hello-world',
        securityMode: 'full-access',
        consentPublicAccess: true,
        consentUnsandboxed: false,
      },
    })
    assert.equal(noConsent.status, 400)

    // 2. Open SSE stream and start real Quick Connect session
    const ssePromise = new Promise<string>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: ui.port,
          path: '/api/v1/events',
          headers: { Host: `127.0.0.1:${ui.port}`, Cookie: cookie },
        },
        (res) => {
          let buf = ''
          const timer = setTimeout(() => {
            req.destroy()
            reject(new Error(`Timed out waiting for SSE ready/succeeded. Got:\n${buf}`))
          }, 5000)
          res.on('data', (chunk) => {
            buf += chunk.toString('utf8')
            if (buf.includes('"status":"succeeded"') && buf.includes('"stage":"ready"')) {
              clearTimeout(timer)
              req.destroy()
              resolve(buf)
            }
          })
        },
      )
      req.on('error', (err) => {
        if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(err)
      })
      req.end()
    })

    const startRes = await apiRequest(ui.port, {
      method: 'POST',
      path: '/api/v1/connections/start',
      headers: authHeaders,
      body: {
        provider: 'cloudflare-quick',
        repos: 'octocat/hello-world',
        securityMode: 'sandboxed',
        clientPreset: 'gemini',
        consentPublicAccess: true,
      },
    })
    assert.equal(startRes.status, 202, `expected 202, got ${startRes.status}: ${startRes.body}`)
    const started = JSON.parse(startRes.body) as OperationDto
    assert.equal(started.mode, 'real')
    assert.equal(started.operation.status, 'running')

    const sseBuf = await ssePromise
    assert.match(sseBuf, /starting-gate/)
    assert.match(sseBuf, /starting-tunnel/)
    assert.match(sseBuf, /preflight/)
    assert.match(sseBuf, /"stage":"ready"/)
    assert.equal(sseBuf.includes(testGithubToken), false)

    // 3. Status shows live tunnel + historic (not fresh) prior OAuth timestamp
    const statusBeforeRes = await apiRequest(ui.port, { path: '/api/v1/status', headers: { Cookie: cookie } })
    assert.equal(statusBeforeRes.status, 200)
    const statusBefore = JSON.parse(statusBeforeRes.body) as {
      tunnel: string
      handshake: string
      endpoint: { url: string | null }
      milestones: { isHistorical: boolean; oauthAuthorizedFresh?: boolean }
    }
    assert.equal(statusBefore.tunnel, 'ready')
    assert.equal(statusBefore.endpoint.url, 'https://real-test-tunnel.trycloudflare.com')
    assert.equal(statusBefore.handshake, 'historical')
    assert.equal(statusBefore.milestones.isHistorical, true)
    assert.equal(statusBefore.milestones.oauthAuthorizedFresh, false)
    assert.equal(statusBeforeRes.body.includes(testGithubToken), false)

    // 4. Advance telemetry with fresh timestamps (>= sessionStarted) and verify status updates
    const freshTs = new Date(nowMs + 5000).toISOString()
    telemetryState = {
      oauth_authorized_at: freshTs,
      mcp_initialized_at: freshTs,
      tools_listed_at: freshTs,
      last_seen_at: freshTs,
      last_provider: 'native',
      last_client_name: 'Gemini',
    }
    await new Promise((r) => setTimeout(r, 60))
    const statusFreshRes = await apiRequest(ui.port, { path: '/api/v1/status', headers: { Cookie: cookie } })
    const statusFresh = JSON.parse(statusFreshRes.body) as {
      handshake: string
      milestones: { isHistorical: boolean; toolsListedFresh?: boolean }
    }
    assert.equal(statusFresh.handshake, 'tools-listed')
    assert.equal(statusFresh.milestones.isHistorical, false)
    assert.equal(statusFresh.milestones.toolsListedFresh, true)

    // 5. Clients lists active Quick Connect client (no secret) and revealSecret returns it with Cache-Control: no-store
    const clientsRes = await apiRequest(ui.port, { path: '/api/v1/clients', headers: { Cookie: cookie } })
    assert.equal(clientsRes.status, 200)
    const clientsData = JSON.parse(clientsRes.body) as { clients: Array<{ clientId: string; hasRevealableSecret: boolean }> }
    assert.ok(clientsData.clients.length >= 1)
    const activeClient = clientsData.clients[0]!
    assert.equal(activeClient.hasRevealableSecret, true)

    const revealRes = await apiRequest(ui.port, {
      method: 'POST',
      path: `/api/v1/clients/${encodeURIComponent(activeClient.clientId)}/reveal`,
      headers: authHeaders,
      body: {},
    })
    assert.equal(revealRes.status, 200)
    assert.equal(revealRes.headers['cache-control'], 'no-store')
    const revealed = JSON.parse(revealRes.body) as { clientId: string; clientSecret: string; demo: boolean }
    assert.equal(revealed.clientId, activeClient.clientId)
    assert.ok(revealed.clientSecret.length >= 16)
    assert.equal(revealed.demo, false)
    // Verify secret never leaked into status, clients, or SSE stream
    assert.equal(statusFreshRes.body.includes(revealed.clientSecret), false)
    assert.equal(clientsRes.body.includes(revealed.clientSecret), false)
    assert.equal(sseBuf.includes(revealed.clientSecret), false)

    // 6. Stop requires confirm: true, then stops cleanly and releases active.lock
    const stopNoConfirm = await apiRequest(ui.port, {
      method: 'POST',
      path: '/api/v1/connections/stop',
      headers: authHeaders,
      body: { confirm: false },
    })
    assert.equal(stopNoConfirm.status, 400)

    const stopRes = await apiRequest(ui.port, {
      method: 'POST',
      path: '/api/v1/connections/stop',
      headers: authHeaders,
      body: { confirm: true },
    })
    assert.equal(stopRes.status, 200)
    const stoppedOp = JSON.parse(stopRes.body) as OperationDto
    assert.equal(stoppedOp.operation.status, 'succeeded')
    assert.equal(gateClosed, true)
    assert.equal(tunnelClosed, true)
    assert.equal(serverClosed, true)

    // active.lock must be released
    await assert.rejects(() => fs.stat(path.join(quickBaseDir, 'active.lock')), /ENOENT/)
  } finally {
    await ui.close()
  }

  // 7. Verify cancel of in-flight start aborts controller and releases active.lock
  const cancelAdapter = createRealUiAdapter(layout, {
    platform: 'linux',
    quickBaseDir,
    sessionHooks: makeHooks({ hangTunnel: true }),
    fetchHealthFn: async () => ({ health: null, status: null, error: 'offline', rawBody: '' }),
    resolveGithubTokenFn: async () => ({ token: testGithubToken, source: 'environment' }),
  })
  const ui2 = await startUiServer({ layout, adapter: cancelAdapter })
  try {
    const { cookie, csrfToken } = await authenticate(ui2)
    const authHeaders = {
      Origin: `http://127.0.0.1:${ui2.port}`,
      Cookie: cookie,
      'X-RCM-CSRF': csrfToken,
    }
    const startRes = await apiRequest(ui2.port, {
      method: 'POST',
      path: '/api/v1/connections/start',
      headers: authHeaders,
      body: {
        provider: 'cloudflare-quick',
        repos: 'octocat/hello-world',
        securityMode: 'sandboxed',
        consentPublicAccess: true,
      },
    })
    assert.equal(startRes.status, 202)
    const started = JSON.parse(startRes.body) as OperationDto
    await new Promise((r) => setTimeout(r, 30))

    const cancelRes = await apiRequest(ui2.port, {
      method: 'POST',
      path: `/api/v1/operations/${started.operation.id}/cancel`,
      headers: authHeaders,
      body: {},
    })
    assert.equal(cancelRes.status, 200)
    const cancelled = JSON.parse(cancelRes.body) as OperationDto
    assert.equal(cancelled.operation.status, 'cancelled')
    await assert.rejects(() => fs.stat(path.join(quickBaseDir, 'active.lock')), /ENOENT/)
  } finally {
    await ui2.close()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('fixture mode runs cancellable simulated start/stop with SSE events and zero host side effects', async () => {
  const { root, layout } = await makeTempLayout('rcm-ui-api-fixture-flow-')
  const adapter = createFixtureUiAdapter({ platform: 'linux', stepDelayMs: 30 })
  const ui = await startUiServer({ layout, adapter, sseHeartbeatMs: 500 })
  try {
    const { cookie, csrfToken } = await authenticate(ui)

    // Open SSE stream briefly to verify event delivery
    const sseReceived = new Promise<string>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: ui.port,
          path: '/api/v1/events',
          headers: { Host: `127.0.0.1:${ui.port}`, Cookie: cookie },
        },
        (res) => {
          assert.equal(res.statusCode, 200)
          assert.match(String(res.headers['content-type'] ?? ''), /text\/event-stream/)
          let buf = ''
          res.on('data', (chunk) => {
            buf += chunk.toString('utf8')
            if (buf.includes('event: ready')) {
              req.destroy()
              resolve(buf)
            }
          })
        },
      )
      req.on('error', (err) => {
        if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(err)
      })
      req.end()
    })
    const sseChunk = await sseReceived
    assert.match(sseChunk, /event: ready/)

    // Start simulated fixture operation and cancel it
    const startRes = await apiRequest(ui.port, {
      method: 'POST',
      path: '/api/v1/connections/start',
      headers: {
        Origin: `http://127.0.0.1:${ui.port}`,
        Cookie: cookie,
        'X-RCM-CSRF': csrfToken,
      },
      body: {
        provider: 'auto',
        repos: 'octocat/hello-world',
        securityMode: 'sandboxed',
        consentPublicAccess: true,
        confirmRebind: true,
      },
    })
    assert.equal(startRes.status, 202)
    const started = JSON.parse(startRes.body) as OperationDto
    assert.equal(started.operation.status, 'running')

    const cancelRes = await apiRequest(ui.port, {
      method: 'POST',
      path: `/api/v1/operations/${started.operation.id}/cancel`,
      headers: {
        Origin: `http://127.0.0.1:${ui.port}`,
        Cookie: cookie,
        'X-RCM-CSRF': csrfToken,
      },
      body: {},
    })
    assert.equal(cancelRes.status, 200)
    const cancelled = JSON.parse(cancelRes.body) as OperationDto
    assert.equal(cancelled.operation.status, 'cancelled')

    // Zero host side effects: nothing created in layout etc/var
    const entries = await fs.readdir(root)
    assert.deepEqual(entries, [])
  } finally {
    await ui.close()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('CLI rcm ui startup plan respects root / --no-open / non-root interactive rules', () => {
  assert.equal(validateUiPort(undefined), 0)
  assert.equal(validateUiPort(0), 0)
  assert.equal(validateUiPort(8787), 8787)
  assert.throws(() => validateUiPort(80), /1024/)

  // Non-root interactive: opens browser with #token fragment, does NOT print token in URL
  const interactive = planUiStartup({
    port: 4321,
    bootstrapToken: 'secret-tok',
    mode: 'real',
    noOpen: false,
    runningAsRoot: false,
    isInteractive: true,
  })
  assert.equal(interactive.shouldOpenBrowser, true)
  assert.equal(interactive.browserUrl, 'http://127.0.0.1:4321/#token=secret-tok')
  assert.equal(interactive.lines.join('\n').includes('secret-tok'), false)

  // Root mode: NEVER opens browser, prints URL without token and prints token separately + SSH hint
  const rootPlan = planUiStartup({
    port: 4321,
    bootstrapToken: 'secret-tok',
    mode: 'real',
    noOpen: false,
    runningAsRoot: true,
    isInteractive: true,
  })
  assert.equal(rootPlan.shouldOpenBrowser, false)
  assert.equal(rootPlan.browserUrl, null)
  assert.ok(rootPlan.lines.includes('URL: http://127.0.0.1:4321/'))
  assert.ok(rootPlan.lines.some((l) => l.includes('One-time unlock token: secret-tok')))
  assert.ok(rootPlan.lines.some((l) => l.includes('ssh -L 4321:127.0.0.1:4321')))

  // --no-open mode: NEVER opens browser
  const noOpenPlan = planUiStartup({
    port: 4321,
    bootstrapToken: 'secret-tok',
    mode: 'fixture',
    noOpen: true,
    runningAsRoot: false,
    isInteractive: true,
  })
  assert.equal(noOpenPlan.shouldOpenBrowser, false)
  assert.ok(noOpenPlan.lines.includes('URL: http://127.0.0.1:4321/'))
  assert.ok(noOpenPlan.lines.some((l) => l.includes('FIXTURE DEMO MODE')))
})
