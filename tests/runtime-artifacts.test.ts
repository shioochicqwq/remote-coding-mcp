import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { buildSandboxLaunch } from '../src/runtime/sandbox.js'
import { sharedArtifactsFromEnv, resolveSharedArtifacts } from '../src/runtime/runtime-artifacts.js'
import { sandboxRuntime } from '../src/runtime/sandbox-runner.js'

function fixture(t: { after: (fn: () => void) => void }) {
  const base = mkdtempSync(path.join(realpathSync(os.tmpdir()), 'rcm-artifacts-test-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const dir = (relative: string) => { const absolute = path.join(base, relative); mkdirSync(absolute, { recursive: true }); return absolute }
  return { base, dir }
}

test('artifact configuration stays opt-in, rejects mutable aliases and protected storage', { skip: process.platform !== 'linux' }, (t) => {
  const { base, dir } = fixture(t)
  const state = dir('state')
  const shared = dir('dsh/v1')
  const alias = path.join(base, 'dsh', 'current')
  symlinkSync(shared, alias, 'dir')
  assert.equal(sharedArtifactsFromEnv({}), undefined)
  const node = realpathSync(process.execPath)
  const artifacts = resolveSharedArtifacts(sharedArtifactsFromEnv({ RCM_SHARED_NODE: node, RCM_SHARED_DSH_DIR: shared })!, [state])
  assert.equal(artifacts.node, node)
  assert.equal(artifacts.dsh, shared)
  assert.throws(() => resolveSharedArtifacts({ dsh: alias }, [state]), /pinned canonical/)
  assert.throws(() => resolveSharedArtifacts({ dsh: base }, [state]), /protected/)
  assert.throws(() => resolveSharedArtifacts({ packages: dir('state/private') }, [state]), /protected/)
  assert.throws(() => resolveSharedArtifacts({ node: shared }, [state]), /executable regular file/)
  chmodSync(shared, 0o777)
  assert.throws(() => resolveSharedArtifacts({dsh:shared},[state]),/world-writable/)
})

test('ordinary sandbox launches share identical read-only artifacts without a shared writable cache', { skip: process.platform !== 'linux' }, (t) => {
  const { dir } = fixture(t)
  const node = realpathSync(process.execPath)
  const npm = dir('npm/v1')
  const dsh = dir('dsh/v1')
  const packages = dir('archives/v1')
  const make = (workspaceDir: string) => buildSandboxLaunch({
    workspaceDir, command: '/bin/bash', ...sandboxRuntime({ node, npm, dsh, packages }),
  })
  for (const args of [make(dir('workspaces/a')).args, make(dir('workspaces/b')).args]) {
    for (const [source, target] of [[node, '/runtime/node'], [npm, '/runtime/npm'],
      [dsh, '/runtime/dsh-artifacts'], [packages, '/runtime/package-archives']]) {
      assert.deepEqual(args.slice(args.indexOf(target) - 2, args.indexOf(target) + 1), ['--ro-bind', source, target])
    }
    assert.ok(!args.some(x => x.includes('npm_config_cache') || x.includes('PNPM_HOME')))
    assert.ok(!args.includes('/tmp/dsh-home/sessions'))
  }
})

const npmCli = process.env.RCM_TEST_NPM_CLI

test('same pinned runtime installs concurrently from one archive; clearing one cache leaves other project intact', { skip: !npmCli }, async (t) => {
  const { dir } = fixture(t)
  const npm = (cwd: string, args: string[], cache: string) => promisify(execFile)(
    process.execPath, [npmCli!, ...args, '--cache', cache, '--offline', '--ignore-scripts', '--no-audit', '--no-fund'],
    { cwd, env: { ...process.env, npm_config_update_notifier: 'false' } },
  )
  const pkg = dir('fixture')
  const archives = dir('archive')
  const a = dir('a')
  const b = dir('b')
  writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'tiny-fixture', version: '1.0.0', main: 'index.js' }))
  writeFileSync(path.join(pkg, 'index.js'), 'module.exports = 42\n')
  await npm(pkg, ['pack', '--pack-destination', archives], dir('pack-cache'))
  const archive = path.join(archives, 'tiny-fixture-1.0.0.tgz')
  const cache = (cwd: string) => path.join(cwd, 'npm-cache')
  const check = (cwd: string) => existsSync(path.join(cwd, 'node_modules', 'tiny-fixture', 'index.js'))
  const install = (cwd: string) => npm(cwd, ['install', archive], cache(cwd))
  for (const cwd of [a, b]) writeFileSync(path.join(cwd, 'package.json'), '{"name":"test","version":"1.0.0","private":true}')
  await Promise.all([install(a), install(b)])
  assert.ok(check(a))
  assert.ok(check(b))
  assert.ok(existsSync(path.join(cache(a), '_cacache')))
  rmSync(cache(a), { recursive: true })
  rmSync(path.join(a, 'node_modules'), { recursive: true })
  assert.ok(check(b))
  assert.ok(existsSync(path.join(cache(b), '_cacache')))
  await install(a)
  assert.ok(check(a))
})
