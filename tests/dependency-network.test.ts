import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { loadConfig, type ServerConfig } from '../src/config.js'
import { startDependencyProxy } from '../src/net/dependency-proxy.js'
import {
  isBlockedAddress,
  isListedDependencyHost,
  parseDependencyAllowHosts,
  DEFAULT_DEPENDENCY_ALLOW_HOSTS,
} from '../src/net/host-policy.js'
import { JobManager } from '../src/runtime/job-manager.js'
import { runSandbox } from '../src/runtime/sandbox-runner.js'
import {
  SANDBOX_EGRESS_SOCKET,
  SANDBOX_NET_BRIDGE,
  SANDBOX_NET_LAUNCHER,
  SANDBOX_NODE,
  buildSandboxLaunch,
  dependencyProxyEnv,
} from '../src/runtime/sandbox.js'
import { WorkspaceManager } from '../src/workspace/manager.js'
import { StateStore } from '../src/workspace/store.js'

// `exec` network coverage: policy/validation runs everywhere; the live namespace, npm and Unix
// socket lifecycle tests need bubblewrap. Real registry access is probed and skipped honestly.
const live = { skip: process.env.RCM_TEST_BWRAP !== '1' }
const linuxOnly = { skip: process.platform !== 'linux' }

const OWNER = 'fixture-owner'

interface Fixture {
  root: string
  config: ServerConfig
  store: StateStore
  jobs: JobManager
  workspaceId: string
  checkoutDir: string
}

function fixtureConfig(root: string, overrides: Partial<ServerConfig> = {}): ServerConfig {
  return loadConfig({
    host: '127.0.0.1',
    port: 0,
    publicBaseUrl: 'https://mcp.example.test',
    authMode: 'oauth21',
    oauthAdminPassword: 'fixture-owner-password-not-a-secret',
    deploymentProfile: 'isolated',
    execBackend: 'sandbox',
    githubToken: 'fixture-directory-token',
    githubApiBaseUrl: 'https://api.github.com',
    allowedRepos: ['*'],
    allowProtectedBranchPush: false,
    dataDir: path.join(root, 'control'),
    workspaceDir: path.join(root, 'workspaces'),
    maxConcurrentJobs: 2,
    syncWaitMs: 3000,
    maxJobTimeoutMs: 120_000,
    dependencyAllowHosts: [...DEFAULT_DEPENDENCY_ALLOW_HOSTS],
    ...overrides,
  })
}

