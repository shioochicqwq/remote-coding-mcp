import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { detectDistro, formatInstallHint, installCommandFor } from '../src/cli/deps.js'
import { LAUNCHD_LABEL, launchdPlistPath, renderLaunchdPlist } from '../src/cli/launchd.js'
import { assertSafePath } from '../src/cli/layout.js'
import { which } from '../src/cli/util.js'
import {
  ModelBrokerClient,
  assertModelBrokerSocketPath,
  isWindowsNamedPipe,
} from '../src/net/model-broker.js'
import { startModelBroker } from '../src/net/model-broker-main.js'
import { withinRoot } from '../src/runtime/job-manager.js'
import { resolveShell } from '../src/runtime/shell.js'

test('resolveShell resolves Linux/macOS bash, PATH bash, sh fallback, and RCM_SHELL', () => {
  const linuxBash = resolveShell({
    platform: 'linux',
    env: { PATH: '/usr/bin:/bin' },
    existsSync: (p) => p === '/bin/bash',
  })
  assert.equal(linuxBash.file, '/bin/bash')
  assert.equal(linuxBash.kind, 'bash')
  assert.deepEqual(linuxBash.argsFor('echo hi'), ['--noprofile', '--norc', '-c', 'echo hi'])

  const macHomebrewBash = resolveShell({
    platform: 'darwin',
    env: { PATH: '/opt/homebrew/bin:/usr/bin' },
    existsSync: (p) => p === '/opt/homebrew/bin/bash',
  })
  assert.equal(macHomebrewBash.file, '/opt/homebrew/bin/bash')
  assert.equal(macHomebrewBash.kind, 'bash')

  const shFallback = resolveShell({
    platform: 'linux',
    env: { PATH: '/usr/bin' },
    existsSync: () => false,
  })
  assert.equal(shFallback.file, '/bin/sh')
  assert.equal(shFallback.kind, 'sh')
  assert.deepEqual(shFallback.argsFor('echo hi'), ['-c', 'echo hi'])

  const customOverride = resolveShell({
    platform: 'darwin',
    env: { RCM_SHELL: '/usr/local/bin/bash', PATH: '/usr/bin' },
    existsSync: (p) => p === '/usr/local/bin/bash',
  })
  assert.equal(customOverride.file, '/usr/local/bin/bash')
})

