import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

const installer = fileURLToPath(new URL('../../scripts/install.sh', import.meta.url))
const direct = process.getuid?.() === 0
const canSudo = !direct && process.platform === 'linux' && spawnSync('sudo', ['-n', 'true'], { stdio: 'ignore' }).status === 0
const skip = process.platform !== 'linux' || (!direct && !canSudo) ? 'requires Linux and root or passwordless sudo' : false
const version = '7.8.9-fixture'
const old = 'releases/6.0.0'

function root(command: string, args: string[]) {
  const invocation = direct ? [command, ...args] : ['sudo', '-n', '--', command, ...args]
  const [file, ...argv] = invocation
  const res = spawnSync(file, argv, { encoding: 'utf8', timeout: 15_000 })
  if (res.error) throw res.error
  return res
}

function fixture(t: TestContext, option: 'valid' | 'bundled-node' | 'bad-node' | 'symlink' | 'wrong-package' = 'valid') {
  const input = fs.mkdtempSync('/tmp/rcm-offline-input.')
  const mktemp = root('/usr/bin/mktemp', ['-d', '/tmp/rcm-offline-root.XXXXXX'])
  assert.equal(mktemp.status, 0, mktemp.stderr)
  const prefix = mktemp.stdout.trim()
  assert.match(prefix, /^\/tmp\/rcm-offline-root\.[A-Za-z0-9]+$/)
  t.after(() => {
    assert.equal(fs.realpathSync(prefix), prefix)
    assert.equal(root('/usr/bin/rm', ['-rf', '--', prefix]).status, 0)
    assert.equal(fs.realpathSync(input), input)
    fs.rmSync(input, { recursive: true })
  })
  const link = path.join(prefix, 'isolated-current')
  assert.equal(root('/usr/bin/chmod', ['0755', prefix]).status, 0)
  assert.equal(root('/usr/bin/mkdir', ['-p', path.join(prefix, old)]).status, 0)
  // umask 077 in the installer still leaves published release files usable by the service user.
  assert.equal(root('/usr/bin/ln', ['-s', old, link]).status, 0)
  const src = path.join(input, 'src')
  fs.mkdirSync(path.join(src, 'bin'), { recursive: true })
  fs.mkdirSync(path.join(src, 'dist/src'), { recursive: true })
  fs.writeFileSync(path.join(src, 'package.json'), option === 'wrong-package' ? `{\n "version": "${version}",\n invalid\n}\n` : JSON.stringify({ version }))
  fs.writeFileSync(path.join(src, 'dist/src/index.js'), '')
  fs.writeFileSync(path.join(src, 'bin/rcm.mjs'), 'console.log("fixture rcm setup")\n')
  if (option === 'bundled-node') {
    fs.writeFileSync(path.join(src, 'bin/node'), `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' "$@"\n`, { mode: 0o755 })
  } else if (option === 'bad-node') {
    fs.writeFileSync(path.join(src, 'bin/node'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  } else if (option === 'symlink') {
    fs.symlinkSync('bin/rcm.mjs', path.join(src, 'fixture-link'))
  }
  const archive = path.join(input, 'test release.tar.gz')
  const packed = spawnSync('tar', ['--owner=12345', '--group=12345', '-czf', archive, '-C', src, '.'], { encoding: 'utf8' })
  assert.equal(packed.status, 0, packed.stderr)
  const digest = createHash('sha256').update(fs.readFileSync(archive)).digest('hex')
  const manifest = path.join(input, 'SHA256SUMS')
  const entry = `${digest}  ${path.basename(archive)}\n`
  function checksums(text = entry, dst = manifest) { fs.writeFileSync(dst, text) }
  function install(extra: string[] = []) {
    // Make the real test runner's Node available under sudo's secure_path.
    return root('/usr/bin/env', [`PATH=${path.dirname(process.execPath)}:/usr/bin:/bin`, '/bin/sh', installer,
      '--tarball', archive, '--prefix', prefix, '--non-interactive', '--no-service', ...extra])
  }
  function unchanged() {
    assert.equal(fs.readlinkSync(link), old)
    assert.deepEqual(fs.readdirSync(path.join(prefix, 'releases')), ['6.0.0'])
  }
  return { prefix, link, archive, checksums, digest, entry, install, unchanged, input }
}

test('offline installer requires a valid, unique checksum before modifying the live pointer', { skip }, t => {
  const f = fixture(t)
  let result = f.install()
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /checksum file not found/)
  f.unchanged()
  for (const entry of [`${f.digest}  some-other.tar.gz\n`, `malformed  ${path.basename(f.archive)}\n`, f.entry.repeat(2)]) {
    f.checksums(entry)
    result = f.install()
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /one valid SHA256 entry/)
    f.unchanged()
  }
  f.checksums(f.entry.replace(f.digest, '0'.repeat(64)))
  result = f.install()
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /SHA256 verification failed/)
  f.unchanged()
})

test('offline installer honors explicit checksum paths, publishes verified root-owned files and refuses same-version reuse', { skip }, t => {
  const f = fixture(t)
  const target = path.join(f.prefix, 'releases', version)
  const cli = path.join(target, 'bin/rcm.mjs')
  const separate = path.join(f.input, 'checksums from operator.txt')
  f.checksums('junk\n')
  f.checksums(f.entry, separate)
  const result = f.install([`--sha256sums=${separate}`])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /SHA256 checksum verified/)
  assert.match(result.stdout, /fixture rcm setup/)
  assert.equal(fs.readlinkSync(f.link), `releases/${version}`)
  const stat = fs.statSync(cli)
  assert.equal(stat.uid, 0)
  assert.equal(stat.gid, fs.statSync(target).gid)
  assert.equal(stat.mode & 0o777, 0o644)
  const again = f.install(['--sha256sums', separate])
  assert.notEqual(again.status, 0)
  assert.match(again.stderr, /refusing to substitute an existing release/)
  assert.equal(fs.readlinkSync(f.link), `releases/${version}`)
})

test('offline --no-setup prints a command using the verified bundled Node', { skip }, t => {
  const f = fixture(t, 'bundled-node')
  f.checksums()
  const result = f.install(['--no-setup'])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.ok(result.stdout.includes(`next: sudo '${f.prefix}/releases/${version}/bin/node' '${f.prefix}/isolated-current/bin/rcm.mjs' setup --prefix '${f.prefix}'`))
  assert.doesNotMatch(result.stdout, /fixture rcm setup/)
})

test('offline installer refuses a symlinked release directory', { skip }, t => {
  const f = fixture(t)
  f.checksums()
  const releases = path.join(f.prefix, 'releases')
  const moved = path.join(f.prefix, 'elsewhere')
  assert.equal(fs.realpathSync(releases), releases)
  assert.equal(root('/usr/bin/mv', ['-T', '--', releases, moved]).status, 0)
  assert.equal(root('/usr/bin/ln', ['-s', moved, releases]).status, 0)
  const result = f.install()
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /canonical paths without symlinks/)
  f.unchanged()
})

for (const [option, reason] of [
  ['bad-node', /invalid bundled Node/], ['symlink', /only regular files and directories/], ['wrong-package', /invalid release package.json/],
] as const) {
  test(`offline installer leaves existing deployment intact on ${option}`, { skip }, t => {
    const f = fixture(t, option)
    f.checksums()
    const result = f.install()
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, reason)
    f.unchanged()
  })
}
