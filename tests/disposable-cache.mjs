import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, spawnSync } from 'node:child_process'
import { setTimeout } from 'node:timers/promises'

const helper = fileURLToPath(new URL('../bin/rcm-cache-run', import.meta.url))

test('concurrent private caches; killed lease, active sweep protection, confirmed cleanup', {
  skip: process.platform !== 'linux' || process.getuid() === 0 ? 'requires non-root Linux' : false,
  timeout: 10000,
}, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-cache-test-'))
  const root = path.join(dir, 'cache')
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  await fs.mkdir(root, { mode: 0o700 })
  await fs.writeFile(path.join(root, '.rcm-cache-root'), 'rcm-cache-root-v1\n', { mode: 0o600 })
  const unknown = path.join(root, 'run.000000000000')
  await fs.mkdir(unknown, { mode: 0o700 })
  await fs.writeFile(path.join(unknown, 'evidence'), 'keep')
  const link = path.join(root, 'run.zzzzzzzzzzzz')
  await fs.symlink(unknown, link)
  const env = { ...process.env, RCM_DISPOSABLE_CACHE_ROOT: root }
  const call = (...args) => spawnSync('bash', [helper, ...args], { env, encoding: 'utf8' })
  function sweep(...args) {
    const res = call('sweep', ...args)
    assert.equal(res.status, 0, res.stderr)
    return res.stdout
  }
  async function start() {
    const wrapper = spawn('bash', [helper, 'run', '--', 'bash', '-ec',
      'mkdir -p "$npm_config_cache"; printf "%s\\n%s\\n" "$npm_config_cache" "$$"; exec sleep 60',
    ], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = '', err = ''
    wrapper.stdout.on('data', (item) => { out += item })
    wrapper.stderr.on('data', (item) => { err += item })
    t.after(() => { wrapper.kill('SIGKILL') })
    for (let i = 0; i < 200 && out.split('\n').length < 3 && wrapper.exitCode === null; i++) await setTimeout(15)
    const [target, pidString] = out.trim().split('\n')
    assert.ok(target?.startsWith(root + '/run.'), err)
    const pid = Number(pidString)
    assert.ok(Number.isSafeInteger(pid) && pid > 1)
    const killChild = (signal = 'SIGKILL') => {
      try { process.kill(pid, signal) } catch (error) { if (error.code !== 'ESRCH') throw error }
    }
    const finished = new Promise((resolve) => { wrapper.once('exit', resolve) })
    t.after(() => { killChild() })
    return { target, id: path.basename(path.dirname(target)), wrapper, finished, killChild }
  }

  const [a, b] = await Promise.all([start(), start()])
  assert.notEqual(a.target, b.target)
  assert.match(sweep(), new RegExp('active ' + a.id))
  assert.match(sweep('--yes'), new RegExp('active ' + b.id))

  a.wrapper.kill('SIGKILL')
  await a.finished
  assert.match(sweep('--yes'), new RegExp('active ' + a.id))
  a.killChild()
  let report = ''
  for (let i = 0; i < 200; i++) {
    report = sweep()
    if (report.includes('reclaimable ' + a.id)) break
    await setTimeout(10)
  }
  assert.match(report, new RegExp('reclaimable ' + a.id))
  assert.match(report, new RegExp('active ' + b.id))
  await fs.access(a.target)
  assert.match(sweep('--yes'), new RegExp('reclaimed ' + a.id))
  await assert.rejects(fs.access(a.target), { code: 'ENOENT' })
  await fs.access(b.target)
  assert.equal(await fs.readFile(path.join(unknown, 'evidence'), 'utf8'), 'keep')
  assert.equal((await fs.lstat(link)).isSymbolicLink(), true)

  b.killChild('SIGTERM')
  await b.finished
  await assert.rejects(fs.access(b.target), { code: 'ENOENT' })
  const ok = call('run', '--', 'bash', '-ec', 'mkdir -p "$NPM_CONFIG_CACHE"; printf "%s" "$NPM_CONFIG_CACHE"')
  assert.equal(ok.status, 0, ok.stderr)
  await assert.rejects(fs.access(ok.stdout), { code: 'ENOENT' })
  const failed = call('run', '--', 'bash', '-c', 'mkdir -p "$NPM_CONFIG_CACHE"; exit 23')
  assert.equal(failed.status, 23, failed.stderr)
  assert.deepEqual((await fs.readdir(root)).sort(), ['.rcm-cache-root', 'run.000000000000', 'run.zzzzzzzzzzzz'])
})

test('mount table parser rejects same-device nested mounts and malformed input', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-mount-table-'))
  t.after(() => fs.rm(temp, { recursive: true, force: true }))
  const table = path.join(temp, 'mountinfo')
  const host = '20 10 7:0 / / rw - ext4 /dev/loop0 rw\n'
  const binding = (target) => '21 20 7:0 /source ' + target + ' rw - ext4 /dev/loop0 rw\n'
  async function allowed(contents, target) {
    await fs.writeFile(table, contents)
    const res = spawnSync('bash', ['-c', 'source "$1"; mount_free "$2" "$3"', 'bash', helper, target, table])
    return res.status === 0
  }
  assert.equal(await allowed(host + binding('/cache/run.other'), '/cache/run'), true)
  assert.equal(await allowed(host + binding('/cache/run'), '/cache/run'), false)
  assert.equal(await allowed(host + binding('/cache/run/npm/hidden'), '/cache/run'), false)
  assert.equal(await allowed(host + binding(String.raw`/cache\040dir/back\134040slash/nested\011mount\012path`), '/cache dir/back\\040slash'), false)
  assert.equal(await allowed(host + binding(String.raw`/cache/run/unknown\177`), '/cache/other'), false)
  assert.equal(await allowed(host + 'malformed\n', '/cache/other'), false)
  assert.equal(await allowed('', '/cache/other'), false)
  assert.equal(await allowed(host + 'unterminated', '/cache/other'), false)
})
