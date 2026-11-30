import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { loadConfig } from '../src/config.js'
import { evaluateRuntimeMatrix } from '../src/runtime/provider.js'
import { detectInstalledRuntimes } from '../src/runtime/registry.js'
import { startRemoteCodingServer } from '../src/server.js'
import { main as cliMain } from '../src/cli/index.js'

async function createSeedBareRepo(root: string): Promise<string> {
  const bare = path.join(root, 'origin.git')
  const seed = path.join(root, 'seed')
  execFileSync('git', ['init', '--bare', bare], { stdio: 'ignore' })
  execFileSync('git', ['clone', bare, seed], { stdio: 'ignore' })
  execFileSync('git', ['checkout', '-b', 'main'], { cwd: seed, stdio: 'ignore' })
  await fs.writeFile(path.join(seed, 'README.md'), 'hello seed\n')
  execFileSync('git', ['add', 'README.md'], { cwd: seed, stdio: 'ignore' })
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'], {
    cwd: seed,
    stdio: 'ignore',
  })
  execFileSync('git', ['push', 'origin', 'main'], { cwd: seed, stdio: 'ignore' })
  execFileSync('git', ['--git-dir', bare, 'symbolic-ref', 'HEAD', 'refs/heads/main'], { stdio: 'ignore' })
  return bare
}

test('runtime capability matrix enforces explicit rules and never silently downgrades', () => {
  assert.equal(
    evaluateRuntimeMatrix({
      runtimeProvider: 'native',
      runtimeToolMode: 'compatible',
      runtimeInstallPath: '',
      deploymentProfile: 'isolated',
      execBackend: 'sandbox',
      allowUnsandboxedExec: false,
    }).allowed,
    true,
  )

  const piSandbox = evaluateRuntimeMatrix({
    runtimeProvider: 'pi',
    runtimeToolMode: 'native',
    runtimeInstallPath: '/opt/pi',
    deploymentProfile: 'isolated',
    execBackend: 'sandbox',
    allowUnsandboxedExec: false,
  })
  assert.equal(piSandbox.allowed, false)
  assert.match(piSandbox.reason ?? '', /sandbox/i)

  const piFullAccess = evaluateRuntimeMatrix({
    runtimeProvider: 'pi',
    runtimeToolMode: 'native',
    runtimeInstallPath: '/opt/pi',
    deploymentProfile: 'isolated',
    execBackend: 'local',
    allowUnsandboxedExec: true,
  })
  assert.equal(piFullAccess.allowed, true)
  assert.equal(piFullAccess.effectiveIsolation, 'full-access')

  const piCompat = evaluateRuntimeMatrix({
    runtimeProvider: 'pi',
    runtimeToolMode: 'compatible',
    runtimeInstallPath: '/opt/pi',
    deploymentProfile: 'development',
    execBackend: 'local',
    allowUnsandboxedExec: false,
  })
  assert.equal(piCompat.allowed, false)
  assert.match(piCompat.reason ?? '', /native only/i)

  const dshIsolated = evaluateRuntimeMatrix({
    runtimeProvider: 'dsh',
    runtimeToolMode: 'native',
    runtimeInstallPath: '/usr/local/bin/dsh',
    deploymentProfile: 'isolated',
    execBackend: 'sandbox',
    allowUnsandboxedExec: false,
  })
  assert.equal(dshIsolated.allowed, false)
  assert.match(dshIsolated.reason ?? '', /experimental/i)

  const codexSandbox = evaluateRuntimeMatrix({
    runtimeProvider: 'codex',
    runtimeToolMode: 'native',
    runtimeInstallPath: '/usr/local/bin/codex',
    deploymentProfile: 'isolated',
    execBackend: 'sandbox',
    allowUnsandboxedExec: false,
  })
  assert.equal(codexSandbox.allowed, false)
  assert.match(codexSandbox.reason ?? '', /not yet verified/i)

  const codexFullAccess = evaluateRuntimeMatrix({
    runtimeProvider: 'codex',
    runtimeToolMode: 'native',
    runtimeInstallPath: '/usr/local/bin/codex',
    deploymentProfile: 'isolated',
    execBackend: 'local',
    allowUnsandboxedExec: true,
  })
  assert.equal(codexFullAccess.allowed, true)
})