/** Isolated profile: the workspace record must satisfy the OAuth-owner binding checks. */
async function isolatedFixture(t: TestContext, overrides: Partial<ServerConfig> = {}): Promise<Fixture> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-depnet-'))
  const config = fixtureConfig(root, overrides)
  const store = new StateStore(config.dataDir)
  const workspaces = new WorkspaceManager(config, store)
  const jobs = new JobManager(config, store, workspaces)
  await store.init()
  await jobs.init()
  const workspaceId = `ws_${'a'.repeat(24)}`
  const checkoutDir = path.join(config.workspaceDir, workspaceId, 'checkout')
  await fs.mkdir(checkoutDir, { recursive: true })
  await store.saveWorkspace({
    id: workspaceId,
    repository: 'demo/dependency-fixture',
    principal: OWNER,
    assignedBranch: 'task/fixture',
    baseCommit: 'fixture-base',
    baseRef: 'main',
    branch: 'task/fixture',
    task: 'dependency network fixture',
    checkoutDir,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  t.after(async () => {
    await jobs.shutdown()
    await fs.rm(root, { recursive: true, force: true })
  })
  return { root, config, store, jobs, workspaceId, checkoutDir }
}

/** Development profile: the only unsandboxed backend, used for cwd validation without bwrap. */
async function localFixture(t: TestContext): Promise<Fixture> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-depnet-local-'))
  const config = fixtureConfig(root, {
    deploymentProfile: 'development',
    execBackend: 'local',
    publicBaseUrl: 'http://127.0.0.1:3100',
    allowedRepos: ['demo/dependency-fixture'],
  })
  const store = new StateStore(config.dataDir)
  const workspaces = new WorkspaceManager(config, store)
  const jobs = new JobManager(config, store, workspaces)
  await store.init()
  await jobs.init()
  const workspaceId = 'ws_local_fixture'
  const checkoutDir = path.join(config.workspaceDir, 'checkout')
  await fs.mkdir(checkoutDir, { recursive: true })
  await store.saveWorkspace({
    id: workspaceId,
    repository: 'demo/dependency-fixture',
    baseCommit: 'fixture-base',
    baseRef: 'main',
    branch: 'task/fixture',
    task: 'local cwd fixture',
    checkoutDir,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  t.after(async () => {
    await jobs.shutdown()
    await fs.rm(root, { recursive: true, force: true })
  })
  return { root, config, store, jobs, workspaceId, checkoutDir }
}

async function exists(target: string): Promise<boolean> {
  return fs.access(target).then(() => true, () => false)
}

/** Sends one raw proxy request over the UNIX socket and returns the response head. */
function proxyRequest(socketPath: string, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let received = ''
    const socket = net.connect({ path: socketPath })
    const timer = setTimeout(() => {
      socket.destroy()
      resolve(received)
    }, 10_000)
    const done = (): void => {
      clearTimeout(timer)
      socket.destroy()
      resolve(received)
    }
    socket.on('connect', () => socket.write(request))
    socket.on('data', (chunk: Buffer) => {
      received += chunk.toString('latin1')
      if (received.includes('\r\n\r\n')) done()
    })
    socket.once('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
  })
}

// ── Allowlist and address policy (runs everywhere) ──────────────────────────

test('dependency allowlist accepts only lowercase registry DNS names', () => {
  assert.deepEqual(parseDependencyAllowHosts(undefined), [...DEFAULT_DEPENDENCY_ALLOW_HOSTS])
  assert.deepEqual(parseDependencyAllowHosts(''), [])
  assert.deepEqual(parseDependencyAllowHosts(' , '), [])
  assert.deepEqual(parseDependencyAllowHosts(' registry.NPMJS.org , pypi.org,pypi.org'), ['registry.npmjs.org', 'pypi.org'])
  for (const invalid of [
    'https://registry.npmjs.org',
    'registry.npmjs.org:443',
    'registry.npmjs.org/registry',
    '*.npmjs.org',
    'registry.npmjs.org.',
    '.npmjs.org',
    'user@registry.npmjs.org',
    '127.0.0.1',
    '::1',
    '[::1]',
    'xn--r8jz45g.com',
    'münchen.example',
    'localhost',
    'registry npmjs org',
  ]) {
    assert.throws(() => parseDependencyAllowHosts(invalid), Error, invalid)
  }
})

test('host matching is exact or label-boundary suffix, never a naive string suffix', () => {
  const allowHosts = ['registry.npmjs.org', 'pypi.org']
  assert.equal(isListedDependencyHost('registry.npmjs.org', allowHosts), true)
  assert.equal(isListedDependencyHost('REGISTRY.NPMJS.ORG', allowHosts), true)
  assert.equal(isListedDependencyHost('cdn.registry.npmjs.org', allowHosts), true)
  assert.equal(isListedDependencyHost('registry.npmjs.org.example', allowHosts), false)
  assert.equal(isListedDependencyHost('evilregistry.npmjs.org', allowHosts), false)
  assert.equal(isListedDependencyHost('example.com', allowHosts), false)
  assert.equal(isListedDependencyHost('1.1.1.1', allowHosts), false)
  assert.equal(isListedDependencyHost('pypi.org:443', allowHosts), false)
})

test('egress targets refuse loopback, private, link-local, CGNAT, ULA and mapped addresses', () => {
  for (const blocked of [
    '127.0.0.1', '127.8.9.10', '0.0.0.0', '10.1.2.3', '172.16.0.1', '192.168.1.1',
    '169.254.169.254', '100.64.0.1', '192.0.2.5', '198.18.0.1', '224.0.0.1', '255.255.255.255',
    '::', '::1', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'fec0::1', 'ff02::1', '2001:db8::1',
    '::ffff:127.0.0.1', '::ffff:169.254.169.254', '64:ff9b::a00:1', 'not-an-address',
  ]) {
    assert.equal(isBlockedAddress(blocked), true, blocked)
  }
  for (const allowed of ['93.184.216.34', '1.1.1.1', '104.16.24.34', '2606:4700::6810:822', '2a04:4e42::223']) {
    assert.equal(isBlockedAddress(allowed), false, allowed)
  }
})

test('sandbox proxy environment points only at the loopback bridge', () => {
  const env = dependencyProxyEnv()
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy',
    'npm_config_proxy', 'npm_config_https_proxy']) {
    assert.equal(env[name], 'http://127.0.0.1:8899', name)
  }
  for (const name of ['NO_PROXY', 'no_proxy', 'npm_config_noproxy']) {
    assert.equal(env[name], '127.0.0.1,localhost', name)
  }
})

