import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { ConnectionTelemetryStore } from '../src/auth/connection-telemetry.js'
import { readClientSecretValue } from '../src/cli/client.js'
import {
  connectGemini,
  fetchLocalConnectionStatus,
  renderConnectSummary,
  waitForGeminiConnection,
} from '../src/cli/connect.js'
import { detectPackageManager, installCommandFor } from '../src/cli/deps.js'
import { layoutFromFlags } from '../src/cli/flags.js'
import { checkDnsResolution, runConfigureHttpsStep } from '../src/cli/https-setup.js'
import type { MultiSelectOption, PromptReadable } from '../src/cli/prompts.js'
import { checkServiceUserAccess } from '../src/cli/runtime.js'
import {
  SETUP_STEP_TITLES,
  fetchAccessibleGithubRepos,
  runConnectGithubStep,
  runGhAuthLoginAsUser,
  runSelectRuntimeStep,
  runtimeEnvOverrides,
} from '../src/cli/setup-steps.js'
import type { Output, PromptChoice, RunResult } from '../src/cli/util.js'
import type { RuntimeProbe } from '../src/runtime/provider.js'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const installerPath = path.join(repoRoot, 'scripts', 'install.sh')
const rcmBin = path.join(repoRoot, 'bin', 'rcm.mjs')

function createMemoryOutput(): { output: Output; lines: string[]; warns: string[]; errors: string[] } {
  const lines: string[] = []
  const warns: string[] = []
  const errors: string[] = []
  const output: Output = {
    json: false,
    line(text = '') { lines.push(text) },
    note(text: string) { lines.push(text) },
    warn(text: string) { warns.push(text) },
    error(text: string) { errors.push(text) },
    jsonOut() {},
  }
  return { output, lines, warns, errors }
}

function makeTempLayout(t: TestContext, envOverrides: Record<string, string> = {}) {
  const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'rcm-p2-test-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const layout = layoutFromFlags({
    prefix: path.join(base, 'opt'),
    etc: path.join(base, 'etc'),
    var: path.join(base, 'var'),
  })
  fs.mkdirSync(layout.etc, { recursive: true, mode: 0o700 })
  fs.mkdirSync(layout.clientsDir, { recursive: true, mode: 0o750 })
  fs.mkdirSync(layout.clientSecretsDir, { recursive: true, mode: 0o700 })
  fs.mkdirSync(layout.dataDir, { recursive: true, mode: 0o700 })
  fs.mkdirSync(layout.workspaceDir, { recursive: true, mode: 0o700 })

  const envValues: Record<string, string> = {
    DEPLOYMENT_PROFILE: 'isolated',
    EXEC_BACKEND: 'sandbox',
    AUTH_MODE: 'oauth21',
    HOST: '127.0.0.1',
    PORT: '39199',
    PUBLIC_BASE_URL: 'https://mcp.example.com',
    OAUTH_CLIENT_REGISTRY: layout.clientsDir,
    ALLOWED_REPOS: 'acme/app',
    DATA_DIR: layout.dataDir,
    WORKSPACE_DIR: layout.workspaceDir,
    ...envOverrides,
  }
  fs.writeFileSync(
    layout.envFile,
    `${Object.entries(envValues).map(([k, v]) => `${k}=${v}`).join('\n')}\n`,
    { mode: 0o600 },
  )
  return { base, layout }
}

class FakeTtyInput extends EventEmitter {
  isTTY = true
  isRaw = false
  rawCalls: boolean[] = []
  setRawMode(mode: boolean) {
    this.isRaw = mode
    this.rawCalls.push(mode)
  }
  resume() { return this }
  pause() { return this }
  send(data: string) {
    this.emit('data', Buffer.from(data, 'utf8'))
  }
}

// ---------------------------------------------------------------------------
// Step 1: Deps, package manager detection & install.sh syntax/retry helpers
// ---------------------------------------------------------------------------

