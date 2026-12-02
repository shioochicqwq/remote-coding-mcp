import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const launcher = fileURLToPath(new URL('./launch', import.meta.url))
const configured = !!process.env.DSH_CLI_PATH && !!process.env.DSH_PARETO_PATH
const requiredTools = ['read', 'write', 'edit', 'bash']
const legacyTools = ['read', 'write', 'edit', 'batch_edit', 'bash']
const joined = (result) => result.content.map((block) => {
  assert.equal(block.type, 'text')
  return block.text
}).join('\n')

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'rcm-dsh-smoke-'))
  const workspace = join(root, 'workspace')
  const home = join(root, 'dsh-home')
  await mkdir(workspace)
  await mkdir(home, { mode: 0o700 })
  const env = {
    DSH_CLI_PATH: process.env.DSH_CLI_PATH,
    DSH_PARETO_PATH: process.env.DSH_PARETO_PATH,
    ...(process.env.DSH_NODE_PATH ? { DSH_NODE_PATH: process.env.DSH_NODE_PATH } : {}),
    DSH_HOME: home,
    DSH_WORKSPACE: workspace,
    DEEPSEEK_API_KEY: 'not-a-credential',
    GITHUB_TOKEN: 'not-a-token',
    NODE_OPTIONS: '--not-a-real-node-option',
  }
  const outside = join(root, 'outside.txt')
  await writeFile(outside, 'outside fixture\n')
  await writeFile(join(workspace, '.env'), 'BRIDGE_TRAP=workspace-dotenv\n')
  await symlink(outside, join(workspace, 'outside-link'))
  const child = spawn(launcher, ['--profile', 'rcm-coding-mcp', '--preset', 'pareto'], { cwd: workspace, env })
  const closed = once(child, 'close')
  const pending = new Map()
  let diagnostics = ''
  let seq = 0
  child.stderr.setEncoding('utf8').on('data', (chunk) => { diagnostics += chunk })
  const lines = createInterface({ input: child.stdout })
  let streamError
  lines.on('line', (line) => {
    try {
      const response = JSON.parse(line)
      const request = pending.get(response.id)
      if (request) {
        pending.delete(response.id)
        request.resolve(response)
      }
    } catch (error) {
      streamError = error
      for (const request of pending.values()) request.reject(error)
    }
  })
  child.on('close', () => {
    for (const request of pending.values()) request.reject(new Error(`Bridge disconnected: ${diagnostics}`))
  })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await closed
    // The only cleanup target is the exact root created by mkdtemp above.
    await rm(root, { recursive: true, force: true })
  })
  function notify(method) { child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`) }
  async function request(method, params) {
    if (streamError) throw streamError
    const id = ++seq
    const promise = new Promise((resolve, reject) => { pending.set(id, { resolve, reject }) })
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    const timer = setTimeout(() => pending.get(id)?.reject(new Error(`No response to ${method}: ${diagnostics}`)), 5000)
    try {
      const response = await promise
      assert.equal(response.jsonrpc, '2.0')
      assert.ok(!response.error, JSON.stringify(response.error))
      return response.result
    } finally {
      clearTimeout(timer)
      pending.delete(id)
    }
  }
  const init = await request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'bridge-smoke', version: '1' } })
  assert.equal(init.protocolVersion, '2025-11-25')
  assert.equal(init.serverInfo.name, 'dsh-coding-mcp-bridge')
  notify('notifications/initialized')
  return { workspace, home, child, closed, request, diagnostics: () => diagnostics }
}

test('real model-free DSH/Pareto tool calls and clean EOF', { skip: !configured }, async (t) => {
  const { workspace, home, child, request, closed, diagnostics } = await fixture(t)
  const listed = await request('tools/list')
  const listedNames = listed.tools.map((tool) => tool.name)
  const hasLegacyBatchEdit = listedNames.includes('batch_edit')
  assert.deepEqual(listedNames, hasLegacyBatchEdit ? legacyTools : requiredTools)
  const batchToolName = hasLegacyBatchEdit ? 'batch_edit' : 'edit'
  const bash = listed.tools.at(-1)
  assert.deepEqual([...bash.inputSchema.required].sort(), ['command', 'description'])
  assert.equal(bash.annotations.openWorldHint, true)
  assert.deepEqual(Object.keys(bash.inputSchema.properties).sort(), ['command', 'description', 'timeoutMs', 'workdir'])
  const call = (name, args) => request('tools/call', { name, arguments: args })
  const file_path = 'fixture.txt'
  assert.match(joined(await call('write', { file_path, content: 'a\nb\n' })), /Created file/)
  assert.match(joined(await call('edit', { file_path, old_string: 'a', new_string: 'c' })), /[sS]uccess|[rR]eplace|[eE]dit/)
  assert.match(joined(await call(batchToolName, { file_path, edits: [
    { old_string: 'c', new_string: 'd' }, { old_string: 'b', new_string: 'e' },
  ] })), /Applied 2 atomic edit\(s\)/)
  assert.equal(await readFile(join(workspace, file_path), 'utf8'), 'd\ne\n')
  const read = await call('read', { file_path, offset: 2, limit: 1 })
  assert.ok(!read.isError)
  assert.match(joined(read), /2[:|\s]+e/)
  const failed = await call(batchToolName, { file_path, edits: [
    { old_string: 'd', new_string: 'not-committed' }, { old_string: 'missing', new_string: 'no' },
  ] })
  assert.equal(failed.isError, true)
  assert.match(joined(failed), /Edit #2/)
  assert.equal(await readFile(join(workspace, file_path), 'utf8'), 'd\ne\n')
  for (const file_path of ['../outside.txt', 'outside-link']) {
    assert.equal((await call('read', { file_path })).isError, true)
  }
  await mkdir(join(workspace, '~'))
  await writeFile(join(workspace, '~', 'literal.txt'), 'literal tilde fixture\n')
  assert.match(joined(await call('read', { file_path: '~/literal.txt' })), /literal tilde fixture/)
  const output = await call('bash', {
    command: 'printf "%s:%s:%s:%s\\n" "$PWD" "${BRIDGE_TRAP:-unset}" "${GITHUB_TOKEN:-unset}" "${DEEPSEEK_API_KEY:-unset}"',
    description: 'Print benign fixture for cwd and credential isolation',
  })
  assert.ok(!output.isError)
  assert.ok(joined(output).includes(`${workspace}:unset:unset:unset`), joined(output))
  for (const forbidden of [{ run_in_background: true }, { justification: 'test' }, { sandbox_permissions: 'read-only' }, { workdir: '..' }]) {
    assert.equal((await call('bash', { command: ':', description: 'No-op', ...forbidden })).isError, true)
  }
  for (const unknown of ['job_list', 'web_fetch', 'apply_patch', 'read_image']) {
    assert.equal((await call(unknown, {})).isError, true)
  }
  assert.match(joined(await call('bash', { command: 'sleep 3', description: 'Check foreground deadline', timeoutMs: 50 })), /timed out|timeout|time limit/i)
  assert.ok(!((await call('bash', { command: ':', description: 'Check bridge remains usable after timeout' })).isError))
  assert.equal(JSON.parse(await readFile(join(home, 'profiles', 'rcm-coding-mcp', 'package.json'), 'utf8')).dsh.profile.bundles[0], 'dsh-coding-mcp-bridge')
  child.stdin.end()
  assert.deepEqual(await closed, [0, null])
  assert.equal(diagnostics(), '')
})

test('EOF cancels a managed foreground process', { skip: !configured }, async (t) => {
  const { workspace, child, request, closed } = await fixture(t)
  const call = request('tools/call', { name: 'bash', arguments: {
    command: 'printf "%s\\n" "$$" > foreground.pid; exec sleep 15', description: 'Check managed foreground shutdown',
  } })
  // Install a rejection observer before closing stdin; this in-flight response
  // is always lost by design when the client disconnects.
  const interrupted = assert.rejects(call, /disconnected/)
  let pid
  for (let attempt = 0; attempt < 100; attempt++) {
    try { pid = Number((await readFile(join(workspace, 'foreground.pid'), 'utf8')).trim()) } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    if (pid > 0) break
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.ok(pid > 0, 'command actually started')
  assert.doesNotThrow(() => process.kill(pid, 0))
  child.stdin.end()
  assert.deepEqual(await closed, [0, null])
  await interrupted
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
})