// ── Proxy socket policy (no sandbox, no external network) ───────────────────

test('dependency proxy refuses every non-allowlisted target and cleans up its socket', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-depnet-proxy-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const events: string[] = []
  const proxy = await startDependencyProxy({
    jobId: 'job_policy_fixture',
    dataDir: root,
    allowHosts: ['registry.npmjs.org'],
    onEvent: (event) => events.push(`${event.type}:${event.host ?? ''}`),
  })
  t.after(() => proxy.close())

  const egressDir = path.join(root, 'egress')
  assert.equal(proxy.socketPath, path.join(egressDir, 'job_policy_fixture.sock'))
  assert.equal((await fs.stat(egressDir)).mode & 0o777, 0o700)
  const socketStat = await fs.stat(proxy.socketPath)
  assert.equal(socketStat.isSocket(), true)
  assert.equal(socketStat.mode & 0o077, 0)

  const denied = [
    ['CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n', /^HTTP\/1\.1 403/],
    ['CONNECT github.com:443 HTTP/1.1\r\nHost: github.com:443\r\n\r\n', /^HTTP\/1\.1 403/],
    ['CONNECT api.github.com:443 HTTP/1.1\r\n\r\n', /^HTTP\/1\.1 403/],
    ['CONNECT registry.npmjs.org.example:443 HTTP/1.1\r\n\r\n', /^HTTP\/1\.1 403/],
    ['CONNECT evil@registry.npmjs.org:443 HTTP/1.1\r\n\r\n', /^HTTP\/1\.1 400/],
    ['CONNECT 1.1.1.1:443 HTTP/1.1\r\n\r\n', /^HTTP\/1\.1 400/],
    ['CONNECT [2606:4700::6810:822]:443 HTTP/1.1\r\n\r\n', /^HTTP\/1\.1 400/],
    ['CONNECT registry.npmjs.org:80 HTTP/1.1\r\n\r\n', /^HTTP\/1\.1 400/],
    ['GET http://example.com/anything HTTP/1.1\r\nHost: example.com\r\n\r\n', /^HTTP\/1\.1 403/],
    ['GET https://registry.npmjs.org/ HTTP/1.1\r\nHost: registry.npmjs.org\r\n\r\n', /^HTTP\/1\.1 400/],
    ['GET /origin-form HTTP/1.1\r\nHost: registry.npmjs.org\r\n\r\n', /^HTTP\/1\.1 400/],
    ['POST http://registry.npmjs.org/ HTTP/1.1\r\nHost: registry.npmjs.org\r\n\r\n', /^HTTP\/1\.1 405/],
  ] as const
  for (const [request, pattern] of denied) {
    const response = await proxyRequest(proxy.socketPath, request)
    assert.match(response, pattern, request)
  }
  // Diagnostics receive hostnames only, never a request path.
  assert.ok(events.every((event) => !event.includes('/anything')))
  assert.ok(proxy.stats().denied >= denied.length)
  assert.equal(await exists(proxy.socketPath), true)
  await proxy.close()
  assert.equal(await exists(proxy.socketPath), false)
  await proxy.close()
})

