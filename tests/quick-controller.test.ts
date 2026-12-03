import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { listManualClients } from '../src/auth/client-registry.js'
import type { ClientConnectionTelemetry } from '../src/auth/connection-telemetry.js'
import type { PublicEndpointVerification } from '../src/cli/https-setup.js'
import {
  evaluateQuickTelemetry,
  QuickSessionController,
  resolveQuickProfileRoot,
  takeQuickLock,
  type QuickServerHandle,
  type QuickSessionEvent,
  type QuickSessionSecretReveal,
  type QuickSessionStateSnapshot,
} from '../src/cli/quick-controller.js'
import { takeQuickLock as cliTakeQuickLock } from '../src/cli/quick.js'
import type { QuickTunnel } from '../src/cli/quick-tunnel.js'

function fakeVerification(origin: string, ok = true): PublicEndpointVerification {
  return {
    origin,
    ok,
    reachable: ok,
    tlsValid: ok,
    health: null,
    checks: [
      {
        id: 'healthz',
        label: 'Health check (/healthz)',
        ok,
        status: ok ? 'pass' : 'fail',
        httpStatus: ok ? 200 : 503,
        detail: ok ? 'OK (fixture)' : 'Failed (fixture)',
      },
    ],
    summary: ok ? `Public endpoint verified (${origin})` : `Endpoint ${origin} failed`,
    nextSteps: [],
  }
}

function makeFakeTunnel(originValue: string, hooks?: { onClose?: () => void }): {
  tunnel: QuickTunnel
  triggerExit: (code?: number) => void
} {
  let resolveExit!: (val: { code: number | null; signal: string | null }) => void
  const exited = new Promise<{ code: number | null; signal: string | null }>(resolve => {
    resolveExit = resolve
  })
  let closed = false
  const tunnel: QuickTunnel = {
    origin: Promise.resolve(originValue),
    exited,
    async close() {
      if (closed) return
      closed = true
      hooks?.onClose?.()
      resolveExit({ code: 0, signal: 'SIGTERM' })
    },
  }
  return {
    tunnel,
    triggerExit(code = 1) {
      if (!closed) {
        closed = true
        resolveExit({ code, signal: null })
      }
    },
  }
}

function makeFakeServer(options?: {
  getClientStatus?: (clientId: string) => Promise<ClientConnectionTelemetry | null>
  onClose?: () => void
}): QuickServerHandle {
  return {
    port: 43210,
    telemetry: {
      getClientStatus: options?.getClientStatus ?? (async () => null),
    },
    async close() {
      options?.onClose?.()
    },
  }
}

