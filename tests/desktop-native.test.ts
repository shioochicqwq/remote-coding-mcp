// Run on real macOS/Windows CI hosts, not only with mocked process.platform.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { randomBytes } from 'node:crypto'
import { loadConfig } from '../src/config.js'
import { startRemoteCodingServer } from '../src/server.js'
import { resolveLayout } from '../src/cli/layout.js'
import { renderLaunchdEnvironment, renderLaunchdPlist } from '../src/cli/launchd.js'
import { resolveShell } from '../src/runtime/shell.js'

test('native user-mode MCP handshake, real Git clone, file tools and shell on desktop host', { timeout: 60_000 }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm desktop 空格 '))
  let server: Awaited<ReturnType<typeof startRemoteCodingServer>> | undefined
  t.after(async () => {
    try { await server?.close() } finally { await fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }) }
  })
  const layout = resolveLayout({ prefix: path.join(root, 'app'), etc: path.join(root, 'etc'), varRoot: path.join(root, 'var') })
  const repo = 'demo/desktop'
  const seed = path.join(root, 'seed')
  const bare = path.join(root, 'origin.git')
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe', timeout: 15_000 })
  git('init', '--initial-branch=main', seed)
  await fs.writeFile(path.join(seed, 'note.txt'), 'desktop fixture\n')
  git('-C', seed, 'add', 'note.txt')
  git('-C', seed, '-c', 'user.name=Desktop Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'seed')
  git('clone', '--bare', seed, bare)
  const bearerToken = randomBytes(32).toString('hex')
  const config = loadConfig({
    host: '127.0.0.1', port: 0, publicBaseUrl: 'http://127.0.0.1',
    dataDir: layout.dataDir, workspaceDir: layout.workspaceDir,
    deploymentProfile: 'development', execBackend: 'local',
    authMode: 'bearer', bearerToken, allowedRepos: [repo], githubToken: '',
    runtimeProvider: 'native', runtimeToolMode: 'compatible', enabledRuntimeProviders: ['native'],
    maxJobTimeoutMs: 15_000, modelBrokerSocket: '',
  })
  const app = await startRemoteCodingServer(config)
  server = app
  const ws = await app.workspaces.openWorkspace({ repository: repo, task: 'desktop smoke', remoteUrlOverride: bare })
  type RpcResult = { serverInfo?: { name?: string }; tools?: Array<{ name: string }>; content?: Array<{ text?: string }>; isError?: boolean }
  const rpc = async (method: string, params: Record<string, unknown>, auth = true): Promise<RpcResult> => {
    const response = await fetch(app.baseUrl + '/mcp/native', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(auth ? { Authorization: 'Bearer ' + bearerToken } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(10_000),
    })
    if (!auth) { assert.equal(response.status, 401); return {} }
    assert.equal(response.status, 200, method)
    const result = await response.json() as { result?: RpcResult; error?: unknown }
    assert.ok(result.result, JSON.stringify(result.error))
    return result.result
  }
  await rpc('tools/list', {}, false)
  const init = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'desktop-ci', version: '1.0.0' } })
  assert.equal(init.serverInfo?.name, 'remote-coding-mcp')
  const tools = await rpc('tools/list', {})
  for (const name of ['read', 'batch_edit', 'exec', 'job_status']) assert.ok(tools.tools?.some(tool => tool.name === name), name)
  const read = await rpc('tools/call', { name: 'read', arguments: { workspace_id: ws.id, file_path: 'note.txt' } })
  assert.match(read.content?.[0]?.text ?? '', /desktop fixture/)
  const edit = await rpc('tools/call', { name: 'batch_edit', arguments: { workspace_id: ws.id, file_path: 'note.txt', edits: [{ old_string: 'desktop fixture', new_string: 'desktop updated' }] } })
  assert.equal(Boolean(edit.isError), false, edit.content?.[0]?.text)
  assert.match(await fs.readFile(path.join(ws.checkoutDir, 'note.txt'), 'utf8'), /desktop updated/)
  const shell = resolveShell()
  const command = shell.kind === 'powershell' ? "Write-Output 'rcm-desktop-ok'" : "printf 'rcm-desktop-ok\\n'"
  const job = await app.jobs.execCommand({ workspaceId: ws.id, command, syncWaitMs: 10_000 })
  assert.equal(job.job.status, 'succeeded', job.output)
  assert.match(job.output, /rcm-desktop-ok/)
})

test('macOS native plutil validates generated LaunchAgent', { skip: process.platform !== 'darwin' }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm plist '))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const plist = path.join(root, 'rcm.plist')
  const xml = renderLaunchdPlist({
    nodePath: process.execPath, entryScript: path.join(root, 'entry & file.js'),
    workingDirectory: root, env: renderLaunchdEnvironment({ ALLOW_PUBLIC_MACOS: '1' }, path.join(root, 'credentials')),
    stdoutLog: path.join(root, 'out.log'), stderrLog: path.join(root, 'err.log'),
  })
  await fs.writeFile(plist, xml)
  execFileSync('/usr/bin/plutil', ['-lint', plist], { stdio: 'pipe' })
})