test('an empty allowlist disables the dependency proxy and rejects the exec option', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-depnet-disabled-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  await assert.rejects(
    startDependencyProxy({ jobId: 'job_disabled', dataDir: root, allowHosts: [] }),
    /disabled: no allowed package registry hosts/,
  )
  const isolated = await isolatedFixture(t, { dependencyAllowHosts: [] })
  const before = (await isolated.store.listJobs()).length
  await assert.rejects(
    isolated.jobs.execCommand({ workspaceId: isolated.workspaceId, principal: OWNER, command: 'true', network: 'dependencies' }),
    /disabled because DEPENDENCY_ALLOW_HOSTS is empty/,
  )
  assert.equal((await isolated.store.listJobs()).length, before)

  const local = await localFixture(t)
  await assert.rejects(
    local.jobs.execCommand({ workspaceId: local.workspaceId, command: 'true', network: 'dependencies' }),
    /only available in the isolated deployment profile/,
  )
  await assert.rejects(
    local.jobs.execCommand({ workspaceId: local.workspaceId, command: 'true', network: 'bogus' as never }),
    /Unsupported network mode/,
  )
})

// ── Bubblewrap launch shape (Linux, no live sandbox needed) ─────────────────

test('an egress socket mounts read-only and keeps the network namespace unshared', linuxOnly, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-depnet-launch-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const workspaceDir = path.join(root, 'workspace')
  await fs.mkdir(workspaceDir)
  const proxy = await startDependencyProxy({
    jobId: 'job_launch_fixture', dataDir: path.join(root, 'control'), allowHosts: ['registry.npmjs.org'],
  })
  t.after(() => proxy.close())

  const launch = buildSandboxLaunch({
    workspaceDir,
    command: '/bin/bash',
    args: ['--noprofile', '--norc', '-c', 'npm --version'],
    nodeExecutable: process.execPath,
    egressSocket: proxy.socketPath,
  })
  const divider = launch.args.indexOf('--')
  const flags = launch.args.slice(0, divider)
  assert.ok(flags.includes('--unshare-net'))
  assert.ok(!flags.includes('--share-net'))
  const mountIndex = flags.indexOf(proxy.socketPath)
  assert.deepEqual(flags.slice(mountIndex - 1, mountIndex + 2), ['--ro-bind', proxy.socketPath, SANDBOX_EGRESS_SOCKET])
  const launcherIndex = flags.indexOf(SANDBOX_NET_LAUNCHER)
  assert.deepEqual(flags.slice(launcherIndex - 2, launcherIndex + 1), ['--ro-bind', flags[launcherIndex - 1], SANDBOX_NET_LAUNCHER])
  const bridgeIndex = flags.indexOf(SANDBOX_NET_BRIDGE)
  assert.deepEqual(flags.slice(bridgeIndex - 2, bridgeIndex + 1), ['--ro-bind', flags[bridgeIndex - 1], SANDBOX_NET_BRIDGE])
  assert.match(flags[launcherIndex - 1], /dist\/src\/net\/net-launcher\.js$/)
  assert.match(flags[bridgeIndex - 1], /dist\/src\/net\/net-bridge\.js$/)
  for (const [name, value] of Object.entries(dependencyProxyEnv())) {
    const index = flags.indexOf(name)
    assert.ok(index > 0, name)
    assert.equal(flags[index - 1], '--setenv')
    assert.equal(flags[index + 1], value)
  }
  // The bridge is started by the sandbox itself, before the requested command.
  assert.deepEqual(launch.args.slice(divider + 1), [
    '/usr/bin/prlimit', '--core=0:0', '--nofile=256:256', '--',
    SANDBOX_NODE, SANDBOX_NET_LAUNCHER, SANDBOX_NET_BRIDGE, SANDBOX_EGRESS_SOCKET, '/bin/bash',
    '--noprofile', '--norc', '-c', 'npm --version',
  ])
  assert.deepEqual(launch.env, {})

  // Without the option the launch is unchanged and has no proxy environment.
  const plain = buildSandboxLaunch({ workspaceDir, command: '/bin/bash', nodeExecutable: process.execPath })
  assert.ok(plain.args.indexOf('HTTP_PROXY') < 0)
  assert.ok(plain.args.slice(plain.args.indexOf('--')).includes('/bin/bash'))
})