test('Phase 2 Step 1: detectPackageManager, gh install hints, and install.sh retry/pkg helpers', () => {
  assert.equal(SETUP_STEP_TITLES.length, 6)
  assert.equal(detectPackageManager({ platform: 'linux', osReleaseText: 'ID=ubuntu\n' }), 'apt')
  assert.equal(detectPackageManager({ platform: 'linux', osReleaseText: 'ID=fedora\n' }), 'dnf')
  assert.equal(detectPackageManager({ platform: 'linux', osReleaseText: 'ID=arch\n' }), 'pacman')
  assert.equal(detectPackageManager({ platform: 'linux', osReleaseText: 'ID=alpine\n' }), 'apk')
  assert.equal(detectPackageManager({ platform: 'darwin' }), 'brew')
  assert.equal(detectPackageManager({ platform: 'win32' }), 'winget')
  assert.match(installCommandFor('gh', { platform: 'linux', osReleaseText: 'ID=ubuntu\n' }), /apt-get install -y gh/)
  assert.match(installCommandFor('gh', { platform: 'linux', osReleaseText: 'ID=arch\n' }), /pacman -S --needed github-cli/)

  const bashCheck = spawnSync('bash', ['-n', installerPath], { encoding: 'utf8' })
  assert.equal(bashCheck.status, 0, bashCheck.stderr)
  const shCheck = spawnSync('sh', ['-n', installerPath], { encoding: 'utf8' })
  assert.equal(shCheck.status, 0, shCheck.stderr)
  const script = fs.readFileSync(installerPath, 'utf8')
  assert.match(script, /detect_pkg_manager/)
  assert.match(script, /prompt_retry_action/)
  assert.match(script, /--no-wait/)
})

// ---------------------------------------------------------------------------
// Step 2: SUDO_USER gh login, PAT scopes, and multiSelect repo selection
// ---------------------------------------------------------------------------

test('Phase 2 Step 2: runGhAuthLoginAsUser runs under SUDO_USER and refuses bare root', async () => {
  const denied = await runGhAuthLoginAsUser({
    sudoUser: null,
    isRootFn: () => true,
    ghPath: '/usr/bin/gh',
    runuserPath: '/usr/sbin/runuser',
    runFn: async () => assert.fail('must not run gh auth login as root'),
  })
  assert.equal(denied.ok, false)
  assert.match(denied.reason ?? '', /root/i)

  const calls: Array<{ cmd: string; args: readonly string[] }> = []
  const ok = await runGhAuthLoginAsUser({
    sudoUser: 'alice',
    isRootFn: () => true,
    lookupUserFn: () => ({ name: 'alice', uid: 1000, gid: 1000 }),
    ghPath: '/usr/bin/gh',
    runuserPath: '/usr/sbin/runuser',
    runFn: async (cmd, args): Promise<RunResult> => {
      calls.push({ cmd, args })
      return { code: 0, stdout: '', stderr: '', timedOut: false }
    },
  })
  assert.equal(ok.ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.cmd, '/usr/sbin/runuser')
  assert.deepEqual(calls[0]?.args, ['--pty', '-u', 'alice', '--', '/usr/bin/gh', 'auth', 'login'])
})

test('Phase 2 Step 2: runConnectGithubStep supports gh login under SUDO_USER and interactive repo multiSelect', async (t) => {
  const { layout } = makeTempLayout(t)
  const { output, lines } = createMemoryOutput()
  let loginUserSeen: string | null = null
  const chooseAnswers = ['gh', 'select-repos']
  const yesNoAnswers = [true] // confirm running gh auth login as SUDO_USER

  const prompter = {
    async choose<T extends string>(_q: string, _choices: readonly PromptChoice<T>[]): Promise<T> {
      return chooseAnswers.shift() as T
    },
    async askYesNo(): Promise<boolean> {
      return yesNoAnswers.shift() ?? false
    },
    async askSecret(): Promise<string> {
      return assert.fail('unexpected secret prompt')
    },
    async ask(): Promise<string> {
      return assert.fail('unexpected manual ask')
    },
    async multiSelect<T extends string>(_q: string, opts: readonly MultiSelectOption<T>[]): Promise<T[]> {
      assert.deepEqual(opts.map((o) => o.value), ['alice/api', 'alice/web'])
      return ['alice/web' as T]
    },
  }

  const result = await runConnectGithubStep({
    layout,
    prompter,
    output,
    isRootFn: () => true,
    discovery: {
      explicitFile: null,
      stored: null,
      envToken: null,
      ghAvailable: true,
      ghCurrent: { available: true, loggedIn: false, token: null, asUser: null },
      ghSudoUser: { available: true, loggedIn: false, token: null, asUser: 'alice' },
      sudoUser: 'alice',
    },
    runGhLoginFn: async (opts) => {
      loginUserSeen = opts.sudoUser
      return { ok: true }
    },
    probeGhFn: async (opts) => {
      assert.equal(opts?.asUser, 'alice')
      return { available: true, loggedIn: true, token: 'gho_logged_in_alice', asUser: 'alice' }
    },
    verifyToken: async () => ({ status: 'valid', login: 'alice' }),
    fetchRepos: async () => ({ ok: true, repos: ['alice/api', 'alice/web'] }),
  })

  assert.equal(loginUserSeen, 'alice')
  assert.equal(result.token, 'gho_logged_in_alice')
  assert.equal(result.source, 'gh')
  assert.deepEqual(result.repos, ['alice/web'])
  assert.ok(lines.some((l) => /Repository scope: alice\/web/.test(l)))
})

