import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveLayout, assertSafePath } from '../src/cli/layout.js'
import { renderLaunchdEnvironment, renderLaunchdPlist } from '../src/cli/launchd.js'
import { assertSafeStartup, loadConfig } from '../src/config.js'

test('Windows native layout uses user data, explicit local drives, and no Linux FHS paths', () => {
  const home = 'C:\\Users\\Test User'
  const local = home + '\\AppData\\Local'
  const layout = resolveLayout({}, { LOCALAPPDATA: local }, { platform: 'win32', homeDir: home })
  assert.equal(layout.etc, local + '\\remote-coding-mcp\\etc')
  assert.equal(layout.workspaceDir, local + '\\remote-coding-mcp\\var\\workspaces')
  assert.equal(layout.unitDir, local + '\\remote-coding-mcp\\service')
  const fallback = resolveLayout({}, {}, { platform: 'win32', homeDir: home })
  assert.equal(fallback.dataDir, layout.dataDir)
  for (const bad of ['\\foo\\bar', 'C:foo\\bar', '\\\\server\\share\\foo\\bar']) {
    assert.throws(() => assertSafePath(bad, 'path', 'win32'))
  }
})

test('macOS public HTTPS is an explicit opt-in; OAuth, local bind and full access remain mandatory', () => {
  const cfg = loadConfig({
    host: '127.0.0.1', publicBaseUrl: 'https://mcp.example.test',
    deploymentProfile: 'isolated', execBackend: 'local', allowUnsandboxedExec: true,
    allowPublicMacos: false, authMode: 'oauth21', oauthClientRegistry: '/tmp/rcm/clients',
    githubToken: 'fixture-only', githubApiBaseUrl: 'https://api.github.com',
    allowedRepos: ['demo/repo'], allowProtectedBranchPush: false, modelBrokerSocket: '',
    dataDir: '/tmp/rcm/data', workspaceDir: '/tmp/rcm/workspaces',
    runtimeProvider: 'native', runtimeToolMode: 'compatible',
  })
  assert.throws(() => assertSafeStartup(cfg, 'darwin'), /local only/)
  const enabled = { ...cfg, allowPublicMacos: true }
  assert.doesNotThrow(() => assertSafeStartup(enabled, 'darwin'))
  assert.throws(() => assertSafeStartup({ ...enabled, host: '0.0.0.0' }, 'darwin'), /listen on loopback/)
  assert.throws(() => assertSafeStartup({ ...enabled, authMode: 'none' }, 'darwin'), /local only/)
  assert.throws(() => assertSafeStartup({ ...enabled, allowUnsandboxedExec: false }, 'darwin'), /local only/)
  assert.throws(() => assertSafeStartup({ ...enabled, oauthClientRegistry: '' }, 'darwin'), /local only/)
  assert.throws(() => assertSafeStartup({ ...enabled, deploymentProfile: 'development' }, 'darwin'), /local only/)
  assert.throws(() => assertSafeStartup(enabled, 'win32'), /experimental development target/)
})

test('LaunchAgent carries opt-in and trusted config, never plaintext credentials, and throttles crash loops', () => {
  const env = renderLaunchdEnvironment({ ALLOW_PUBLIC_MACOS: '1', GITHUB_TOKEN: 'not-for-plist', OAUTH_ADMIN_PASSWORD: 'not-for-plist' }, '/tmp/rcm/credentials', '/custom/bin')
  assert.equal(env.ALLOW_PUBLIC_MACOS, '1')
  assert.equal(env.GITHUB_TOKEN, undefined)
  assert.equal(env.OAUTH_ADMIN_PASSWORD, undefined)
  assert.ok(env.PATH.split(':').includes('/opt/homebrew/bin'))
  assert.ok(env.PATH.split(':').includes('/custom/bin'))
  const xml = renderLaunchdPlist({ nodePath: '/opt/homebrew/bin/node', entryScript: '/tmp/space & name/index.js', workingDirectory: '/tmp/space & name', env, stdoutLog: '/tmp/out.log', stderrLog: '/tmp/err.log' })
  assert.match(xml, /ThrottleInterval/)
  assert.match(xml, /space &amp; name/)
  assert.doesNotMatch(xml, /not-for-plist/)
})