test('resolveShell on win32 prefers Git Bash, skips System32 WSL bash shim, and falls back to PowerShell', () => {
  const gitBash = resolveShell({
    platform: 'win32',
    env: { PATH: 'C:\\Windows\\System32' },
    existsSync: (p) => p === 'C:\\Program Files\\Git\\bin\\bash.exe',
  })
  assert.equal(gitBash.file, 'C:\\Program Files\\Git\\bin\\bash.exe')
  assert.equal(gitBash.kind, 'bash')
  assert.deepEqual(gitBash.argsFor('pwd'), ['--noprofile', '--norc', '-c', 'pwd'])

  const localAppDataGitBash = resolveShell({
    platform: 'win32',
    env: { LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local', PATH: '' },
    existsSync: (p) => p === 'C:\\Users\\alice\\AppData\\Local\\Programs\\Git\\bin\\bash.exe',
  })
  assert.equal(localAppDataGitBash.file, 'C:\\Users\\alice\\AppData\\Local\\Programs\\Git\\bin\\bash.exe')
  assert.equal(localAppDataGitBash.kind, 'bash')

  // Must skip C:\Windows\System32\bash.exe (WSL shim) and pick Git Bash from PATH instead
  const skipWslShim = resolveShell({
    platform: 'win32',
    env: { PATH: 'C:\\Windows\\System32;D:\\Tools\\Git\\bin' },
    existsSync: (p) => p === 'C:\\Windows\\System32\\bash.exe' || p === 'D:\\Tools\\Git\\bin\\bash.exe',
  })
  assert.equal(skipWslShim.file, 'D:\\Tools\\Git\\bin\\bash.exe')
  assert.equal(skipWslShim.kind, 'bash')

  // When only WSL shim + pwsh.exe exist, skip WSL shim and fall back to pwsh.exe
  const pwshFallback = resolveShell({
    platform: 'win32',
    env: { PATH: 'C:\\Windows\\System32;C:\\Program Files\\PowerShell\\7' },
    existsSync: (p) => p === 'C:\\Windows\\System32\\bash.exe' || p === 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
  })
  assert.equal(pwshFallback.file, 'C:\\Program Files\\PowerShell\\7\\pwsh.exe')
  assert.equal(pwshFallback.kind, 'powershell')
  assert.deepEqual(pwshFallback.argsFor('Get-Location'), ['-NoProfile', '-NonInteractive', '-Command', 'Get-Location'])

  // When nothing exists, fall back to powershell.exe
  const psDefault = resolveShell({
    platform: 'win32',
    env: { PATH: '' },
    existsSync: () => false,
  })
  assert.equal(psDefault.file, 'powershell.exe')
  assert.equal(psDefault.kind, 'powershell')
})

test('withinRoot handles POSIX and Win32 paths, drive case, and traversal rejection', () => {
  // POSIX
  assert.equal(withinRoot('/var/lib/rcm/ws1', '/var/lib/rcm/ws1', 'linux'), true)
  assert.equal(withinRoot('/var/lib/rcm/ws1', '/var/lib/rcm/ws1/src/index.ts', 'linux'), true)
  assert.equal(withinRoot('/var/lib/rcm/ws1', '/var/lib/rcm/ws1-other/a.ts', 'linux'), false)
  assert.equal(withinRoot('/var/lib/rcm/ws1', '/var/lib/rcm/ws1/../secret', 'linux'), false)

  // Win32
  assert.equal(withinRoot('C:\\Users\\dev\\ws1', 'C:\\Users\\dev\\ws1', 'win32'), true)
  assert.equal(withinRoot('C:\\Users\\dev\\ws1', 'c:\\users\\dev\\ws1\\src\\app.ts', 'win32'), true)
  assert.equal(withinRoot('C:\\Users\\dev\\ws1', 'C:\\Users\\dev\\ws1-evil\\a.ts', 'win32'), false)
  assert.equal(withinRoot('C:\\Users\\dev\\ws1', 'C:\\Users\\dev\\ws1\\..\\secret', 'win32'), false)
  assert.equal(withinRoot('C:\\Users\\dev\\ws1', 'D:\\Users\\dev\\ws1\\src', 'win32'), false)
})

test('assertSafePath validates both POSIX and Win32 absolute paths', () => {
  assert.equal(assertSafePath('/opt/remote-coding-mcp', '--prefix', 'linux'), '/opt/remote-coding-mcp')
  assert.throws(() => assertSafePath('relative/path', '--prefix', 'linux'))
  assert.throws(() => assertSafePath('/opt', '--prefix', 'linux'))

  assert.equal(assertSafePath('C:\\rcm\\data', '--data', 'win32'), 'C:\\rcm\\data')
  assert.throws(() => assertSafePath('relative\\path', '--data', 'win32'))
  assert.throws(() => assertSafePath('C:\\', '--data', 'win32'))
  assert.throws(() => assertSafePath('C:\\rcm', '--data', 'win32'))
})

test('which resolves Windows PATHEXT files without requiring POSIX X_OK', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcm-which-win32-'))
  try {
    const cmdFile = path.join(dir, 'mytool.cmd')
    const exeFile = path.join(dir, 'rg.EXE')
    // Intentionally 0o644 (non-executable on POSIX) to verify win32 uses F_OK
    fs.writeFileSync(cmdFile, '@echo off\r\n', { mode: 0o644 })
    fs.writeFileSync(exeFile, 'stub', { mode: 0o644 })

    const foundCmd = which('mytool', {
      platform: 'win32',
      env: { PATH: dir, PATHEXT: '.EXE;.CMD;.BAT;.COM' },
    })
    assert.ok(foundCmd && foundCmd.toLowerCase().endsWith('mytool.cmd'))

    const foundExe = which('rg', {
      platform: 'win32',
      env: { PATH: dir, PATHEXT: '.EXE;.CMD' },
    })
    assert.ok(foundExe && foundExe.endsWith('rg.EXE'))

    const missing = which('nonexistent-rcm-tool', {
      platform: 'win32',
      env: { PATH: dir, PATHEXT: '.EXE;.CMD' },
    })
    assert.equal(missing, null)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('model_broker socket validation and standalone direct UDS mode work without systemd', async () => {
  assert.equal(isWindowsNamedPipe('\\\\.\\pipe\\rcm-model-broker'), true)
  assert.equal(isWindowsNamedPipe('/run/rcm-models.sock'), false)
  assert.throws(() => assertModelBrokerSocketPath('\\\\.\\pipe\\rcm-model-broker'), /unsupported|not supported/i)
  assert.throws(() => assertModelBrokerSocketPath('relative.sock'))
  if (process.platform === 'win32') return
  assert.doesNotThrow(() => assertModelBrokerSocketPath('/tmp/rcm-models.sock'))

  // Keep the path below the shorter macOS sockaddr_un limit.
  const dir = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'rcm-mb-'))
  const sockPath = path.join(dir, 'models.sock')
  const dsKeyFile = path.join(dir, 'ds.key')
  const cpaKeyFile = path.join(dir, 'cpa.key')
  fs.writeFileSync(dsKeyFile, 'ds_test_key_1234567890abcdef\n', { mode: 0o600 })
  fs.writeFileSync(cpaKeyFile, 'cpa_test_key_1234567890abcdef\n', { mode: 0o600 })

  const mockFetch: typeof fetch = async (input) => {
    const url = String(input)
    assert.equal(url, 'https://api.deepseek.com/anthropic/v1/messages')
    return new Response(
      JSON.stringify({
        model: 'deepseek-flash',
        content: [{ type: 'text', text: 'pong-from-standalone-broker' }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }

  const broker = await startModelBroker({
    argv: ['--socket', sockPath, '--deepseek-key-file', dsKeyFile, '--openai-key-file', cpaKeyFile],
    env: {},
    requestFetch: mockFetch,
  })
  try {
    assert.equal(broker.mode, 'socket')
    assert.equal(broker.socketPath, sockPath)
    const stat = fs.lstatSync(sockPath)
    assert.equal(stat.isSocket(), true)
    assert.equal(stat.mode & 0o777, 0o600)

    const client = new ModelBrokerClient(sockPath, 5000)
    const reply = await client.generate({
      model: 'deepseek-v4.1-flash',
      prompt: 'ping',
      max_output_tokens: 32,
    })
    assert.equal(reply, 'pong-from-standalone-broker')
    client.close()
  } finally {
    await broker.close()
    assert.equal(fs.existsSync(sockPath), false)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('renderLaunchdPlist generates valid macOS LaunchAgent XML with escaping', () => {
  const plistPath = launchdPlistPath('/Users/alice')
  assert.equal(plistPath, path.join('/Users/alice', 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`))

  const xml = renderLaunchdPlist({
    nodePath: '/opt/homebrew/bin/node',
    entryScript: '/Users/alice/rcm/dist/src/index.js',
    workingDirectory: '/Users/alice/rcm',
    env: {
      EXEC_BACKEND: 'local',
      ALLOW_UNSANDBOXED_EXEC: '1',
      PUBLIC_BASE_URL: 'https://mcp.example.com?a=1&b=2',
    },
    stdoutLog: '/Users/alice/Library/Application Support/remote-coding-mcp/var/control/logs/launchd-stdout.log',
    stderrLog: '/Users/alice/Library/Application Support/remote-coding-mcp/var/control/logs/launchd-stderr.log',
  })

  assert.match(xml, /<key>Label<\/key>\s*<string>io\.rcm\.server<\/string>/)
  assert.match(xml, /<string>\/opt\/homebrew\/bin\/node<\/string>/)
  assert.match(xml, /<string>--isolated<\/string>/)
  assert.match(xml, /<key>EXEC_BACKEND<\/key>\s*<string>local<\/string>/)
  assert.match(xml, /https:\/\/mcp\.example\.com\?a=1&amp;b=2/)
  assert.match(xml, /<key>RunAtLoad<\/key>\s*<true\/>/)
  assert.match(xml, /<key>KeepAlive<\/key>\s*<true\/>/)
})

test('deps.ts detects Windows and generates winget install hints', () => {
  const info = detectDistro({ platform: 'win32' })
  assert.deepEqual(info, { family: 'windows', id: 'windows', label: 'Windows' })

  const cmd = installCommandFor(['git', 'rg', 'node', 'caddy', 'cloudflared'], { platform: 'win32' })
  assert.match(cmd, /winget install --id Git\.Git -e/)
  assert.match(cmd, /winget install --id BurntSushi\.ripgrep\.MSVC -e/)
  assert.match(cmd, /winget install --id OpenJS\.NodeJS\.LTS -e/)
  assert.match(cmd, /winget install --id CaddyServer\.Caddy -e/)
  assert.match(cmd, /winget install --id Cloudflare\.cloudflared -e/)

  const hint = formatInstallHint('rg', { platform: 'win32' })
  assert.equal(hint, 'Install on Windows: winget install --id BurntSushi.ripgrep.MSVC -e')
})