test('Phase 2 Step 2: fetchAccessibleGithubRepos parses GitHub API repo list', async () => {
  const res = await fetchAccessibleGithubRepos('tok', {
    httpRequestFn: async () => ({
      status: 200,
      headers: {},
      body: JSON.stringify([{ full_name: 'octo/one' }, { full_name: 'octo/two' }]),
    }),
  })
  assert.equal(res.ok, true)
  assert.deepEqual(res.repos, ['octo/one', 'octo/two'])
})

// ---------------------------------------------------------------------------
// Step 3: Harness multi-select, service-user permissions, default select & sandbox consent
// ---------------------------------------------------------------------------

test('Phase 2 Step 3: checkServiceUserAccess rejects /root paths and non-world-readable files', async (t) => {
  const rootPath = await checkServiceUserAccess('/root/.local/bin/codex', {
    isRootFn: () => false,
  })
  assert.equal(rootPath.accessible, false)
  assert.match(rootPath.reason ?? '', /\/root/)

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcm-perm-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.chmodSync(dir, 0o755)
  const privateFile = path.join(dir, 'codex-private')
  fs.writeFileSync(privateFile, '#!/bin/sh\n', { mode: 0o700 })
  const privCheck = await checkServiceUserAccess(privateFile, { isRootFn: () => false })
  assert.equal(privCheck.accessible, false)

  const publicFile = path.join(dir, 'codex-public')
  fs.writeFileSync(publicFile, '#!/bin/sh\n', { mode: 0o755 })
  const pubCheck = await checkServiceUserAccess(publicFile, { isRootFn: () => false })
  assert.equal(pubCheck.accessible, true)
})

test('Phase 2 Step 3: multiSelect harnesses pre-checks detected, locks Native, requires explicit sandbox consent, and prompts Default runtime', async () => {
  const { output, warns } = createMemoryOutput()
  const probes: RuntimeProbe[] = [
    {
      id: 'native', available: true, status: 'ready', version: '0.3.0', installPath: null,
      supportedModes: ['compatible', 'native'], isolationModes: ['sandbox', 'full-access', 'development'], warnings: [],
    },
    {
      id: 'pi', available: true, status: 'ready', version: '1.2.3', installPath: '/opt/pi',
      supportedModes: ['native'], isolationModes: ['development', 'full-access'], warnings: [],
    },
    {
      id: 'codex', available: true, status: 'ready', version: '0.9.0', installPath: '/usr/local/bin/codex',
      supportedModes: ['native'], isolationModes: ['development', 'full-access'], warnings: [],
    },
    {
      id: 'dsh', available: false, status: 'unavailable', version: null, installPath: null,
      supportedModes: ['native'], isolationModes: ['development', 'full-access'], warnings: [],
    },
  ]

  // 1st pass: user keeps Pi+Codex checked, declines sandbox consent -> loops back.
  // 2nd pass: user confirms sandbox consent -> picks Pi as Default runtime.
  const multiCalls: Array<readonly MultiSelectOption<string>[]> = []
  const yesNoAnswers = [false, true]
  const defaultPicks = ['pi']

  const prompter = {
    async multiSelect<T extends string>(_q: string, opts: readonly MultiSelectOption<T>[]): Promise<T[]> {
      multiCalls.push(opts)
      return ['native', 'pi', 'codex'] as T[]
    },
    async askYesNo(_q: string, def = false): Promise<boolean> {
      assert.equal(def, false, 'sandbox relaxation consent must default to false')
      return yesNoAnswers.shift() ?? false
    },
    async choose<T extends string>(_q: string, choices: readonly PromptChoice<T>[]): Promise<T> {
      assert.deepEqual(choices.map((c) => c.value), ['native', 'pi', 'codex'])
      return defaultPicks.shift() as T
    },
    async ask(): Promise<string> { return '' },
  }

  const selection = await runSelectRuntimeStep({
    prompter,
    output,
    deploymentProfile: 'isolated',
    execBackend: 'sandbox',
    fullAccess: false,
    probes,
    checkServiceUserAccessFn: async () => ({ accessible: true, reason: null, checkedAsUser: 'remote-coding-mcp' }),
  })

  assert.equal(multiCalls.length, 2)
  const firstOpts = multiCalls[0]!
  assert.equal(firstOpts.find((o) => o.value === 'native')?.locked, true)
  assert.equal(firstOpts.find((o) => o.value === 'pi')?.checked, true)
  assert.equal(firstOpts.find((o) => o.value === 'codex')?.checked, true)
  assert.equal(firstOpts.find((o) => o.value === 'dsh')?.checked, false)

  assert.equal(selection.provider, 'pi')
  assert.equal(selection.switchedToFullAccess, true)
  assert.equal(selection.fullAccess, true)
  assert.deepEqual(selection.enabledProviders, ['native', 'pi', 'codex'])
  assert.ok(warns.some((w) => /bubblewrap sandbox/i.test(w)))

  const envUpdates = runtimeEnvOverrides(selection)
  assert.equal(envUpdates.RUNTIME_PROVIDER, 'pi')
  assert.equal(envUpdates.PI_INSTALL_PATH, '/opt/pi')
  assert.equal(envUpdates.CODEX_INSTALL_PATH, '/usr/local/bin/codex')
  assert.equal(envUpdates.ENABLED_RUNTIME_PROVIDERS, 'native,pi,codex')
})

