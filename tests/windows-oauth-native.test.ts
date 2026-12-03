import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { assertWindowsPrivateFile, assertWindowsPrivatePaths, ensureWindowsPrivateDirectory, takeWindowsForegroundLock, windowsAclCommand } from '../src/platform/windows-acl.js'
import { createManualClient, listManualClients, rotateManualClient, revokeManualClient } from '../src/auth/client-registry.js'
import { loadConfig, assertSafeStartup } from '../src/config.js'
import { startRemoteCodingServer } from '../src/server.js'

test('Windows ACL command serializes paths as data, not PowerShell syntax', () => {
  const paths = ["C:\\Users\\O'Brien 空格\\$x"]
  const script = Buffer.from(windowsAclCommand(paths), 'base64').toString('utf16le')
  const encoded = /FromBase64String\('([^']+)'\)/.exec(script)?.[1]
  assert.ok(encoded)
  assert.deepEqual(JSON.parse(Buffer.from(encoded, 'base64').toString()), { paths, initialize: false })
  assert.equal(script.includes(paths[0]), false)
  assert.ok(script.indexOf('::Administrator') < script.indexOf('ConvertFrom-Json'), 'elevated rejection must not depend on PowerShell module loading')
})

test('Windows OAuth policy requires explicit native full access and separate local paths', () => {
  const cfg = loadConfig({
    host: '127.0.0.1', publicBaseUrl: 'https://mcp.example.test', deploymentProfile: 'isolated',
    authMode: 'oauth21', execBackend: 'local', allowUnsandboxedExec: true, allowWindowsOAuth: true,
    oauthClientRegistry: 'C:\\rcm\\clients', dataDir: 'C:\\rcm\\data', workspaceDir: 'C:\\rcm\\workspaces',
    githubToken: 'fixture-only', githubApiBaseUrl: 'https://api.github.com', allowedRepos: ['demo/repo'],
    runtimeProvider: 'native', runtimeToolMode: 'compatible', enabledRuntimeProviders: ['native'],
    modelBrokerSocket: '', allowProtectedBranchPush: false,
  })
  assert.doesNotThrow(() => assertSafeStartup(cfg, 'win32'))
  for (const patch of [{ allowWindowsOAuth: false }, { allowUnsandboxedExec: false }, { authMode: 'none' as const }, { workspaceDir: cfg.dataDir }, { workspaceDir: cfg.dataDir + '\\nested' }]) {
    assert.throws(() => assertSafeStartup({ ...cfg, ...patch }, 'win32'))
  }
})

test('native Windows ACL, exclusive lifecycle lock and OAuth code exchange/rotation', { skip: process.platform !== 'win32', timeout: 180_000 }, async t => {
  const shell = path.join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const elevated = execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command', '([Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)'], { encoding: 'utf8' }).trim().toLowerCase() === 'true'
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm win ACL 空格 '))
  t.after(() => fs.rm(parent, { recursive: true, force: true, maxRetries: 3 }))
  const root = path.join(parent, 'private')
  if (elevated) {
    assert.throws(() => ensureWindowsPrivateDirectory(root), /non-elevated Windows user/)
    t.diagnostic('Elevated runner: rejection tested; non-elevated OAuth/ACL round trip requires a standard-user runner.')
    return
  }
  ensureWindowsPrivateDirectory(root)
  const registry = path.join(root, 'clients'), dataDir = path.join(root, 'data'), workspaceDir = path.join(root, 'workspaces')
  for (const dir of [registry, dataDir, workspaceDir]) ensureWindowsPrivateDirectory(dir)
  const release = takeWindowsForegroundLock(root)
  assert.throws(() => takeWindowsForegroundLock(root), /active or interrupted/)
  release()
  const callback = 'https://client.example.test/return'
  const secretFile = path.join(root, 'credentials.json')
  const id = await createManualClient(registry, 'Fixture', callback, secretFile)
  assertWindowsPrivateFile(secretFile)
  assert.equal((await listManualClients(registry))[0].clientId, id)
  const config = loadConfig({
    host: '127.0.0.1', port: 0, publicBaseUrl: 'https://mcp.example.test', deploymentProfile: 'isolated',
    authMode: 'oauth21', execBackend: 'local', allowUnsandboxedExec: true, allowWindowsOAuth: true,
    oauthClientRegistry: registry, dataDir, workspaceDir, githubToken: 'fixture-only', githubApiBaseUrl: 'https://api.github.com',
    allowedRepos: ['demo/repo'], runtimeProvider: 'native', runtimeToolMode: 'compatible', enabledRuntimeProviders: ['native'],
    modelBrokerSocket: '', allowProtectedBranchPush: false,
  })
  const app = await startRemoteCodingServer(config)
  try {
    const secret = JSON.parse(await fs.readFile(secretFile, 'utf8')).client_secret
    const verifier = crypto.randomBytes(32).toString('base64url')
    const request = new URLSearchParams({ client_id: id, redirect_uri: callback, response_type: 'code', code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', state: 'fixture' })
    const auth = await fetch(app.baseUrl + '/oauth/authorize?' + request, { redirect: 'manual' })
    assert.equal(auth.status, 302)
    const code = new URL(auth.headers.get('location')!).searchParams.get('code')!
    const exchange = await fetch(app.baseUrl + '/oauth/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: id, client_secret: secret, redirect_uri: callback, code_verifier: verifier }) })
    assert.equal(exchange.status, 200)
    const { access_token } = await exchange.json() as { access_token: string }
    const requestMcp = () => fetch(app.baseUrl + '/mcp', { headers: { Authorization: 'Bearer ' + access_token } })
    assert.equal((await requestMcp()).status, 405)
    await rotateManualClient(registry, id, callback, path.join(root, 'rotated.json'))
    assert.equal((await requestMcp()).status, 401)
    await revokeManualClient(registry, id)
    assert.equal((await listManualClients(registry)).length, 0)
  } finally { await app.close() }
  // Grant Everyone read rights to a disposable fixture; verifier must fail closed.
  const bad = path.join(root, 'unsafe.txt')
  await fs.writeFile(bad, 'fixture')
  execFileSync(path.join(process.env.SystemRoot!, 'System32', 'icacls.exe'), [bad, '/grant', '*S-1-1-0:(R)'], { stdio: 'pipe' })
  assert.throws(() => assertWindowsPrivatePaths([bad]), /ACL entry|Command failed/)
})
