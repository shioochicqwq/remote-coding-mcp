import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { runDiskRecovery } from '../bin/rcm-disk-recovery.mjs'

const reserve = '.rcm-emergency-reserve-v1'
const linux = { skip: process.platform !== 'linux' }
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rcm-recovery-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return {
    root,
    target: path.join(root, reserve),
    call: (action, flags = [], io = fs) =>
      runDiskRecovery([action, '--volume', 'workspaces', ...flags], { WORKSPACE_DIR: root }, io),
  }
}

test('real preallocation; status and confirmed release when new writes report ENOSPC', linux, (t) => {
  const f = fixture(t)
  const src = path.join(f.root, 'checkout')
  fs.mkdirSync(src)
  fs.writeFileSync(path.join(src, 'evidence.md'), 'keep')
  assert.equal(f.call('status').present, false)
  const allocated = f.call('provision').reserveAllocatedBytes
  assert.ok(allocated >= 32 * 1024 * 1024)
  assert.equal(f.call('status').reserveAllocatedBytes, allocated)
  assert.throws(() => f.call('provision'), { code: 'EEXIST' })

  const trace = []
  const injected = {
    ...fs,
    statfsSync() { return { bsize: 4096n, bavail: trace.length ? 8192n : 0n, ffree: trace.length ? 1n : 0n } },
    openSync(file, flags, ...args) {
      if (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT)) {
        throw Object.assign(new Error('injected disk full'), { code: 'ENOSPC' })
      }
      return fs.openSync(file, flags, ...args)
    },
    writeSync() { assert.fail('unexpected write while recovering') },
    unlinkSync(file) {
      trace.push(path.basename(file))
      return fs.unlinkSync(file)
    },
  }
  assert.equal(f.call('status', [], injected).availableBytes, 0)
  assert.throws(() => f.call('provision', [], injected), /Not enough free space/)
  assert.throws(() => f.call('release', [], injected), /requires --yes/)
  assert.equal(f.call('release', ['--yes'], injected).releasedAllocatedBytes, allocated)
  assert.deepEqual(trace, [reserve])
  assert.equal(f.call('release', ['--yes']).present, false)
  assert.equal(fs.readFileSync(path.join(src, 'evidence.md'), 'utf8'), 'keep')
})

test('symlink, hardlink, unknown regular file and unsafe directory are refused', linux, (t) => {
  const f = fixture(t)
  const specimen = path.join(f.root, 'state.json')
  fs.writeFileSync(specimen, 'RCM emergency disk reserve v1\narbitrary data', { mode: 0o600 })
  fs.symlinkSync(specimen, f.target)
  assert.throws(() => f.call('release', ['--yes']), /not a regular file/)
  fs.unlinkSync(f.target)
  fs.linkSync(specimen, f.target)
  assert.throws(() => f.call('release', ['--yes']), /not recognized/)
  fs.unlinkSync(f.target)
  fs.writeFileSync(f.target, 'not a reserve', { mode: 0o600 })
  assert.throws(() => f.call('release', ['--yes']), /not recognized|absent/)
  fs.chmodSync(f.root, 0o770)
  assert.throws(() => f.call('release', ['--yes']), /group\/other-writable/)
  assert.match(fs.readFileSync(specimen, 'utf8'), /arbitrary data/)
  assert.equal(fs.readFileSync(f.target, 'utf8'), 'not a reserve')
})

test('real allocated blocks are cleaned if provisioning encounters ENOSPC after marker', linux, (t) => {
  const f = fixture(t)
  let writes = 0
  const injected = {
    ...fs,
    writeSync(...args) {
      if (writes++ >= 2) throw Object.assign(new Error('injected write failure'), { code: 'ENOSPC' })
      return fs.writeSync(...args)
    },
  }
  assert.throws(() => f.call('provision', [], injected), { code: 'ENOSPC' })
  assert.equal(f.call('status').present, false)
})

test('status, provision and release refuse an active operator volume lock', linux, (t) => {
  const f = fixture(t)
  const fd = fs.openSync(f.root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY)
  try {
    execFileSync('flock', ['-nx', '3'], { stdio: ['ignore', 'ignore', 'pipe', fd] })
    for (const action of ['status', 'provision', 'release']) {
      assert.throws(() => f.call(action, action === 'release' ? ['--yes'] : []), /Another recovery operation/)
    }
  } finally {
    fs.closeSync(fd)
  }
  assert.equal(f.call('status').present, false)
})