// ---------------------------------------------------------------------------
// Step 4: Domain-first HTTPS setup & DNS check
// ---------------------------------------------------------------------------

test('Phase 2 Step 4: domain-first HTTPS setup checks DNS, detects Caddy, and recommends it', async (t) => {
  const { base, layout } = makeTempLayout(t)
  const caddyDir = path.join(base, 'caddy')
  const confDir = path.join(caddyDir, 'conf.d')
  fs.mkdirSync(confDir, { recursive: true })
  const caddyfile = path.join(caddyDir, 'Caddyfile')
  fs.writeFileSync(caddyfile, `import ${confDir}/*.caddy\n`, 'utf8')

  const dnsOk = await checkDnsResolution('mcp.example.com', {
    dnsLookupFn: async () => [{ address: '203.0.113.10' }],
  })
  assert.equal(dnsOk.resolved, true)
  assert.deepEqual(dnsOk.addresses, ['203.0.113.10'])

  const { output, lines } = createMemoryOutput()
  const order: string[] = []
  let recommendedDefault: string | undefined

  const prompter = {
    async ask(q: string): Promise<string> {
      order.push(`ask:${q}`)
      return 'mcp.example.com'
    },
    async choose<T extends string>(q: string, _choices: readonly PromptChoice<T>[], def?: T): Promise<T> {
      order.push(`choose:${q}`)
      recommendedDefault = def
      return 'caddy' as T
    },
    async askYesNo(q: string): Promise<boolean> {
      order.push(`confirm:${q}`)
      return true
    },
  }

  const plan = await runConfigureHttpsStep({
    layout,
    port: 3101,
    prompter,
    output,
    isDarwin: false,
    caddyfilePath: caddyfile,
    whichFn: (cmd) => (cmd === 'caddy' ? '/usr/bin/caddy' : null),
    dnsLookupFn: async () => [{ address: '203.0.113.10' }],
  })

  assert.equal(plan.publicUrl, 'https://mcp.example.com')
  assert.equal(recommendedDefault, 'caddy')
  assert.ok(order[0]?.startsWith('ask:Public domain'), 'must ask Public domain first')
  assert.ok(order[1]?.startsWith('choose:'), 'must choose proxy method after domain + DNS')
  assert.ok(lines.some((l) => /DNS record found/.test(l)))
  assert.ok(lines.some((l) => /Existing Caddy installation detected/.test(l)))
})

// ---------------------------------------------------------------------------
// Step 5: Direct TTY credentials display vs secret-free --json
// ---------------------------------------------------------------------------

test('Phase 2 Step 5: renderConnectSummary prints secret directly in interactive TTY while --json remains secret-free', async (t) => {
  const { layout } = makeTempLayout(t)
  const { output, lines } = createMemoryOutput()
  const fakeHealth = async () => ({ health: null, status: null, error: 'offline', rawBody: '' })

  const res = await connectGemini({ layout, output, fetchHealthFn: fakeHealth })
  assert.equal(res.status, 'created')
  assert.ok(res.clientSecret && res.clientSecret.length > 10)
  assert.ok(res.secretFile && readClientSecretValue(res.secretFile, res.clientId) === res.clientSecret)

  renderConnectSummary(res, output, { interactive: true })
  const rendered = lines.join('\n')
  assert.match(rendered, new RegExp(`MCP URL:\\s+https://mcp\\.example\\.com/mcp`))
  assert.match(rendered, new RegExp(`Client ID:\\s+${res.clientId}`))
  assert.match(rendered, new RegExp(`Client Secret:\\s+${res.clientSecret}`))
  assert.match(rendered, /Enter these details in Gemini to connect\./)

  // CLI --json must NEVER emit client_secret
  const jsonRun = spawnSync(process.execPath, [rcmBin, 'connect', '--json'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      RCM_PREFIX: layout.prefix,
      RCM_ETC: layout.etc,
      RCM_VAR: layout.varRoot,
    },
  })
  assert.equal(jsonRun.status, 0, jsonRun.stderr)
  const parsed = JSON.parse(jsonRun.stdout) as Record<string, unknown>
  assert.equal(parsed.client_id, res.clientId)
  assert.equal('client_secret' in parsed, false, 'default --json output must not contain client_secret')
  assert.equal(jsonRun.stdout.includes(res.clientSecret), false)
})

