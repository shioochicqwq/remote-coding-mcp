import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { resolveLayout } from '../src/cli/layout.js'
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

test('platform feature gating blocks Windows native OAuth and requires consent for unsandboxed full-access', async () => {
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
    assert.equal(caps.supportsNativeOAuth, false)
    assert.ok(caps.providers.every((p) => p.availability === 'unavailable'))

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
    assert.equal(plan.valid, false)
    assert.ok(plan.warnings.some((w) => w.code === 'windows-native-oauth-blocked' && w.severity === 'block'))
  } finally {
    await ui.close()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('real mode returns honest 501 unavailable for pending PR #23 start/stop (never fakes green)', async () => {
  const { root, layout } = await makeTempLayout('rcm-ui-api-real501-')
  const realAdapter = createRealUiAdapter(layout, {
    platform: 'linux',
    fetchHealthFn: async () => ({ health: null, status: null, error: 'offline', rawBody: '' }),
  })
  const ui = await startUiServer({ layout, adapter: realAdapter })
  try {
    const { cookie, csrfToken } = await authenticate(ui)

    // Missing unsandboxed consent -> 400
    const noConsent = await apiRequest(ui.port, {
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
        securityMode: 'full-access',
        consentPublicAccess: true,
        consentUnsandboxed: false,
      },
    })
    assert.equal(noConsent.status, 400)

    // With consent -> honest 501 unavailable in real mode
    const startReal = await apiRequest(ui.port, {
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
      },
    })
    assert.equal(startReal.status, 501)
    assert.match(startReal.body, /PR #23|unavailable/i)

    const stopReal = await apiRequest(ui.port, {
      method: 'POST',
      path: '/api/v1/connections/stop',
      headers: {
        Origin: `http://127.0.0.1:${ui.port}`,
        Cookie: cookie,
        'X-RCM-CSRF': csrfToken,
      },
      body: { confirm: true },
    })
    assert.equal(stopReal.status, 501)
  } finally {
    await ui.close()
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