test('QuickSessionController lifecycle, monotonic operationId, stop/abort cleanup and lock release', { skip: process.platform === 'win32' }, async (t) => {
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-ctrl-life-'))
  await fs.chmod(baseDir, 0o700)
  t.after(() => fs.rm(baseDir, { recursive: true, force: true }))

  const events: QuickSessionEvent[] = []
  const states: QuickSessionStateSnapshot[] = []
  const controller = new QuickSessionController({
    onEvent: e => events.push(e),
    onStateChange: s => states.push(s),
  })

  let tunnelClosed = false
  let serverClosed = false
  let createdSessionDir = ''

  const handle1 = await controller.start({
    provider: 'cloudflare-quick',
    clientPreset: 'gemini',
    repos: ['octo/repo'],
    githubToken: 'ghp_fixture_lifecycle_token_001',
    fullAccess: true,
    baseDir,
    sessionHooks: {
      isRoot: () => false,
      startProvider: async (opts) => {
        createdSessionDir = opts.sessionDir
        return makeFakeTunnel('https://life-1.trycloudflare.com', { onClose: () => { tunnelClosed = true } }).tunnel
      },
      startServer: async () => makeFakeServer({ onClose: () => { serverClosed = true } }),
      verifyPublicEndpoint: async (origin) => fakeVerification(origin, true),
      checkGateSession: async () => true,
      telemetryPollMs: 50,
    },
  })

  assert.ok(handle1.operationId > 0)
  assert.equal(controller.running, true)
  assert.equal(controller.getState().stage, 'ready')
  assert.equal(controller.getState().origin, 'https://life-1.trycloudflare.com')
  assert.equal(controller.getState().mcpUrl, 'https://life-1.trycloudflare.com/mcp')

  const profileRoot = resolveQuickProfileRoot(baseDir, 'gemini', 'cloudflare-quick')
  await fs.stat(path.join(profileRoot, 'active.lock'))
  await fs.stat(createdSessionDir)

  // Starting a second session on the same running controller is rejected without disturbing the active one.
  await assert.rejects(
    controller.start({
      provider: 'cloudflare-quick',
      repos: ['octo/repo'],
      githubToken: 'ghp_fixture_lifecycle_token_001',
      fullAccess: true,
      baseDir,
      sessionHooks: { isRoot: () => false },
    }),
    /already running/,
  )

  await handle1.stop()
  const outcome1 = await handle1.done
  assert.equal(outcome1.reason, 'stopped')
  assert.equal(outcome1.operationId, handle1.operationId)
  assert.equal(controller.running, false)
  assert.equal(controller.getState().stage, 'stopped')
  assert.equal(tunnelClosed, true)
  assert.equal(serverClosed, true)
  await assert.rejects(fs.stat(path.join(profileRoot, 'active.lock')), { code: 'ENOENT' })
  await assert.rejects(fs.stat(createdSessionDir), { code: 'ENOENT' })

  const stageSequence = events.map(e => e.type)
  for (const required of ['starting-gate', 'starting-tunnel', 'preflight', 'ready', 'stopping', 'stopped'] as const) {
    assert.ok(stageSequence.includes(required), `expected event type ${required} in ${JSON.stringify(stageSequence)}`)
  }
  assert.ok(states.some(s => s.stage === 'ready' && s.active === true))
  assert.equal(states[states.length - 1]!.stage, 'stopped')

  // Second run on the same controller increments operationId monotonically and cleans up via abort().
  const handle2 = await controller.start({
    provider: 'cloudflare-quick',
    clientPreset: 'gemini',
    repos: ['octo/repo'],
    githubToken: 'ghp_fixture_lifecycle_token_002',
    fullAccess: true,
    baseDir,
    sessionHooks: {
      isRoot: () => false,
      startProvider: async () => makeFakeTunnel('https://life-2.trycloudflare.com').tunnel,
      startServer: async () => makeFakeServer(),
      verifyPublicEndpoint: async (origin) => fakeVerification(origin, true),
      checkGateSession: async () => true,
      telemetryPollMs: 50,
    },
  })
  assert.ok(handle2.operationId > handle1.operationId)
  await handle1.abort()
  assert.equal(controller.running, true)
  await assert.rejects(handle1.revealSecret(), /not available/)
  await controller.abort()
  const outcome2 = await handle2.done
  assert.equal(outcome2.reason, 'stopped')
  await assert.rejects(fs.stat(path.join(profileRoot, 'active.lock')), { code: 'ENOENT' })
})

test('active.lock contention is shared between CLI takeQuickLock and QuickSessionController', { skip: process.platform === 'win32' }, async (t) => {
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-ctrl-lock-'))
  await fs.chmod(baseDir, 0o700)
  t.after(() => fs.rm(baseDir, { recursive: true, force: true }))

  const profileRoot = resolveQuickProfileRoot(baseDir, 'gemini', 'cloudflare-quick')
  // CLI acquires lock first; controller must fail with lock contention and leave CLI lock untouched.
  const cliRelease = await cliTakeQuickLock(profileRoot)
  const controllerA = new QuickSessionController()
  await assert.rejects(
    controllerA.start({
      provider: 'cloudflare-quick',
      repos: ['octo/repo'],
      githubToken: 'ghp_lock_test_token',
      fullAccess: true,
      baseDir,
      sessionHooks: {
        isRoot: () => false,
        startProvider: async () => makeFakeTunnel('https://lock-a.trycloudflare.com').tunnel,
        startServer: async () => makeFakeServer(),
        verifyPublicEndpoint: async (origin) => fakeVerification(origin, true),
        checkGateSession: async () => true,
      },
    }),
    /active or was interrupted/,
  )
  // CLI lock file must still exist after controllerA failed.
  await fs.stat(path.join(profileRoot, 'active.lock'))
  await cliRelease()

  // Now controllerA starts; both CLI takeQuickLock and controllerB must be rejected while controllerA is active.
  const handleA = await controllerA.start({
    provider: 'cloudflare-quick',
    repos: ['octo/repo'],
    githubToken: 'ghp_lock_test_token',
    fullAccess: true,
    baseDir,
    sessionHooks: {
      isRoot: () => false,
      startProvider: async () => makeFakeTunnel('https://lock-a.trycloudflare.com').tunnel,
      startServer: async () => makeFakeServer(),
      verifyPublicEndpoint: async (origin) => fakeVerification(origin, true),
      checkGateSession: async () => true,
      telemetryPollMs: 50,
    },
  })

  await assert.rejects(cliTakeQuickLock(profileRoot), /active or was interrupted/)
  await assert.rejects(takeQuickLock(profileRoot), /active or was interrupted/)

  const controllerB = new QuickSessionController()
  await assert.rejects(
    controllerB.start({
      provider: 'cloudflare-quick',
      repos: ['octo/repo'],
      githubToken: 'ghp_lock_test_token',
      fullAccess: true,
      baseDir,
      sessionHooks: {
        isRoot: () => false,
        startProvider: async () => makeFakeTunnel('https://lock-b.trycloudflare.com').tunnel,
        startServer: async () => makeFakeServer(),
        verifyPublicEndpoint: async (origin) => fakeVerification(origin, true),
        checkGateSession: async () => true,
      },
    }),
    /active or was interrupted/,
  )

  await handleA.stop()
  await handleA.done

  // Once controllerA stops, CLI lock succeeds again.
  const releaseAfter = await cliTakeQuickLock(profileRoot)
  await releaseAfter()
})

