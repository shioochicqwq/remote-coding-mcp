import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { closeSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { BWRAP, SANDBOX_MODULES, SANDBOX_NODE, SANDBOX_WORKSPACE, buildSandboxLaunch, pinWorkspaceCheckout } from '../src/runtime/sandbox.js'

function fixture(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(path.join(realpathSync(os.tmpdir()), 'rcm-sandbox-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const workspaceDir = path.join(root, 'workspace')
  const modulesDir = path.join(root, 'modules')
  mkdirSync(workspaceDir)
  mkdirSync(modulesDir)
  return { root, workspaceDir, modulesDir }
}

const linuxOnly = { skip: process.platform !== 'linux' }
const live = { skip: process.platform !== 'linux' || process.env.RCM_TEST_BWRAP !== '1' }

test('sandbox uses exact read-only mounts, fixed cwd, scrubbed env and argv boundaries', linuxOnly, (t) => {
  const { workspaceDir, modulesDir } = fixture(t)
  const args = ['--ro-bind', '/ignored', '/ignored', 'words; not a command']
  const launch = buildSandboxLaunch({
    workspaceDir, workspaceMode: 'ro', command: SANDBOX_NODE, args, modulesDir, nodeExecutable: process.execPath,
  })
  assert.equal(launch.file, BWRAP)
  assert.deepEqual(launch.env, {})
  const divider = launch.args.indexOf('--')
  const flags = launch.args.slice(0, divider)
  for (const flag of ['--unshare-user', '--disable-userns', '--unshare-pid', '--unshare-ipc', '--unshare-cgroup', '--unshare-net', '--clearenv', '--die-with-parent', '--new-session']) {
    assert.ok(flags.includes(flag), flag)
  }
  assert.ok(!flags.includes('--share-net'))
  assert.ok(!flags.some((flag) => /^--unshare-.*-try$/.test(flag)))
  assert.deepEqual(flags.slice(flags.indexOf(SANDBOX_WORKSPACE) - 2, flags.indexOf(SANDBOX_WORKSPACE) + 1), ['--ro-bind', workspaceDir, SANDBOX_WORKSPACE])
  assert.deepEqual(flags.slice(flags.indexOf(modulesDir) - 1, flags.indexOf(modulesDir) + 2), ['--ro-bind', modulesDir, SANDBOX_MODULES])
  assert.deepEqual(flags.slice(-4), ['--chdir', SANDBOX_WORKSPACE, '--remount-ro', '/'])
  assert.deepEqual(launch.args.slice(divider), ['--', '/usr/bin/prlimit', '--core=0:0', '--nofile=256:256', '--', SANDBOX_NODE, ...args])
})

test('sandbox exposes explicitly selected offline npm tools through the fixed runtime PATH', linuxOnly, (t) => {
  const { root, workspaceDir } = fixture(t)
  const npmDir = path.join(root, 'npm')
  mkdirSync(path.join(npmDir, 'bin'), { recursive: true })
  const args = ['-c', 'npm --version']
  const launch = buildSandboxLaunch({ workspaceDir, command: '/bin/bash', args, nodeExecutable: process.execPath, npmDir })
  const index = launch.args.indexOf(npmDir)
  assert.deepEqual(launch.args.slice(index - 1, index + 8), [
    '--ro-bind', npmDir, '/runtime/npm',
    '--symlink', '/runtime/npm/bin/npm-cli.js', '/runtime/bin/npm',
    '--symlink', '/runtime/npm/bin/npx-cli.js', '/runtime/bin/npx',
  ])
  assert.throws(() => buildSandboxLaunch({ workspaceDir, command: '/bin/bash', npmDir }), /requires the trusted Node/)
})

test('sandbox rejects invalid explicit inputs before starting a child', linuxOnly, (t) => {
  const { root, workspaceDir } = fixture(t)
  const link = path.join(root, 'link')
  symlinkSync(workspaceDir, link, 'dir')
  const valid = { workspaceDir, command: '/bin/bash' }
  assert.throws(() => buildSandboxLaunch({ ...valid, workspaceDir: link }), /canonical directory/)
  assert.throws(() => buildSandboxLaunch({ ...valid, workspaceDir: '/' }), /normalized absolute path/)
  assert.throws(() => buildSandboxLaunch({ ...valid, command: 'bash' }), /normalized absolute path/)
  assert.throws(() => buildSandboxLaunch({ ...valid, command: '/workspace/program' }), /system executable/)
  assert.throws(() => buildSandboxLaunch({ ...valid, args: ['a\0b'] }), /NUL/)
  assert.throws(() => buildSandboxLaunch({ ...valid, modulesDir: workspaceDir }), /overlap/)
  assert.throws(() => buildSandboxLaunch({ ...valid, command: SANDBOX_NODE }), /not configured/)
})

test('live sandbox has private namespaces, supports trusted Node and enforces checkout mount mode', live, (t) => {
  const { root, workspaceDir, modulesDir } = fixture(t)
  const marker = path.join(root, 'broker-marker')
  writeFileSync(marker, 'not mounted')
  writeFileSync(path.join(workspaceDir, 'input.txt'), 'hello')
  writeFileSync(path.join(modulesDir, 'worker.mjs'), `
    import { existsSync, readFileSync, readlinkSync, statfsSync, writeFileSync } from 'node:fs';
    const checks = {
      cwd: process.cwd(),
      hostname: readFileSync('/proc/sys/kernel/hostname', 'utf8').trim(),
      netns: readlinkSync('/proc/self/ns/net'),
      pidns: readlinkSync('/proc/self/ns/pid'),
      userns: readlinkSync('/proc/self/ns/user'),
      brokerMarkerVisible: existsSync(process.argv[2]),
      contents: readFileSync('input.txt', 'utf8'),
      tmpBytes: Number(statfsSync('/tmp').bsize) * Number(statfsSync('/tmp').blocks),
      shmBytes: Number(statfsSync('/dev/shm').bsize) * Number(statfsSync('/dev/shm').blocks),
      noNewPrivileges: /^NoNewPrivs:\\s+1$/m.test(readFileSync('/proc/self/status', 'utf8')),
    };
    for (const [label, file] of Object.entries({ checkout: 'output.txt', modules: '/runtime/modules/output.txt', root: '/output.txt', tmp: '/tmp/output.txt' })) {
      try { writeFileSync(file, 'sandbox write'); checks[label] = true; }
      catch { checks[label] = false; }
    }
    console.log(JSON.stringify(checks));
  `)
  const run = (workspaceMode: 'ro' | 'rw') => {
    const launch = buildSandboxLaunch({
      workspaceDir, workspaceMode, modulesDir, nodeExecutable: process.execPath, command: SANDBOX_NODE,
      args: [`${SANDBOX_MODULES}/worker.mjs`, marker],
    })
    const proc = spawnSync(launch.file, launch.args, { env: launch.env, encoding: 'utf8', timeout: 8_000 })
    assert.ifError(proc.error)
    assert.equal(proc.status, 0, proc.stderr)
    return JSON.parse(proc.stdout)
  }
  const readonly = run('ro')
  for (const ns of ['net', 'pid', 'user']) assert.notEqual(readonly[`${ns}ns`], readlinkSync(`/proc/self/ns/${ns}`))
  assert.deepEqual({ ...readonly, netns: '', pidns: '', userns: '' }, {
    cwd: '/workspace', hostname: 'rcm-worker', netns: '', pidns: '', userns: '',
    brokerMarkerVisible: false, contents: 'hello', tmpBytes: 64 * 1024 * 1024,
    shmBytes: 16 * 1024 * 1024, noNewPrivileges: true,
    checkout: false, modules: false, root: false, tmp: true,
  })
  assert.equal(run('rw').checkout, true)
  assert.equal(readFileSync(path.join(workspaceDir, 'output.txt'), 'utf8'), 'sandbox write')
})


test('pinned checkout uses the validated inode and closes the descriptor in the child', live, (t) => {
  const { workspaceDir: root } = fixture(t)
  const ws = path.join(root, 'ws_' + 'a'.repeat(24))
  const checkout = path.join(ws, 'checkout')
  mkdirSync(checkout, { recursive: true })
  writeFileSync(path.join(checkout, 'marker'), 'pinned\n')
  const fd = pinWorkspaceCheckout(root, checkout)
  try {
    const launch = buildSandboxLaunch({ workspaceDir: checkout, workspaceFd: 3, workspaceMode: 'ro', command: '/bin/bash',
      args: ['--noprofile', '--norc', '-c', 'test ! -e /proc/self/fd/3 && cat marker'] })
    renameSync(checkout, path.join(ws, 'moved'))
    mkdirSync(checkout)
    writeFileSync(path.join(checkout, 'marker'), 'replacement\n')
    const out = spawnSync(launch.file, launch.args, { env: launch.env, stdio: ['ignore','pipe','pipe',fd], encoding: 'utf8', timeout: 8000 })
    assert.equal(out.status, 0, out.stderr)
    assert.equal(out.stdout, 'pinned\n')
    const bad = path.join(root, 'ws_' + 'b'.repeat(24))
    symlinkSync(ws, bad, 'dir')
    assert.throws(() => pinWorkspaceCheckout(root, path.join(bad, 'checkout')))
  } finally { closeSync(fd) }
})
