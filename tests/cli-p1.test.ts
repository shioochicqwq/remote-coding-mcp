import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkModelBroker, checkRuntimeProvider } from '../src/cli/doctor.js'
import { readEnvFile, resolveLayout } from '../src/cli/layout.js'
import {
  collectModelStatus,
  inspectKeyFile,
  renderModelServiceUnit,
  renderModelSocketUnit,
  validateApiKeyValue,
} from '../src/cli/model.js'
import {
  normalizeDomain,
  renderCaddyConfig,
  renderCloudflaredConfig,
  renderTailscaleCommands,
} from '../src/cli/proxy.js'
import {
  resolveEnabledRuntimeProviders,
  resolveProviderInstallPath,
} from '../src/cli/runtime.js'
import { loadServerEnv, parseHealthBody } from '../src/cli/serverenv.js'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const cliPath = path.join(repoRoot, 'bin', 'rcm.mjs')

let tmpRoot = ''

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rcm-p1-test-'))
})

after(() => {
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true })
})

function rcm(args: string[], extraEnv: NodeJS.ProcessEnv = {}, cwd = repoRoot) {
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    env: { ...process.env, RCM_CLI_ROOT: repoRoot, NO_COLOR: '1', ...extraEnv },
    encoding: 'utf8',
    timeout: 60_000,
  })
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  }
}

function rcmAsync(args: string[], extraEnv: NodeJS.ProcessEnv = {}, cwd = repoRoot) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd,
      env: { ...process.env, RCM_CLI_ROOT: repoRoot, NO_COLOR: '1', ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => { stdout += chunk })
    child.stderr.on('data', (chunk: string) => { stderr += chunk })
    child.on('error', reject)
    child.on('close', (status) => resolve({ status, stdout, stderr }))
  })
}

function createMockPiPackage(dir: string): string {
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: '@mariozechner/pi-coding-agent',
      version: '0.50.0',
      type: 'module',
      main: 'dist/index.js',
    }),
    'utf8',
  )
  fs.writeFileSync(
    path.join(dir, 'dist', 'index.js'),
    [
      'export function createReadTool() { return { name: "read", description: "read", parameters: {}, execute: async () => ({ content: [] }) } }',
      'export function createBashTool() { return { name: "bash", description: "bash", parameters: {}, execute: async () => ({ content: [] }) } }',
    ].join('\n') + '\n',
    'utf8',
  )
  return dir
}

function makeTestEnv(name: string, envContent: string) {
  const base = path.join(tmpRoot, name)
  const etcDir = path.join(base, 'etc')
  const varDir = path.join(base, 'var')
  const optDir = path.join(base, 'opt')
  fs.mkdirSync(etcDir, { recursive: true, mode: 0o700 })
  fs.mkdirSync(varDir, { recursive: true, mode: 0o700 })
  fs.mkdirSync(optDir, { recursive: true, mode: 0o755 })
  const envFile = path.join(etcDir, 'isolated.env')
  fs.writeFileSync(envFile, envContent, { mode: 0o600 })
  const cliEnv: NodeJS.ProcessEnv = {
    RCM_PREFIX: optDir,
    RCM_ETC: etcDir,
    RCM_VAR: varDir,
  }
  const layout = resolveLayout({ prefix: optDir, etc: etcDir, varRoot: varDir }, cliEnv)
  return { base, etcDir, varDir, optDir, envFile, cliEnv, layout }
}

test('runtime helpers: resolveEnabledRuntimeProviders and resolveProviderInstallPath', () => {
  assert.deepEqual(resolveEnabledRuntimeProviders({}), ['native'])
  assert.deepEqual(
    resolveEnabledRuntimeProviders({
      RUNTIME_PROVIDER: 'native',
      ENABLED_RUNTIME_PROVIDERS: 'native, pi, codex, pi',
      DSH_INSTALL_PATH: '/opt/dsh/launch',
    }),
    ['native', 'pi', 'codex', 'dsh'],
  )
  assert.equal(
    resolveProviderInstallPath('pi', { PI_INSTALL_PATH: '/opt/pi', RUNTIME_INSTALL_PATH: '/opt/other' }),
    '/opt/pi',
  )
  assert.equal(
    resolveProviderInstallPath('codex', { RUNTIME_PROVIDER: 'codex', RUNTIME_INSTALL_PATH: '/usr/bin/codex' }),
    '/usr/bin/codex',
  )
  assert.equal(resolveProviderInstallPath('native', { RUNTIME_INSTALL_PATH: '/ignored' }), '')
})