test('the egress socket must be a private UNIX socket outside the workspace', linuxOnly, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-depnet-validate-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const workspaceDir = path.join(root, 'workspace')
  await fs.mkdir(workspaceDir)
  const plainFile = path.join(root, 'not-a-socket')
  await fs.writeFile(plainFile, 'x')
  const valid = { workspaceDir, command: '/bin/bash', nodeExecutable: process.execPath }
  assert.throws(() => buildSandboxLaunch({ ...valid, egressSocket: plainFile }), /must be a UNIX socket/)
  assert.throws(() => buildSandboxLaunch({ ...valid, egressSocket: path.join(root, 'absent.sock') }),
    /ENOENT|no such file/i)

  const proxy = await startDependencyProxy({ jobId: 'job_validate', dataDir: path.join(root, 'control'),
    allowHosts: ['registry.npmjs.org'] })
  t.after(() => proxy.close())
  assert.throws(() => buildSandboxLaunch({ workspaceDir, command: '/bin/bash', egressSocket: proxy.socketPath }),
    /requires the trusted Node executable/)
  await fs.chmod(proxy.socketPath, 0o666)
  assert.throws(() => buildSandboxLaunch({ ...valid, egressSocket: proxy.socketPath }),
    /private to the service user/)
  await fs.chmod(proxy.socketPath, 0o600)

  // A socket living inside the workspace must be refused.
  const insideDir = path.join(workspaceDir, 'inner')
  await fs.mkdir(insideDir)
  const innerProxy = await startDependencyProxy({ jobId: 'job_inner', dataDir: insideDir,
    allowHosts: ['registry.npmjs.org'] })
  t.after(() => innerProxy.close())
  assert.throws(() => buildSandboxLaunch({ ...valid, egressSocket: innerProxy.socketPath }), /overlap/)
})

// ── exec cwd contract ──────────────────────────────────────────────────────

test('cwd runs in a workspace subdirectory and rejects escapes, missing paths and files', async (t) => {
  const { jobs, workspaceId, checkoutDir, store } = await localFixture(t)
  await fs.mkdir(path.join(checkoutDir, 'packages', 'inner'), { recursive: true })
  await fs.writeFile(path.join(checkoutDir, 'plain.txt'), 'x')
  await fs.symlink(os.tmpdir(), path.join(checkoutDir, 'escape-link'), 'dir')

  const inside = await jobs.execCommand({ workspaceId, command: 'pwd', cwd: 'packages/inner' })
  assert.equal(inside.job.status, 'succeeded')
  assert.equal(inside.output.trim(), await fs.realpath(path.join(checkoutDir, 'packages/inner')))

  const rootRun = await jobs.execCommand({ workspaceId, command: 'pwd' })
  assert.equal(rootRun.output.trim(), await fs.realpath(checkoutDir))

  const before = (await store.listJobs()).length
  const rejections: Array<[string, RegExp]> = [
    ['../outside', /must not contain/],
    ['packages/../../outside', /must not contain/],
    ['./packages', /must not contain/],
    ['/etc', /absolute path/],
    ['missing-directory', /does not exist/],
    ['plain.txt', /not a directory/],
    ['escape-link', /resolves outside/],
  ]
  for (const [cwd, pattern] of rejections) {
    await assert.rejects(jobs.execCommand({ workspaceId, command: 'pwd', cwd }), pattern, cwd)
  }
  // Validation happens before a job record or child process exists.
  assert.equal((await store.listJobs()).length, before)
})

// ── Live bubblewrap tests ─────────────────────────────────────────────────

