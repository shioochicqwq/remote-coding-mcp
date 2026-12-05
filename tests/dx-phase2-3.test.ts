import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { listRegisteredClients } from '../src/cli/client.js'
import { applyConfigSection } from '../src/cli/config-cmd.js'
import { connectGemini } from '../src/cli/connect.js'
import { renderDoctorReport, type DoctorReport } from '../src/cli/doctor.js'
import { layoutFromFlags } from '../src/cli/flags.js'
import {
  applyConfigureHttpsStep,
  detectCaddyImportDir,
  runConfigureHttpsStep,
  verifyPublicEndpoint,
} from '../src/cli/https-setup.js'
import { MAIN_USAGE } from '../src/cli/index.js'
import { readEnvFile } from '../src/cli/layout.js'
import { makeCheck, type Output, type PromptChoice, type RunResult } from '../src/cli/util.js'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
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

function makeTempLayout(envOverrides: Record<string, string> = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rcm-dx-p23-'))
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
    CUSTOM_OPERATOR_SETTING: 'keep-me',
    ...envOverrides,
  }
  const envText = Object.entries(envValues).map(([k, v]) => `${k}=${v}`).join('\n') + '\n'
  fs.writeFileSync(layout.envFile, envText, { mode: 0o600 })
  fs.writeFileSync(layout.githubTokenFile, 'ghp_test_token_123456\n', { mode: 0o600 })
  return { base, layout }
}

function runRcmCli(args: string[], layout: ReturnType<typeof layoutFromFlags>) {
  return spawnSync(process.execPath, [rcmBin, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      RCM_PREFIX: layout.prefix,
      RCM_ETC: layout.etc,
      RCM_VAR: layout.varRoot,
    },
  })
}

// ---------------------------------------------------------------------------
// 1. verifyPublicEndpoint against real local HTTP test servers
// ---------------------------------------------------------------------------

