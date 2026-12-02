import assert from 'node:assert/strict'
import test from 'node:test'
import { detectDistro, detectPackageManager, installCommandFor } from '../src/cli/deps.js'
import { needsRoot, resolveLayout } from '../src/cli/layout.js'
import { resolveShell } from '../src/runtime/shell.js'
import { assertSafeStartup, loadConfig } from '../src/config.js'

const prefix = '/data/data/com.termux/files/usr'
const home = '/data/data/com.termux/files/home'

test('Termux dependency hints and private user layout', () => {
  const options = { platform: 'android' as const }
  assert.equal(detectDistro(options).family, 'termux')
  assert.equal(detectPackageManager(options), 'pkg')
  assert.equal(installCommandFor(['node', 'git', 'rg'], options), 'pkg install nodejs-lts npm git ripgrep')
  assert.match(installCommandFor('bwrap', options), /no supported bubblewrap/)
  const layout = resolveLayout({}, {}, { ...options, homeDir: home })
  assert.equal(layout.etc, home + '/.local/share/remote-coding-mcp/etc')
  assert.equal(layout.workspaceDir, home + '/.local/share/remote-coding-mcp/var/workspaces')
  assert.equal(needsRoot(layout, false), false)
})

test('Termux resolves native shells without Linux FHS fallbacks', () => {
  const options = { platform: 'android' as const, env: { PATH: prefix + '/bin' } }
  const bash = resolveShell({ ...options, existsSync: (p) => p === prefix + '/bin/bash' || p === '/bin/bash' })
  assert.equal(bash.file, prefix + '/bin/bash')
  assert.deepEqual(bash.argsFor('pwd'), ['--noprofile', '--norc', '-c', 'pwd'])
  const sh = resolveShell({ ...options, existsSync: (p) => p === prefix + '/bin/sh' })
  assert.equal(sh.kind, 'sh')
  assert.throws(() => resolveShell({ ...options, existsSync: () => false }), /Termux requires/)
})

test('Termux refuses unsupported or implicit unsandboxed execution', () => {
  const config = loadConfig({
    deploymentProfile: 'development', authMode: 'none', execBackend: 'local',
    host: '127.0.0.1', publicBaseUrl: 'http://127.0.0.1:3101',
    allowUnsandboxedExec: false, modelBrokerSocket: '',
  })
  assert.throws(() => assertSafeStartup(config, 'android'), /explicit ALLOW_UNSANDBOXED_EXEC/)
  assert.throws(() => assertSafeStartup({ ...config, execBackend: 'sandbox', allowUnsandboxedExec: true }, 'android'), /no supported kernel sandbox/)
  assert.doesNotThrow(() => assertSafeStartup({ ...config, allowUnsandboxedExec: true }, 'android'))
})