test('stable provider rejects origin mismatch without explicit rebind: true and preserves credentials', { skip: process.platform === 'win32' }, async (t) => {
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-ctrl-stable-'))
  await fs.chmod(baseDir, 0o700)
  t.after(() => fs.rm(baseDir, { recursive: true, force: true }))

  const controller = new QuickSessionController()
  const runStable = (origin: string, rebind: boolean, repos = ['octo/repo']) => controller.start({
    provider: 'ngrok',
    clientPreset: 'gemini',
    repos,
    githubToken: 'ghp_stable_test_token',
    ngrokToken: 'ngrok_stable_test_token',
    fullAccess: true,
    rebind,
    baseDir,
    sessionHooks: {
      isRoot: () => false,
      startProvider: async () => makeFakeTunnel(origin).tunnel,
      startServer: async () => makeFakeServer(),
      verifyPublicEndpoint: async (url) => fakeVerification(url, true),
      checkGateSession: async () => true,
      telemetryPollMs: 50,
    },
  })

  // Initial stable binding
  const first = await runStable('https://stable-one.ngrok-free.dev', false)
  const firstClientId = first.state.clientId!
  const firstSecret = await first.revealSecret()
  assert.equal(first.state.reusedBinding, false)
  await first.stop()
  await first.done

  const profileRoot = resolveQuickProfileRoot(baseDir, 'gemini', 'ngrok')
  const registryDir = path.join(profileRoot, 'etc', 'clients')
  const originalClients = await listManualClients(registryDir)
  assert.equal(originalClients.length, 1)

  // Same origin without rebind reuses credentials
  const sameOrigin = await runStable('https://stable-one.ngrok-free.dev', false)
  assert.equal(sameOrigin.state.reusedBinding, true)
  assert.equal(sameOrigin.state.clientId, firstClientId)
  assert.equal(await sameOrigin.revealSecret(), firstSecret)
  await sameOrigin.stop()
  await sameOrigin.done

  // Changed origin without rebind MUST reject and leave registry & lock clean
  await assert.rejects(
    runStable('https://stable-two.ngrok-free.dev', false),
    /origin or callback changed/,
  )
  assert.equal(controller.getState().stage, 'error')
  assert.equal(controller.running, false)
  await assert.rejects(fs.stat(path.join(profileRoot, 'active.lock')), { code: 'ENOENT' })
  assert.deepEqual(await listManualClients(registryDir), originalClients)

  await assert.rejects(runStable('https://stable-one.ngrok-free.dev', false, ['*']), /access policy changed/)
  assert.deepEqual(await listManualClients(registryDir), originalClients)

  // Explicit rebind: true succeeds, rotates secret, and keeps same clientId
  const rebound = await runStable('https://stable-two.ngrok-free.dev', true)
  assert.equal(rebound.state.reusedBinding, false)
  assert.equal(rebound.state.clientId, firstClientId)
  assert.notEqual(await rebound.revealSecret(), firstSecret)
  await rebound.stop()
  await rebound.done
})