// ---------------------------------------------------------------------------
// Step 6: Live connection telemetry polling & skip support
// ---------------------------------------------------------------------------

test('Phase 2 Step 6: fetchLocalConnectionStatus reads local HTTP endpoint and falls back to telemetry file', async (t) => {
  const { layout } = makeTempLayout(t)
  const clientId = 'rcm_0123456789abcdef01234567'
  const store = new ConnectionTelemetryStore(layout.dataDir)
  await store.recordOAuthAuthorized(clientId)
  await store.recordMcpInitialized({ clientId, provider: 'native' })

  // File fallback when HTTP port is closed
  const fromFile = await fetchLocalConnectionStatus(1, clientId, { dataDir: layout.dataDir })
  assert.equal(fromFile.source, 'file')
  assert.equal(fromFile.oauthAuthorized, true)
  assert.equal(fromFile.mcpInitialized, true)
  assert.equal(fromFile.toolsListed, false)
  assert.equal(fromFile.complete, false)

  // Live HTTP endpoint
  await store.recordToolsListed({ clientId, provider: 'native' })
  const server = http.createServer(async (req, res) => {
    if (req.url?.startsWith('/internal/connection-status')) {
      const snapshot = await store.read()
      const client = snapshot.clients[clientId] ?? null
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, client_id: clientId, handshake_complete: true, client }))
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())))

  const fromHttp = await fetchLocalConnectionStatus(addr.port, clientId, { dataDir: layout.dataDir })
  assert.equal(fromHttp.source, 'http')
  assert.equal(fromHttp.complete, true)
})

test('Phase 2 Step 6: waitForGeminiConnection renders incremental milestones and supports skip key', async (t) => {
  const { layout } = makeTempLayout(t)

  // 1. Progressive completion across 3 polls
  const { output: out1, lines: lines1 } = createMemoryOutput()
  let step = 0
  const completeRes = await waitForGeminiConnection({
    port: 39199,
    clientId: 'rcm_client_1',
    dataDir: layout.dataDir,
    output: out1,
    pollIntervalMs: 25,
    timeoutMs: 2000,
    interactive: false,
    fetchStatusFn: async () => {
      step += 1
      if (step === 1) return { oauthAuthorized: true, mcpInitialized: false, toolsListed: false, complete: false, source: 'http' }
      if (step === 2) return { oauthAuthorized: true, mcpInitialized: true, toolsListed: false, complete: false, source: 'http' }
      return { oauthAuthorized: true, mcpInitialized: true, toolsListed: true, complete: true, source: 'http' }
    },
  })
  assert.equal(completeRes.connected, true)
  assert.equal(completeRes.skipped, false)
  assert.ok(lines1.includes('✓ OAuth authorization completed'))
  assert.ok(lines1.includes('✓ MCP session established'))
  assert.ok(lines1.includes('✓ Coding tools available'))
  assert.ok(lines1.includes("You're connected!"))

  // 2. Skip via 's' key in raw TTY mode restores raw mode and instructs rcm connect
  const { output: out2, lines: lines2 } = createMemoryOutput()
  const fakeInput = new FakeTtyInput()
  setTimeout(() => fakeInput.send('s'), 40)
  const skipRes = await waitForGeminiConnection({
    port: 39199,
    clientId: 'rcm_client_2',
    dataDir: layout.dataDir,
    output: out2,
    pollIntervalMs: 50,
    timeoutMs: 2000,
    interactive: true,
    input: fakeInput as unknown as PromptReadable,
    fetchStatusFn: async () => ({ oauthAuthorized: false, mcpInitialized: false, toolsListed: false, complete: false, source: 'none' }),
  })
  assert.equal(skipRes.connected, false)
  assert.equal(skipRes.skipped, true)
  assert.equal(fakeInput.isRaw, false, 'raw mode must be restored on skip')
  assert.ok(lines2.some((l) => /rcm connect/.test(l)))
})