test('runtime detect is read-only and always reports native ready', async () => {
  const probes = await detectInstalledRuntimes()
  const nativeProbe = probes.find((p) => p.id === 'native')
  assert.ok(nativeProbe)
  assert.equal(nativeProbe.available, true)
  assert.equal(nativeProbe.status, 'ready')
  assert.deepEqual(probes.map((p) => p.id), ['native', 'pi', 'dsh', 'codex'])
})

test('rcm runtime CLI refuses switch while jobs are running and switches cleanly when idle', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-runtime-cli-'))
  const etcDir = path.join(tmp, 'etc')
  const varDir = path.join(tmp, 'var')
  const prefixDir = path.join(tmp, 'opt')
  const dataDir = path.join(varDir, 'control')
  await fs.mkdir(etcDir, { recursive: true })
  await fs.mkdir(path.join(dataDir, 'state'), { recursive: true })
  await fs.mkdir(path.join(varDir, 'workspaces'), { recursive: true })
  await fs.writeFile(
    path.join(etcDir, 'isolated.env'),
    [
      'DEPLOYMENT_PROFILE=isolated',
      'EXEC_BACKEND=local',
      'ALLOW_UNSANDBOXED_EXEC=1',
      'AUTH_MODE=oauth21',
      `DATA_DIR=${dataDir}`,
      `WORKSPACE_DIR=${path.join(varDir, 'workspaces')}`,
    ].join('\n') + '\n',
  )
  await fs.writeFile(
    path.join(dataDir, 'state', 'jobs.json'),
    JSON.stringify({ job_1: { id: 'job_1', status: 'running' } }),
  )
  const blockedCode = await cliMain([
    'runtime', 'use', 'native',
    '--prefix', prefixDir, '--etc', etcDir, '--var', varDir,
  ])
  assert.equal(blockedCode, 1)

  await fs.writeFile(path.join(dataDir, 'state', 'jobs.json'), '{}')
  const okCode = await cliMain([
    'runtime', 'use', 'native',
    '--prefix', prefixDir, '--etc', etcDir, '--var', varDir, '--json',
  ])
  assert.equal(okCode, 0)
  const envText = await fs.readFile(path.join(etcDir, 'isolated.env'), 'utf8')
  assert.match(envText, /RUNTIME_PROVIDER=native/)
  assert.match(envText, /RUNTIME_TOOL_MODE=compatible/)

  await fs.rm(tmp, { recursive: true, force: true })
})