test('telemetry distinguishes fresh session milestones (>= sessionStarted) from historic timestamps', { skip: process.platform === 'win32' }, async (t) => {
  const sessionStart = 1_700_000_000_000
  const historicTs = new Date(sessionStart - 60_000).toISOString()
  const freshTs = new Date(sessionStart + 5_000).toISOString()

  // Pure unit checks for evaluateQuickTelemetry
  const allHistoricNew = evaluateQuickTelemetry({
    client_id: 'client-1',
    oauth_authorized_at: historicTs,
    mcp_initialized_at: historicTs,
    tools_listed_at: historicTs,
    last_seen_at: historicTs,
    last_provider: 'native',
    last_client_name: 'Gemini',
  }, sessionStart, false)
  assert.equal(allHistoricNew.oauthAuthorized.historic, true)
  assert.equal(allHistoricNew.oauthAuthorized.fresh, false)
  assert.equal(allHistoricNew.mcpInitialized.historic, true)
  assert.equal(allHistoricNew.toolsListed.historic, true)
  assert.equal(allHistoricNew.hasHistoricActivity, true)
  assert.equal(allHistoricNew.connected, false)
  assert.equal(allHistoricNew.freshHandshakeComplete, false)

  // Even on a reused stable binding, historic MCP timestamps must NEVER fake connected=true
  const allHistoricReused = evaluateQuickTelemetry({
    client_id: 'client-1',
    oauth_authorized_at: historicTs,
    mcp_initialized_at: historicTs,
    tools_listed_at: historicTs,
    last_seen_at: historicTs,
    last_provider: 'native',
    last_client_name: 'Gemini',
  }, sessionStart, true)
  assert.equal(allHistoricReused.connected, false)
  assert.equal(allHistoricReused.hasHistoricActivity, true)

  // Reused binding with historic OAuth + fresh MCP initialize & tools/list -> connected=true, freshHandshakeComplete=false
  const reusedFreshMcp = evaluateQuickTelemetry({
    client_id: 'client-1',
    oauth_authorized_at: historicTs,
    mcp_initialized_at: freshTs,
    tools_listed_at: freshTs,
    last_seen_at: freshTs,
    last_provider: 'native',
    last_client_name: 'Gemini',
  }, sessionStart, true)
  assert.equal(reusedFreshMcp.connected, true)
  assert.equal(reusedFreshMcp.freshHandshakeComplete, false)
  assert.equal(reusedFreshMcp.oauthAuthorized.historic, true)
  assert.equal(reusedFreshMcp.mcpInitialized.fresh, true)
  assert.equal(reusedFreshMcp.toolsListed.fresh, true)

  // Live controller polling transitions from historic -> fresh
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-ctrl-tel-'))
  await fs.chmod(baseDir, 0o700)
  t.after(() => fs.rm(baseDir, { recursive: true, force: true }))

  let pollCount = 0
  const telemetryEvents: QuickSessionEvent[] = []
  const controller = new QuickSessionController({
    onEvent: e => { if (e.type === 'telemetry') telemetryEvents.push(e) },
  })

  const handle = await controller.start({
    provider: 'cloudflare-quick',
    repos: ['octo/repo'],
    githubToken: 'ghp_telemetry_token',
    fullAccess: true,
    baseDir,
    sessionHooks: {
      isRoot: () => false,
      now: () => sessionStart,
      startProvider: async () => makeFakeTunnel('https://tel-1.trycloudflare.com').tunnel,
      startServer: async () => makeFakeServer({
        getClientStatus: async (clientId) => {
          pollCount++
          if (pollCount === 1) {
            return {
              client_id: clientId,
              oauth_authorized_at: historicTs,
              mcp_initialized_at: historicTs,
              tools_listed_at: historicTs,
              last_seen_at: historicTs,
              last_provider: 'native',
              last_client_name: 'Gemini',
            }
          }
          return {
            client_id: clientId,
            oauth_authorized_at: freshTs,
            mcp_initialized_at: freshTs,
            tools_listed_at: freshTs,
            last_seen_at: freshTs,
            last_provider: 'native',
            last_client_name: 'Gemini',
          }
        },
      }),
      verifyPublicEndpoint: async (origin) => fakeVerification(origin, true),
      checkGateSession: async () => true,
      telemetryPollMs: 25,
    },
  })

  // Wait briefly for at least two telemetry polls
  for (let i = 0; i < 40 && !controller.getState().telemetry.connected; i++) {
    await new Promise(resolve => setTimeout(resolve, 20))
  }

  assert.ok(telemetryEvents.length >= 2, `expected >=2 telemetry events, got ${telemetryEvents.length}`)
  assert.equal(telemetryEvents[0]!.telemetry?.connected, false)
  assert.equal(telemetryEvents[0]!.telemetry?.hasHistoricActivity, true)
  assert.equal(controller.getState().telemetry.connected, true)
  assert.equal(controller.getState().telemetry.freshHandshakeComplete, true)
  assert.equal(controller.getState().telemetry.oauthAuthorized.fresh, true)
  assert.equal(controller.getState().telemetry.mcpInitialized.fresh, true)
  assert.equal(controller.getState().telemetry.toolsListed.fresh, true)

  await handle.stop()
  await handle.done
})