test('runtime CLI: enable enforces --full-access under isolated+sandbox, updates env, status lists all, disable protects default/last', () => {
  const piDir = createMockPiPackage(path.join(tmpRoot, 'mock-pi'))
  const { envFile, cliEnv } = makeTestEnv(
    'runtime-e2e',
    [
      'DEPLOYMENT_PROFILE=isolated',
      'EXEC_BACKEND=sandbox',
      'AUTH_MODE=oauth21',
      'RUNTIME_PROVIDER=native',
      'ENABLED_RUNTIME_PROVIDERS=native',
      'PORT=3101',
    ].join('\n') + '\n',
  )

  // Refuses external runtime in isolated + sandbox without --full-access
  const refused = rcm(['runtime', 'enable', 'pi', '--path', piDir], cliEnv)
  assert.notEqual(refused.status, 0)
  assert.match(refused.stderr, /--full-access/)

  // Enabling with --full-access switches EXEC_BACKEND=local + ALLOW_UNSANDBOXED_EXEC=1 and updates ENABLED_RUNTIME_PROVIDERS + PI_INSTALL_PATH
  const enabled = rcm(['runtime', 'enable', 'pi', '--path', piDir, '--full-access'], cliEnv)
  assert.equal(enabled.status, 0, enabled.stderr)
  assert.match(enabled.stdout, /Enabled runtime "pi"/)
  assert.match(enabled.stdout, /sudo rcm restart/)

  const updatedEnv = readEnvFile(envFile)
  assert.equal(updatedEnv.EXEC_BACKEND, 'local')
  assert.equal(updatedEnv.ALLOW_UNSANDBOXED_EXEC, '1')
  assert.equal(updatedEnv.ENABLED_RUNTIME_PROVIDERS, 'native,pi')
  assert.ok(updatedEnv.PI_INSTALL_PATH && updatedEnv.PI_INSTALL_PATH.includes('mock-pi'))

  // Re-enabling pi deduplicates ENABLED_RUNTIME_PROVIDERS
  const reEnabled = rcm(['runtime', 'enable', 'pi', '--path', piDir, '--json'], cliEnv)
  assert.equal(reEnabled.status, 0, reEnabled.stderr)
  const reEnabledJson = JSON.parse(reEnabled.stdout) as { enabled_providers: string[] }
  assert.deepEqual(reEnabledJson.enabled_providers, ['native', 'pi'])

  // runtime status reports both native and pi
  const statusRes = rcm(['runtime', 'status', '--json'], cliEnv)
  assert.equal(statusRes.status, 0, statusRes.stderr)
  const statusJson = JSON.parse(statusRes.stdout) as {
    provider: string
    enabled_providers: Array<{ id: string; is_default: boolean; matrix_allowed: boolean; probe: { available: boolean } }>
  }
  assert.equal(statusJson.provider, 'native')
  assert.equal(statusJson.enabled_providers.length, 2)
  assert.equal(statusJson.enabled_providers[0].id, 'native')
  assert.equal(statusJson.enabled_providers[0].is_default, true)
  assert.equal(statusJson.enabled_providers[1].id, 'pi')
  assert.equal(statusJson.enabled_providers[1].matrix_allowed, true)
  assert.equal(statusJson.enabled_providers[1].probe.available, true)

  // Cannot disable current default provider
  const disableDefault = rcm(['runtime', 'disable', 'native'], cliEnv)
  assert.notEqual(disableDefault.status, 0)
  assert.match(disableDefault.stderr, /default runtime/)

  // Disable pi succeeds and cleans up ENABLED_RUNTIME_PROVIDERS and PI_INSTALL_PATH
  const disablePi = rcm(['runtime', 'disable', 'pi'], cliEnv)
  assert.equal(disablePi.status, 0, disablePi.stderr)
  const afterDisable = readEnvFile(envFile)
  assert.equal(afterDisable.ENABLED_RUNTIME_PROVIDERS, 'native')
  assert.equal(afterDisable.PI_INSTALL_PATH, undefined)
})