const directNetworkProbe = `
import net from 'node:net'
const probe = (host, port) => new Promise((resolve) => {
  const socket = net.connect({ host, port })
  const timer = setTimeout(() => { socket.destroy(); resolve('timeout') }, 5000)
  socket.once('connect', () => { clearTimeout(timer); socket.destroy(); resolve('connected') })
  socket.once('error', (err) => { clearTimeout(timer); resolve(err.code ?? err.name) })
})
const ipv4 = await probe('1.1.1.1', 443)
const controller = new AbortController()
const timer = setTimeout(() => controller.abort(), 8000)
let hostname
try { await fetch('https://example.com', { signal: controller.signal }); hostname = 'connected' }
catch (err) { hostname = err && err.name === 'AbortError' ? 'timeout' : (err?.cause?.code ?? err?.name ?? 'error') }
finally { clearTimeout(timer) }
console.log(JSON.stringify({ ipv4, hostname }))
`

const proxyProbe = `
import net from 'node:net'
const attempt = (authority) => new Promise((resolve) => {
  let head = ''
  const socket = net.connect({ host: '127.0.0.1', port: 8899 })
  const timer = setTimeout(() => { socket.destroy(); resolve('timeout') }, 10000)
  socket.once('connect', () => socket.write('CONNECT ' + authority + ':443 HTTP/1.1\\r\\nHost: ' + authority + ':443\\r\\n\\r\\n'))
  socket.on('data', (chunk) => {
    head += chunk.toString('latin1')
    if (head.includes('\\r\\n\\r\\n')) { clearTimeout(timer); socket.destroy(); resolve(head.split('\\r\\n')[0]) }
  })
  socket.once('error', (err) => { clearTimeout(timer); resolve('error:' + (err.code ?? err.message)) })
})
const results = {}
for (const host of ['example.com', 'github.com', 'api.github.com', 'registry.npmjs.org.example.com']) {
  results[host] = await attempt(host)
}
console.log(JSON.stringify(results))
`

async function canReachRegistry(): Promise<boolean> {
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 8000)
    const response = await fetch('https://registry.npmjs.org/is-number', { method: 'HEAD', signal: controller.signal })
    clearTimeout(timer)
    return response.status < 500
  } catch {
    return false
  }
}

test('the sandbox itself has no direct network route', { ...live, timeout: 60_000 }, async (t) => {
  const { checkoutDir } = await isolatedFixture(t)
  const result = await runSandbox({
    workspaceDir: checkoutDir,
    workspaceMode: 'rw',
    command: SANDBOX_NODE,
    args: ['--input-type=module', '-e', directNetworkProbe],
    maxOutputBytes: 64 * 1024,
    timeoutMs: 45_000,
    withNode: true,
  })
  assert.equal(result.code, 0, result.stderr.toString('utf8'))
  const probe = JSON.parse(result.stdout.toString('utf8')) as { ipv4: string; hostname: string }
  assert.notEqual(probe.ipv4, 'connected')
  assert.notEqual(probe.hostname, 'connected')
})

test('the dependency bridge inside the sandbox refuses disallowed hosts', { ...live, timeout: 90_000 }, async (t) => {
  const { jobs, workspaceId, checkoutDir } = await isolatedFixture(t)
  // Written into the workspace instead of passed through a shell argument.
  await fs.writeFile(path.join(checkoutDir, 'proxy-probe.mjs'), proxyProbe)
  const result = await jobs.execCommand({
    workspaceId,
    principal: OWNER,
    command: `${SANDBOX_NODE} proxy-probe.mjs`,
    network: 'dependencies',
    syncWaitMs: 60_000,
    timeoutMs: 80_000,
  })
  assert.equal(result.job.status, 'succeeded', result.output)
  const responses = JSON.parse(result.output.trim()) as Record<string, string>
  for (const host of ['example.com', 'github.com', 'api.github.com', 'registry.npmjs.org.example.com']) {
    assert.match(responses[host], /^HTTP\/1\.1 403/, `${host}: ${responses[host]}`)
  }
})

test('cwd changes the sandbox working directory', { ...live, timeout: 60_000 }, async (t) => {
  const { jobs, workspaceId, checkoutDir } = await isolatedFixture(t)
  await fs.mkdir(path.join(checkoutDir, 'nested', 'deep'), { recursive: true })
  const result = await jobs.execCommand({
    workspaceId, principal: OWNER, command: 'pwd', cwd: 'nested/deep', syncWaitMs: 60_000,
  })
  assert.equal(result.job.status, 'succeeded', result.output)
  assert.equal(result.output.trim(), '/workspace/nested/deep')
})