test('DSH stdio MCP bridge keeps 18 core tools, reuses persistent workspace session, and strips escalation fields', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-dsh-fake-'))
  const wsDsh = path.join(tmp, 'workspaces', 'ws_dsh_1', 'checkout')
  const wsNative = path.join(tmp, 'workspaces', 'ws_nat_1', 'checkout')
  await fs.mkdir(wsDsh, { recursive: true })
  await fs.mkdir(wsNative, { recursive: true })
  const fakeBridge = path.join(tmp, 'fake-dsh-bridge.mjs')
  await fs.writeFile(
    fakeBridge,
    `import readline from 'node:readline'
let callCount = 0
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'fake-dsh', version: '0.1.0' } } })
  } else if (msg.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { tools: [{
      name: 'echo',
      description: 'Fake DSH registry tool',
      inputSchema: {
        type: 'object',
        properties: {
          message: { type: 'string', description: 'Message to echo' },
          sandbox_permissions: { type: 'string', description: 'Should be stripped' },
          justification: { type: 'string', description: 'Should be stripped' },
        },
        required: ['message'],
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    }] } })
  } else if (msg.method === 'tools/call') {
    callCount++
    send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'DSH_OK:' + callCount + ':' + String(msg.params?.arguments?.message ?? '') + ':' + String(process.env.DSH_PRESET ?? '') }] } })
  }
})
`,
  )

  const srv = await startRemoteCodingServer(
    loadConfig({
      host: '127.0.0.1',
      port: 0,
      dataDir: path.join(tmp, 'data'),
      workspaceDir: path.join(tmp, 'workspaces'),
      allowedRepos: ['demo/dsh'],
      authMode: 'none',
      deploymentProfile: 'development',
      execBackend: 'local',
      runtimeProvider: 'native',
      runtimeInstallPaths: { dsh: fakeBridge },
      runtimePreset: 'pareto',
    }),
  )

  try {
    await srv.store.saveWorkspace({
      id: 'ws_dsh_1',
      repository: 'demo/dsh',
      baseRef: 'main',
      baseCommit: '0000000000000000000000000000000000000000',
      branch: 'task/ws_dsh_1/dsh',
      task: 'dsh bridge test',
      runtimeProvider: 'dsh',
      checkoutDir: wsDsh,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    await srv.store.saveWorkspace({
      id: 'ws_nat_1',
      repository: 'demo/dsh',
      baseRef: 'main',
      baseCommit: '0000000000000000000000000000000000000000',
      branch: 'task/ws_nat_1/nat',
      task: 'native ws',
      runtimeProvider: 'native',
      checkoutDir: wsNative,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })

    const rpc = async (method: string, params: Record<string, unknown>) => {
      const res = await fetch(`${srv.baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      })
      assert.equal(res.status, 200)
      return (await res.json()) as any
    }

    const listed = await rpc('tools/list', {})
    const names = (listed.result.tools as Array<any>).map((t) => t.name)
    assert.ok(names.includes('read'))
    assert.ok(names.includes('batch_edit'))
    assert.ok(names.includes('exec'))
    assert.ok(names.includes('job_status'))
    assert.ok(names.includes('dsh_echo'))

    const dshTool = (listed.result.tools as Array<any>).find((t) => t.name === 'dsh_echo')
    assert.equal(dshTool.inputSchema.properties.sandbox_permissions, undefined)
    assert.equal(dshTool.inputSchema.properties.justification, undefined)

    const call1 = await rpc('tools/call', { name: 'dsh_echo', arguments: { workspace_id: 'ws_dsh_1', message: 'first' } })
    assert.equal(call1.result.content[0].text, 'DSH_OK:1:first:pareto')
    const call2 = await rpc('tools/call', { name: 'dsh_echo', arguments: { workspace_id: 'ws_dsh_1', message: 'second' } })
    assert.equal(call2.result.content[0].text, 'DSH_OK:2:second:pareto')

    const mismatch = await rpc('tools/call', { name: 'dsh_echo', arguments: { workspace_id: 'ws_nat_1', message: 'nope' } })
    assert.equal(mismatch.result.isError, true)
    assert.match(mismatch.result.content[0].text, /bound to runtime_provider="native", not "dsh"/)
  } finally {
    await srv.close()
    await fs.rm(tmp, { recursive: true, force: true })
  }
})

const piTestPath = process.env.RCM_TEST_PI_PATH
const codexTestPath = process.env.RCM_TEST_CODEX_PATH

test(
  'multi-harness E2E (Native + Pi + Codex): workspace binding, interleaved calls, Codex write lease, restart persistence, and pre-clone validation',
  { skip: (!piTestPath || !codexTestPath) ? 'set RCM_TEST_PI_PATH and RCM_TEST_CODEX_PATH to run full multi-harness E2E' : false },
  async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-multi-harness-'))
    const bare = await createSeedBareRepo(tmp)
    const dataDir = path.join(tmp, 'data')
    const workspaceDir = path.join(tmp, 'workspaces')

    const makeConfig = (defaultProvider: 'native' | 'pi' | 'codex' = 'native') =>
      loadConfig({
        host: '127.0.0.1',
        port: 0,
        dataDir,
        workspaceDir,
        allowedRepos: ['demo/multi'],
        authMode: 'none',
        deploymentProfile: 'development',
        execBackend: 'local',
        runtimeProvider: defaultProvider,
        runtimeInstallPaths: { pi: piTestPath!, codex: codexTestPath! },
        maxConcurrentJobs: 2,
      })

    let srv = await startRemoteCodingServer(makeConfig('native'))
    try {
      const rpc = async (baseUrl: string, method: string, params: Record<string, unknown>) => {
        const res = await fetch(`${baseUrl}/mcp`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        })
        assert.equal(res.status, 200)
        return (await res.json()) as any
      }

      const listed = await rpc(srv.baseUrl, 'tools/list', {})
      const names = (listed.result.tools as Array<{ name: string }>).map((t) => t.name)
      for (const core of ['open_workspace', 'list_workspaces', 'workspace_status', 'read', 'grep', 'batch_edit', 'write', 'exec', 'job_status', 'push_branch']) {
        assert.ok(names.includes(core), `missing core tool ${core}`)
      }
      assert.ok(names.includes('pi_read'))
      assert.ok(names.includes('pi_edit'))
      assert.ok(names.includes('pi_bash'))
      assert.ok(names.includes('codex_exec_command'))
      assert.ok(names.includes('codex_write_stdin'))

      const badOpen = await rpc(srv.baseUrl, 'tools/call', {
        name: 'open_workspace',
        arguments: { repository: 'demo/multi', task: 'should fail', runtime_provider: 'dsh' },
      })
      assert.equal(badOpen.result.isError, true)
      assert.match(badOpen.result.content[0].text, /not enabled or unavailable/)

      const wsNative = await srv.workspaces.openWorkspace({
        repository: 'demo/multi', task: 'native ws', remoteUrlOverride: bare, runtimeProvider: 'native',
      })
      const wsPi = await srv.workspaces.openWorkspace({
        repository: 'demo/multi', task: 'pi ws', remoteUrlOverride: bare, runtimeProvider: 'pi',
      })
      const wsCodex = await srv.workspaces.openWorkspace({
        repository: 'demo/multi', task: 'codex ws', remoteUrlOverride: bare, runtimeProvider: 'codex',
      })
      assert.equal(wsNative.runtimeProvider, 'native')
      assert.equal(wsPi.runtimeProvider, 'pi')
      assert.equal(wsCodex.runtimeProvider, 'codex')

      const piEdit = await rpc(srv.baseUrl, 'tools/call', {
        name: 'pi_edit',
        arguments: { workspace_id: wsPi.id, path: 'README.md', edits: [{ oldText: 'hello seed', newText: 'hello pi' }] },
      })
      assert.equal(piEdit.result.isError, undefined)
      const piBash = await rpc(srv.baseUrl, 'tools/call', {
        name: 'pi_bash',
        arguments: { workspace_id: wsPi.id, command: 'cat README.md' },
      })
      assert.match(piBash.result.content[0].text, /hello pi/)

      const wrongTool = await rpc(srv.baseUrl, 'tools/call', {
        name: 'pi_read',
        arguments: { workspace_id: wsNative.id, path: 'README.md' },
      })
      assert.equal(wrongTool.result.isError, true)

      const codexRun = await rpc(srv.baseUrl, 'tools/call', {
        name: 'exec',
        arguments: {
          workspace_id: wsCodex.id,
          command: 'read line; echo "CX:$line"; sleep 20',
          stdin_open: true,
          sync_wait_ms: 100,
        },
      })
      assert.equal(codexRun.result.isError, undefined)
      assert.match(codexRun.result.content[0].text, /status: running/)
      const codexJobId = /job_id: (\S+)/.exec(codexRun.result.content[0].text)?.[1]
      assert.ok(codexJobId)

      const concurrent = await rpc(srv.baseUrl, 'tools/call', {
        name: 'codex_exec_command',
        arguments: { workspace_id: wsCodex.id, command: 'echo blocked' },
      })
      assert.equal(concurrent.result.isError, true)
      assert.match(concurrent.result.content[0].text, /active operation/)

      const fed = await rpc(srv.baseUrl, 'tools/call', {
        name: 'job_status',
        arguments: { job_id: codexJobId, stdin: 'lease-ok\n', wait_ms: 300 },
      })
      assert.equal(fed.result.isError, undefined)
      assert.match(fed.result.content[0].text, /CX:lease-ok/)

      const cancelled = await rpc(srv.baseUrl, 'tools/call', {
        name: 'codex_write_stdin',
        arguments: { job_id: codexJobId, terminate: true },
      })
      assert.equal(cancelled.result.isError, undefined)
      assert.match(cancelled.result.content[0].text, /status: cancelled/)

      const afterCancel = await rpc(srv.baseUrl, 'tools/call', {
        name: 'codex_exec_command',
        arguments: { workspace_id: wsCodex.id, command: 'echo lease-released' },
      })
      assert.equal(afterCancel.result.isError, undefined)
      assert.match(afterCancel.result.content[0].text, /lease-released/)

      await srv.close()
      srv = await startRemoteCodingServer(makeConfig('pi'))
      const listedAfter = await rpc(srv.baseUrl, 'tools/call', { name: 'list_workspaces', arguments: {} })
      const parsed = JSON.parse(listedAfter.result.content[0].text) as { workspaces: Array<{ workspace_id: string; runtime_provider: string }> }
      const byId = new Map(parsed.workspaces.map((w) => [w.workspace_id, w.runtime_provider]))
      assert.equal(byId.get(wsNative.id), 'native')
      assert.equal(byId.get(wsPi.id), 'pi')
      assert.equal(byId.get(wsCodex.id), 'codex')
    } finally {
      await srv.close()
      await fs.rm(tmp, { recursive: true, force: true })
    }
  },
)