test('zero secret leakage in state snapshots and events (including error paths)', { skip: process.platform === 'win32' }, async (t) => {
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-ctrl-sec-'))
  await fs.chmod(baseDir, 0o700)
  t.after(() => fs.rm(baseDir, { recursive: true, force: true }))

  const ghSecret = 'ghp_SUPER_SECRET_GITHUB_TOKEN_987654321'
  const ngrokSecret = 'ngrok_SUPER_SECRET_AUTHTOKEN_123456789'
  const adminSecret = 'admin_SUPER_SECRET_PASSWORD_555555555'
  const prevAdmin = process.env.OAUTH_ADMIN_PASSWORD
  process.env.OAUTH_ADMIN_PASSWORD = adminSecret
  t.after(() => {
    if (prevAdmin === undefined) delete process.env.OAUTH_ADMIN_PASSWORD
    else process.env.OAUTH_ADMIN_PASSWORD = prevAdmin
  })

  const snapshots: QuickSessionStateSnapshot[] = []
  const events: QuickSessionEvent[] = []
  let revealed: QuickSessionSecretReveal | undefined

  const controller = new QuickSessionController({
    onStateChange: s => snapshots.push(s),
    onEvent: e => events.push(e),
    onSecretReady: s => { revealed = s },
  })

  const handle = await controller.start({
    provider: 'ngrok',
    clientPreset: 'claude',
    repos: ['octo/repo'],
    githubToken: ghSecret,
    ngrokToken: ngrokSecret,
    fullAccess: true,
    baseDir,
    sessionHooks: {
      isRoot: () => false,
      startProvider: async () => makeFakeTunnel('https://sec-check.ngrok-free.dev').tunnel,
      startServer: async () => makeFakeServer(),
      verifyPublicEndpoint: async (origin) => fakeVerification(origin, true),
      checkGateSession: async () => true,
      telemetryPollMs: 50,
    },
  })

  assert.ok(revealed, 'onSecretReady callback should fire')
  const clientSecret = await revealed!.readClientSecret()
  assert.ok(clientSecret.length >= 16)
  assert.equal(await handle.revealSecret(), clientSecret)

  await handle.stop()
  await handle.done

  // Also trigger an error whose raw message echoes all secrets to confirm redaction.
  await assert.rejects(
    controller.start({
      provider: 'ngrok',
      clientPreset: 'claude',
      repos: ['octo/repo'],
      githubToken: ghSecret,
      ngrokToken: ngrokSecret,
      fullAccess: true,
      baseDir,
      sessionHooks: {
        isRoot: () => false,
        startProvider: async () => {
          throw new Error(`Provider boom with ${ghSecret} and ${ngrokSecret} and ${adminSecret}`)
        },
      },
    }),
  )

  const serializedAll = JSON.stringify({
    snapshots,
    events,
    finalState: controller.getState(),
  })
  for (const [label, secret] of [
    ['client_secret', clientSecret],
    ['githubToken', ghSecret],
    ['ngrokToken', ngrokSecret],
    ['OAUTH_ADMIN_PASSWORD', adminSecret],
  ] as const) {
    assert.equal(serializedAll.includes(secret), false, `${label} leaked into snapshots/events!`)
  }
  assert.ok(controller.getState().error?.message.includes('[REDACTED]'))
})


test('observer failures and a pending private handoff do not prevent stop', { skip: process.platform === 'win32', timeout: 5000 }, async t => {
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-ctrl-observer-'))
  t.after(() => fs.rm(baseDir, { recursive: true, force: true }))
  let closed = 0
  const controller = new QuickSessionController({
    onEvent() { throw new Error('observer failed') },
    onStateChange() { throw new Error('observer failed') },
    onSecretReady: async () => { await new Promise<void>(() => {}) },
  })
  const handle = await controller.start({
    provider: 'cloudflare-quick', repos: 'demo/demo', githubToken: 'fixture-only', fullAccess: true, baseDir,
    sessionHooks: {
      isRoot: () => false,
      startProvider: async () => makeFakeTunnel('https://handoff.trycloudflare.com').tunnel,
      startServer: async () => makeFakeServer({ onClose: () => { closed++ } }),
      verifyPublicEndpoint: async url => fakeVerification(url), checkGateSession: async () => true,
    },
  })
  await handle.stop()
  assert.equal((await handle.done).reason, 'stopped')
  assert.equal(closed, 1)
  await (await takeQuickLock(baseDir))()
})