test('a dependency job can install a package registry module', { ...live, timeout: 180_000 }, async (t) => {
  const { jobs, config, workspaceId, checkoutDir } = await isolatedFixture(t)
  if (!(await canReachRegistry())) {
    console.error('[dependency-network] skipping real npm install: no outbound HTTPS to registry.npmjs.org')
    t.skip('no outbound HTTPS to registry.npmjs.org in this environment')
    return
  }
  await fs.writeFile(path.join(checkoutDir, 'package.json'), JSON.stringify({ name: 'fixture', private: true }))
  const result = await jobs.execCommand({
    workspaceId,
    principal: OWNER,
    command: 'npm install --no-audit --no-fund is-number@7.0.0 && node -e "console.log(require.resolve(\'is-number\'))"',
    network: 'dependencies',
    syncWaitMs: 120_000,
    timeoutMs: 150_000,
  })
  assert.equal(result.job.status, 'succeeded', result.output)
  assert.equal(await exists(path.join(checkoutDir, 'node_modules', 'is-number', 'package.json')), true)
  assert.match(result.output, /node_modules\/is-number\/index\.js/)
  // A finished job must not leave its proxy socket behind.
  assert.deepEqual(await fs.readdir(path.join(config.dataDir, 'egress')), [])
})

test('cancel and shutdown remove the egress socket and close the proxy', { ...live, timeout: 120_000 }, async (t) => {
  const { jobs, config, workspaceId } = await isolatedFixture(t)
  const egressDir = path.join(config.dataDir, 'egress')

  const job = await jobs.execCommand({
    workspaceId, principal: OWNER, command: 'sleep 30', network: 'dependencies', syncWaitMs: 300, timeoutMs: 90_000,
  })
  const socketPath = path.join(egressDir, `${job.job.id}.sock`)
  const socketStat = await fs.stat(socketPath)
  assert.equal(socketStat.isSocket(), true)
  assert.equal(socketStat.mode & 0o077, 0)
  assert.equal((await fs.stat(egressDir)).mode & 0o777, 0o700)
  // The socket path must never reach the job log.
  const running = await fs.readFile(job.job.logPath, 'utf8')
  assert.ok(!running.includes(config.dataDir))
  assert.ok(!running.includes('.sock'))

  const cancelled = await jobs.cancelJob(job.job.id, OWNER)
  assert.equal(cancelled.job.status, 'cancelled')
  assert.equal(await exists(socketPath), false)
  assert.deepEqual(await fs.readdir(egressDir), [])

  const second = await jobs.execCommand({
    workspaceId, principal: OWNER, command: 'sleep 30', network: 'dependencies', syncWaitMs: 300, timeoutMs: 90_000,
  })
  const secondSocket = path.join(egressDir, `${second.job.id}.sock`)
  assert.equal(await exists(secondSocket), true)
  await jobs.shutdown()
  assert.equal(await exists(secondSocket), false)
  assert.deepEqual(await fs.readdir(egressDir), [])

  await assert.rejects(jobs.execCommand({ workspaceId, principal: OWNER, command: 'true' }), /shutting down/)

  // A timed-out job must also lose its socket, in a fresh service instance.
  const restarted = await isolatedFixture(t)
  const timed = await restarted.jobs.execCommand({
    workspaceId: restarted.workspaceId, principal: OWNER, command: 'sleep 30', network: 'dependencies', syncWaitMs: 200, timeoutMs: 1000,
  })
  const timedSocket = path.join(restarted.config.dataDir, 'egress', `${timed.job.id}.sock`)
  assert.equal(await exists(timedSocket), true)
  const deadline = Date.now() + 15_000
  let timedOut = timed
  while (timedOut.job.status === 'running' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50))
    timedOut = await restarted.jobs.readJobWindow(timed.job.id, 0, 512, OWNER)
  }
  assert.equal(timedOut.job.status, 'timed_out')
  assert.equal(await exists(timedSocket), false)
  assert.deepEqual(await fs.readdir(egressDir), [])
})