test('doctor: checkRuntimeProvider inspects all ENABLED_RUNTIME_PROVIDERS and fails on broken non-default provider', async () => {
  const piDir = createMockPiPackage(path.join(tmpRoot, 'mock-pi-doc'))
  const okFixture = makeTestEnv(
    'doc-rt-ok',
    [
      'DEPLOYMENT_PROFILE=isolated',
      'EXEC_BACKEND=local',
      'ALLOW_UNSANDBOXED_EXEC=1',
      'RUNTIME_PROVIDER=native',
      'ENABLED_RUNTIME_PROVIDERS=native,pi',
      `PI_INSTALL_PATH=${piDir}`,
    ].join('\n') + '\n',
  )
  const env = loadServerEnv(okFixture.layout)
  const activeCheck = await checkRuntimeProvider(env, true, { isRootFn: () => false })
  assert.equal(activeCheck.status, 'PASS', activeCheck.detail)
  const rootOptions = {
    isRootFn: () => true,
    probeProvider: async (id: string): Promise<never> => assert.fail(`root must not actively probe ${id}`),
  }
  const staticCheck = await checkRuntimeProvider(env, true, rootOptions)
  assert.equal(staticCheck.status, 'WARN', staticCheck.detail)
  assert.match(staticCheck.detail, /enabled=\[native, pi\].*active runtime probe skipped as root/)
  const healthyCheck = await checkRuntimeProvider(env, true, {
    ...rootOptions,
    localHealth: { status: 200, error: null, rawBody: '', health: parseHealthBody(JSON.stringify({
      ok: true, service: 'remote-coding-mcp', deployment_profile: 'isolated', exec_backend: 'local',
      enabled_runtime_providers: ['native', 'pi'],
    })) },
  })
  assert.equal(healthyCheck.status, 'PASS', healthyCheck.detail)
  assert.match(healthyCheck.detail, /reported ready by local service/)

  // Non-default provider under isolated+sandbox must fail matrix check in doctor
  const sandboxFixture = makeTestEnv(
    'doc-rt-sandbox-bad',
    [
      'DEPLOYMENT_PROFILE=isolated',
      'EXEC_BACKEND=sandbox',
      'RUNTIME_PROVIDER=native',
      'ENABLED_RUNTIME_PROVIDERS=native,pi',
      `PI_INSTALL_PATH=${piDir}`,
    ].join('\n') + '\n',
  )
  const sandboxCheck = await checkRuntimeProvider(loadServerEnv(sandboxFixture.layout), false, rootOptions)
  assert.equal(sandboxCheck.status, 'FAIL')
  assert.match(sandboxCheck.detail, /pi:/)

  // Non-default dsh provider with nonexistent launcher path must fail probe in doctor
  const badFixture = makeTestEnv(
    'doc-rt-bad',
    [
      'DEPLOYMENT_PROFILE=isolated',
      'EXEC_BACKEND=local',
      'ALLOW_UNSANDBOXED_EXEC=1',
      'RUNTIME_PROVIDER=native',
      'ENABLED_RUNTIME_PROVIDERS=native,dsh',
      'DSH_INSTALL_PATH=/nonexistent/dsh-launcher-missing',
    ].join('\n') + '\n',
  )
  const badCheck = await checkRuntimeProvider(loadServerEnv(badFixture.layout), true, rootOptions)
  assert.equal(badCheck.status, 'FAIL')
  assert.match(badCheck.detail, /dsh:/)
})

test('model: unit rendering, key validation, status, test probe, and doctor check', async () => {
  assert.equal(validateApiKeyValue('sk-test-1234567890abcdef\n', 'key'), 'sk-test-1234567890abcdef')
  assert.throws(() => validateApiKeyValue('short', 'key'), /16 to 1024/)
  assert.throws(() => validateApiKeyValue('has space in key value 12345', 'key'), /whitespace/)

  const sockUnit = renderModelSocketUnit('/run/custom-models.sock')
  assert.match(sockUnit, /ListenStream=\/run\/custom-models\.sock/)
  assert.match(sockUnit, /SocketMode=0660/)

  const unconfigured = makeTestEnv('model-unconf', 'DEPLOYMENT_PROFILE=isolated\nPORT=3101\n')
  const unconfDoctor = await checkModelBroker(unconfigured.layout, loadServerEnv(unconfigured.layout))
  assert.equal(unconfDoctor.status, 'PASS')
  assert.match(unconfDoctor.detail, /not configured/)

  const svcUnit = renderModelServiceUnit(unconfigured.layout)
  assert.match(svcUnit, /LoadCredential=deepseek-api-key:/)
  assert.match(svcUnit, /LoadCredential=cpa-api-key:/)
  assert.match(svcUnit, /model-broker-main\.js/)

  // Set up a mock Unix socket broker server
  const sockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcm-ms-'))
  const sockPath = path.join(sockDir, 'm.sock')
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/generate') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ text: 'OK' }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>((resolve) => server.listen(sockPath, resolve))

  try {
    const configured = makeTestEnv(
      'model-conf',
      `DEPLOYMENT_PROFILE=isolated\nPORT=3101\nMODEL_BROKER_SOCKET=${sockPath}\n`,
    )
    const deepseekKey = path.join(configured.etcDir, 'model-deepseek-api-key')
    const cpaKey = path.join(configured.etcDir, 'model-cpa-api-key')
    fs.writeFileSync(deepseekKey, 'sk-deepseek-1234567890123456\n', { mode: 0o600 })
    fs.writeFileSync(cpaKey, 'sk-cpa-12345678901234567890\n', { mode: 0o600 })
    fs.chmodSync(deepseekKey, 0o600)
    fs.chmodSync(cpaKey, 0o600)

    assert.equal(inspectKeyFile(deepseekKey).modeOk, true)

    const statusReport = await collectModelStatus(configured.layout)
    assert.equal(statusReport.configured, true)
    assert.equal(statusReport.socket.is_socket, true)
    assert.equal(statusReport.ok, true)

    // rcm model test succeeds against the mock socket (async so in-process server can respond)
    const probeRes = await rcmAsync(['model', 'test', 'deepseek-v4.1-flash', '--json'], configured.cliEnv)
    assert.equal(probeRes.status, 0, probeRes.stderr)
    const probeJson = JSON.parse(probeRes.stdout) as { ok: boolean; model: string; preview: string; elapsed_ms: number }
    assert.equal(probeJson.ok, true)
    assert.equal(probeJson.model, 'deepseek-v4.1-flash')
    assert.equal(probeJson.preview, 'OK')
    assert.equal(typeof probeJson.elapsed_ms, 'number')

    // Wrong key permissions -> doctor FAIL
    fs.chmodSync(deepseekKey, 0o644)
    const badPermCheck = await checkModelBroker(configured.layout, loadServerEnv(configured.layout))
    assert.equal(badPermCheck.status, 'FAIL')
    assert.match(badPermCheck.detail, /expected 0600/)

    // Missing socket -> doctor FAIL
    const missingSock = makeTestEnv(
      'model-missing',
      'DEPLOYMENT_PROFILE=isolated\nPORT=3101\nMODEL_BROKER_SOCKET=/tmp/rcm-nonexistent-model.sock\n',
    )
    const missingCheck = await checkModelBroker(missingSock.layout, loadServerEnv(missingSock.layout))
    assert.equal(missingCheck.status, 'FAIL')
    assert.match(missingCheck.detail, /missing/)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    fs.rmSync(sockDir, { recursive: true, force: true })
  }
})