test('verifyPublicEndpoint validates /healthz, exact OAuth origin, and unauthorized POST /mcp 401', async () => {
  let metadataOrigin = ''
  const server = http.createServer((req, res) => {
    const url = req.url ?? '/'
    if (req.method === 'GET' && url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        ok: true,
        service: 'remote-coding-mcp',
        version: '0.3.0-test',
        deployment_profile: 'isolated',
        exec_backend: 'sandbox',
        auth_mode: 'oauth21',
      }))
      return
    }
    if (req.method === 'GET' && url === '/.well-known/oauth-protected-resource') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        resource: `${metadataOrigin}/mcp`,
        authorization_servers: [metadataOrigin],
      }))
      return
    }
    if (req.method === 'GET' && url === '/.well-known/oauth-authorization-server') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        issuer: metadataOrigin,
        authorization_endpoint: `${metadataOrigin}/oauth/authorize`,
        token_endpoint: `${metadataOrigin}/oauth/token`,
      }))
      return
    }
    if (req.method === 'POST' && url === '/mcp') {
      res.writeHead(401, {
        'Content-Type': 'application/json',
        'WWW-Authenticate': `Bearer resource_metadata="${metadataOrigin}/.well-known/oauth-protected-resource"`,
      })
      res.end(JSON.stringify({ error: 'unauthorized' }))
      return
    }
    res.writeHead(404).end()
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const origin = `http://127.0.0.1:${addr.port}`

  try {
    metadataOrigin = origin
    const result = await verifyPublicEndpoint(origin, { timeoutMs: 3000 })
    assert.equal(result.ok, true)
    assert.equal(result.reachable, true)
    assert.equal(result.health?.service, 'remote-coding-mcp')
    assert.equal(result.checks.length, 4)
    assert.ok(result.checks.every((c) => c.ok))
    assert.equal(result.nextSteps.length, 0)

    metadataOrigin = 'https://old.example.test'
    const stale = await verifyPublicEndpoint(origin, { timeoutMs: 3000 })
    assert.equal(stale.ok, false)
    assert.deepEqual(stale.checks.filter(check => !check.ok).map(check => check.id),
      ['oauth-protected-resource', 'oauth-authorization-server', 'mcp-unauthorized'])
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('verifyPublicEndpoint reports specific failures and preserves recovery hints when proxy blocks /mcp or discovery', async () => {
  const server = http.createServer((req, res) => {
    const url = req.url ?? '/'
    if (req.method === 'GET' && url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, service: 'remote-coding-mcp', version: '0.3.0-test' }))
      return
    }
    if (req.method === 'GET' && url === '/.well-known/oauth-protected-resource') {
      res.writeHead(404).end('not found')
      return
    }
    if (req.method === 'GET' && url === '/.well-known/oauth-authorization-server') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        authorization_endpoint: 'http://127.0.0.1/oauth/authorize',
        token_endpoint: 'http://127.0.0.1/oauth/token',
      }))
      return
    }
    if (req.method === 'POST' && url === '/mcp') {
      // Simulate Cloudflare Access / JS challenge blocking /mcp with 403
      res.writeHead(403, { 'Content-Type': 'text/html' }).end('<html>Just a moment...</html>')
      return
    }
    res.writeHead(404).end()
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const origin = `http://127.0.0.1:${addr.port}`

  try {
    const result = await verifyPublicEndpoint(origin, { timeoutMs: 3000 })
    assert.equal(result.ok, false)
    assert.equal(result.reachable, true)
    const pr = result.checks.find((c) => c.id === 'oauth-protected-resource')
    const mcp = result.checks.find((c) => c.id === 'mcp-unauthorized')
    assert.equal(pr?.ok, false)
    assert.equal(mcp?.ok, false)
    assert.match(mcp?.hint ?? '', /Cloudflare Access|JS challenge/i)
    assert.ok(result.nextSteps.some((s) => s.includes('rcm doctor')))
    assert.ok(result.nextSteps.some((s) => s.includes('rcm config')))
    assert.ok(result.nextSteps.some((s) => s.includes('rcm connect')))
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('Caddy import detection never modifies main Caddyfile and rolls back failed caddy validate', async () => {
  const { base, layout } = makeTempLayout()
  try {
    const caddyDir = path.join(base, 'caddy')
    const sitesDir = path.join(caddyDir, 'sites-enabled')
    fs.mkdirSync(caddyDir, { mode: 0o755 })
    fs.mkdirSync(sitesDir, { mode: 0o755 })
    const caddyfile = path.join(caddyDir, 'Caddyfile')
    const originalCaddyfile = `# main\nimport ${sitesDir}/*.caddy\n`
    fs.writeFileSync(caddyfile, originalCaddyfile, { encoding: 'utf8', mode: 0o644 })

    assert.equal(detectCaddyImportDir(caddyfile), sitesDir)

    const { output } = createMemoryOutput()
    const prompter = {
      async choose<T extends string>(_q: string, _c: readonly PromptChoice<T>[]): Promise<T> {
        return 'caddy' as T
      },
      async ask(_q: string): Promise<string> {
        return 'mcp.test.example'
      },
      async askYesNo(): Promise<boolean> {
        return true
      },
    }

    const fakeRun = async (cmd: string, args: readonly string[]): Promise<RunResult> => {
      if (cmd === '/usr/bin/caddy' && args[0] === 'validate') {
        return { code: 1, stdout: '', stderr: 'syntax error in snippet', timedOut: false }
      }
      return { code: 0, stdout: 'active\n', stderr: '', timedOut: false }
    }

    const plan = await runConfigureHttpsStep({
      layout,
      port: 3101,
      prompter,
      output,
      isDarwin: false,
      caddyfilePath: caddyfile,
      whichFn: (cmd) => (cmd === 'caddy' ? '/usr/bin/caddy' : null),
      runFn: fakeRun as typeof import('../src/cli/util.js').run,
    })

    assert.equal(plan.publicUrl, 'https://mcp.test.example')
    const snippet = path.join(sitesDir, 'remote-coding-mcp.caddy')
    assert.equal(fs.existsSync(snippet), false, 'collection must not change proxy files')
    const res = await applyConfigureHttpsStep(plan, { output })
    assert.equal(res.status, 'failed')
    assert.equal(res.applied, false)
    assert.equal(res.snippetPath, null)
    if (res.status === 'failed') assert.match(res.error, /caddy validate failed/i)
    assert.equal(fs.readFileSync(caddyfile, 'utf8'), originalCaddyfile)
    assert.equal(fs.existsSync(snippet), false, 'failed candidate must be removed')
    assert.equal(fs.existsSync(path.join(layout.etc, 'caddy-remote-coding-mcp.caddy')), false)
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 2. rcm connect: idempotent reuse, missing secret honesty & rotation, --runtime
// ---------------------------------------------------------------------------

test('connectGemini is idempotent, honest when secret is missing, supports confirmed rotation, and validates --runtime', async () => {
  const { base, layout } = makeTempLayout({
    ENABLED_RUNTIME_PROVIDERS: 'native,pi',
    PI_INSTALL_PATH: '/opt/pi',
  })
  try {
    const { output } = createMemoryOutput()
    const fakeHealth = async () => ({ health: null, status: null, error: 'offline', rawBody: '' })

    // 1. First connect creates a Gemini client and one 0600 credential file
    const first = await connectGemini({ layout, output, fetchHealthFn: fakeHealth })
    assert.equal(first.status, 'created')
    assert.equal(first.mcpUrl, 'https://mcp.example.com/mcp')
    assert.ok(first.secretFile && fs.existsSync(first.secretFile))
    assert.equal(fs.statSync(first.secretFile).mode & 0o777, 0o600)
    assert.deepEqual(fs.readdirSync(layout.clientSecretsDir), [path.basename(first.secretFile)])

    // 2. Second connect reuses the existing Gemini client without duplicates
    const second = await connectGemini({ layout, output, runtime: 'pi', fetchHealthFn: fakeHealth })
    assert.equal(second.status, 'reused')
    assert.equal(second.clientId, first.clientId)
    assert.equal(second.mcpUrl, 'https://mcp.example.com/mcp/pi')
    assert.equal((await listRegisteredClients(layout)).length, 1)

    // 3. Disabled runtime is rejected clearly (never silently fabricated)
    await assert.rejects(
      () => connectGemini({ layout, output, runtime: 'codex', fetchHealthFn: fakeHealth }),
      /not enabled/i,
    )

    // 4. Delete secret file -> honest reporting, never pretends to export a lost secret
    const originalSecretFile = fs.readFileSync(first.secretFile)
    fs.rmSync(first.secretFile, { force: true })
    const missing = await connectGemini({ layout, output, assumeYes: true, fetchHealthFn: fakeHealth })
    assert.equal(missing.status, 'existing-secret-missing')
    assert.equal(missing.clientId, first.clientId)
    assert.equal(missing.secretFile, null)
    assert.equal((await listRegisteredClients(layout)).length, 1)

    // 5. Rotation requires an explicit operation and confirmation.
    const rotation = { layout, output, rotate: true, fetchHealthFn: fakeHealth }
    await assert.rejects(() => connectGemini(rotation), /not confirmed/)
    const occupied = path.join(layout.clientSecretsDir, 'already-used.json')
    fs.writeFileSync(occupied, '{}', { mode: 0o600 })
    const registryFile = path.join(layout.clientsDir, `${first.clientId}.json`)
    const original = fs.readFileSync(registryFile, 'utf8')
    await assert.rejects(() => connectGemini({ ...rotation, assumeYes: true, outFile: occupied }), /Rotating OAuth credentials failed/)
    assert.equal(fs.readFileSync(registryFile, 'utf8'), original)
    assert.equal(fs.readFileSync(occupied, 'utf8'), '{}')

    fs.writeFileSync(first.secretFile, originalSecretFile, { mode: 0o600 })
    const redirectUri = 'https://gemini.example.test/exact-callback'
    const rotated = await connectGemini({ ...rotation, redirectUri, prompter: { async askYesNo() { return true } } })
    assert.equal(rotated.status, 'rotated')
    assert.equal(rotated.clientId, first.clientId)
    assert.equal(rotated.redirectUri, redirectUri)
    assert.ok(rotated.secretFile && fs.existsSync(rotated.secretFile))
    const again = await connectGemini({ layout, output, fetchHealthFn: fakeHealth })
    assert.equal(again.secretFile, rotated.secretFile)
    assert.equal(again.redirectUri, redirectUri)
    assert.equal((await listRegisteredClients(layout)).length, 1)
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 3. rcm config: partial update preserves unrelated settings
// ---------------------------------------------------------------------------

test('applyConfigSection updates only the selected setting without overwriting other env keys', async () => {
  const { base, layout } = makeTempLayout()
  try {
    const { output } = createMemoryOutput()
    const prompter = {
      async ask(): Promise<string> {
        return 'acme/app,acme/infra'
      },
      async askSecret(): Promise<string> { return '' },
      async askYesNo(): Promise<boolean> { return false },
      async choose<T extends string>(_q: string, c: readonly PromptChoice<T>[]): Promise<T> {
        return c[0]!.value
      },
    }

    const res = await applyConfigSection('repos', {
      layout,
      prompter,
      output,
      whichFn: () => null,
    })
    assert.equal(res.changed, true)

    const updated = readEnvFile(layout.envFile)
    assert.equal(updated.ALLOWED_REPOS, 'acme/app,acme/infra')
    assert.equal(updated.PUBLIC_BASE_URL, 'https://mcp.example.com')
    assert.equal(updated.PORT, '39199')
    assert.equal(updated.CUSTOM_OPERATOR_SETTING, 'keep-me')
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 4. rcm status: honest state labels & --json backward compatibility
// ---------------------------------------------------------------------------

test('rcm status displays honest Gemini/Endpoint states and preserves --json compatibility', async () => {
  const { base, layout } = makeTempLayout()
  try {
    // Register a Gemini client first
    const { output } = createMemoryOutput()
    const created = await connectGemini({
      layout,
      output,
      fetchHealthFn: async () => ({ health: null, status: null, error: 'offline', rawBody: '' }),
    })

    const textRes = runRcmCli(['status'], layout)
    assert.equal(textRes.status, 0, textRes.stderr)
    assert.match(textRes.stdout, /Version:/)
    assert.match(textRes.stdout, /Service:/)
    assert.match(textRes.stdout, /Endpoint:.*Configured/)
    assert.match(textRes.stdout, /GitHub:.*Configured/)
    assert.match(textRes.stdout, /Runtime:.*native/)
    assert.match(textRes.stdout, /Isolation:.*bubblewrap sandbox/)
    assert.match(textRes.stdout, new RegExp(`Gemini:.*Registered \\(${created.clientId}, waiting for Gemini connection\\)`))
    assert.match(textRes.stdout, /Workspaces:/)
    // Never speculatively claim "Connected"
    assert.doesNotMatch(textRes.stdout, /Gemini:.*\bConnected\b/i)

    const jsonRes = runRcmCli(['status', '--json'], layout)
    assert.equal(jsonRes.status, 0, jsonRes.stderr)
    const parsed = JSON.parse(jsonRes.stdout) as Record<string, unknown>
    assert.equal(parsed.public_url, 'https://mcp.example.com')
    assert.equal(parsed.isolation, 'bubblewrap sandbox')
    assert.equal(parsed.full_access, false)
    assert.ok(parsed.unit && typeof parsed.unit === 'object')
    assert.ok(parsed.listen && typeof parsed.listen === 'object')
    assert.ok(Array.isArray(parsed.storage))
    assert.equal((parsed.gemini as { status?: string }).status, 'registered')
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 5. rcm doctor rendering & rcm --help task-based grouping
// ---------------------------------------------------------------------------

test('renderDoctorReport prints Reason, Impact and Next step for failures and warnings', () => {
  const { output, lines } = createMemoryOutput()
  const report: DoctorReport = {
    ok: false,
    version: '0.3.0-test',
    checks: [
      makeCheck('runtime', 'runtime versions', 'PASS', 'Node v22.0.0; Git 2.43.0'),
      makeCheck('public-url', 'public URL TLS and reachability', 'FAIL', 'GET /healthz returned HTTP 502', 'Verify reverse proxy upstream 127.0.0.1:3101.'),
    ],
  }
  renderDoctorReport(report, output)
  const joined = lines.join('\n')
  assert.match(joined, /\[PASS\] runtime versions: Node v22\.0\.0/)
  assert.match(joined, /\[FAIL\] public URL TLS and reachability/)
  assert.match(joined, /Reason:\s+GET \/healthz returned HTTP 502/)
  assert.match(joined, /Impact:/)
  assert.match(joined, /Next step:\s+Verify reverse proxy upstream/)
  assert.match(joined, /doctor FAILED: 2 checks, 1 failed, 0 warnings/)
})

test('rcm --help groups commands into Getting started, Operations, and Advanced & low-level', () => {
  assert.match(MAIN_USAGE, /Getting started:/)
  assert.match(MAIN_USAGE, /Operations:/)
  assert.match(MAIN_USAGE, /Advanced & low-level commands:/)
  for (const cmd of ['setup', 'connect', 'status', 'doctor', 'config', 'runtime', 'logs', 'update', 'uninstall', 'client', 'workspace', 'proxy', 'dev', 'start|stop|restart']) {
    assert.ok(MAIN_USAGE.includes(cmd), `MAIN_USAGE should include "${cmd}"`)
  }
  assert.doesNotMatch(MAIN_USAGE, /^\s+model\b/m, 'removed model command must not be advertised')
})