test('proxy: renders caddy, cloudflared, and tailscale templates and supports --out and isolated.env defaults', () => {
  assert.equal(normalizeDomain('https://MCP.Example.com/'), 'mcp.example.com')

  const caddy = renderCaddyConfig('mcp.example.com', 3101)
  assert.match(caddy, /mcp\.example\.com \{/)
  assert.match(caddy, /reverse_proxy 127\.0\.0\.1:3101/)
  assert.match(caddy, /flush_interval -1/)

  const cf = renderCloudflaredConfig('mcp.example.com', 3101)
  assert.match(cf, /hostname: mcp\.example\.com/)
  assert.match(cf, /service: http:\/\/127\.0\.0\.1:3101/)
  assert.match(cf, /Cloudflare Access/)

  const ts = renderTailscaleCommands(3101, 'box.tailnet.ts.net')
  assert.match(ts, /sudo tailscale serve --bg http:\/\/127\.0\.0\.1:3101/)
  assert.match(ts, /https:\/\/box\.tailnet\.ts\.net\/healthz/)

  // CLI end-to-end reading from isolated.env and writing to --out
  const fixture = makeTestEnv(
    'proxy-e2e',
    'PUBLIC_BASE_URL=https://code.example.org\nPORT=3210\n',
  )
  const caddyOut = path.join(fixture.base, 'Caddyfile')
  const caddyCli = rcm(['proxy', 'init', 'caddy', '--out', caddyOut], fixture.cliEnv)
  assert.equal(caddyCli.status, 0, caddyCli.stderr)
  const caddyWritten = fs.readFileSync(caddyOut, 'utf8')
  assert.match(caddyWritten, /code\.example\.org \{/)
  assert.match(caddyWritten, /reverse_proxy 127\.0\.0\.1:3210/)

  const cfCli = rcm(['proxy', 'init', 'cloudflared'], fixture.cliEnv)
  assert.equal(cfCli.status, 0, cfCli.stderr)
  assert.match(cfCli.stdout, /hostname: code\.example\.org/)
  assert.match(cfCli.stdout, /127\.0\.0\.1:3210/)
  assert.match(cfCli.stderr, /Cloudflare Access/)

  const tsCli = rcm(['proxy', 'init', 'tailscale', '--port', '3333', '--json'], fixture.cliEnv)
  assert.equal(tsCli.status, 0, tsCli.stderr)
  const tsJson = JSON.parse(tsCli.stdout) as { ok: boolean; provider: string; port: number; content: string }
  assert.equal(tsJson.ok, true)
  assert.equal(tsJson.provider, 'tailscale')
  assert.equal(tsJson.port, 3333)
  assert.match(tsJson.content, /tailscale serve --bg http:\/\/127\.0\.0\.1:3333/)
})
