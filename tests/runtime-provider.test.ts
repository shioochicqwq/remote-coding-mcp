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

  // Pi rejects isolated + sandbox until Pi's own sandbox is verified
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

  // Pi allows explicit full-access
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
  assert.match(dshIsolated.reason ?? '', /sandbox/i)
  for (const [execBackend, allowUnsandboxedExec, expected] of [
    ['local', true, true], ['local', false, false], ['podman', true, false],
  ] as const) {
    assert.equal(evaluateRuntimeMatrix({
      runtimeProvider: 'dsh', runtimeToolMode: 'native', runtimeInstallPath: '/opt/dsh/launch',
      deploymentProfile: 'isolated', execBackend, allowUnsandboxedExec,
    }).allowed, expected)
  }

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

test('DSH endpoint exposes only unprefixed DSH tools, reuses persistent workspace session, and strips escalation fields', async () => {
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

    const rpc = async (endpoint: string, method: string, params: Record<string, unknown>) => {
      const res = await fetch(`${srv.baseUrl}${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      })
      assert.equal(res.status, 200)
      return (await res.json()) as any
    }

    // /mcp/dsh exposes ONLY unprefixed DSH tools + workspace/GitHub control tools (no native coding tools, no dsh_ prefix)
    const dshListed = await rpc('/mcp/dsh', 'tools/list', {})
    const dshNames = (dshListed.result.tools as Array<any>).map((t) => t.name)
    assert.ok(dshNames.includes('echo'))
    assert.ok(dshNames.includes('open_workspace'))
    assert.ok(dshNames.includes('push_branch'))
    assert.ok(!dshNames.includes('dsh_echo'))
    assert.ok(!dshNames.includes('read'))
    assert.ok(!dshNames.includes('batch_edit'))
    assert.ok(!dshNames.includes('exec'))
    assert.ok(!dshNames.includes('job_status'))

    const dshTool = (dshListed.result.tools as Array<any>).find((t) => t.name === 'echo')
    assert.equal(dshTool.inputSchema.properties.sandbox_permissions, undefined)
    assert.equal(dshTool.inputSchema.properties.justification, undefined)

    // /mcp/native exposes ONLY the 18 native tools (no echo or dsh_echo)
    const nativeListed = await rpc('/mcp/native', 'tools/list', {})
    const nativeNames = (nativeListed.result.tools as Array<any>).map((t) => t.name)
    assert.equal(nativeNames.length, 18)
    assert.ok(!nativeNames.includes('echo'))
    assert.ok(!nativeNames.includes('dsh_echo'))

    // Requesting an unenabled provider endpoint returns 404
    const unenabledRes = await fetch(`${srv.baseUrl}/mcp/pi`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    assert.equal(unenabledRes.status, 404)
    const unenabledBody = (await unenabledRes.json()) as any
    assert.equal(unenabledBody.error, 'runtime_provider_unavailable')

    // Persistent bridge session increments callCount across consecutive calls
    const call1 = await rpc('/mcp/dsh', 'tools/call', { name: 'echo', arguments: { workspace_id: 'ws_dsh_1', message: 'first' } })
    assert.equal(call1.result.content[0].text, 'DSH_OK:1:first:pareto')
    const call2 = await rpc('/mcp/dsh', 'tools/call', { name: 'echo', arguments: { workspace_id: 'ws_dsh_1', message: 'second' } })
    assert.equal(call2.result.content[0].text, 'DSH_OK:2:second:pareto')

    // Calling DSH tool on a native-bound workspace is rejected
    const mismatch = await rpc('/mcp/dsh', 'tools/call', { name: 'echo', arguments: { workspace_id: 'ws_nat_1', message: 'nope' } })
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
  'multi-harness E2E (Native + Pi + Codex): single-harness unprefixed catalogs, workspace binding, Codex write lease, restart persistence, and pre-clone validation',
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
      const rpc = async (baseUrl: string, endpoint: string, method: string, params: Record<string, unknown>) => {
        const res = await fetch(`${baseUrl}${endpoint}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        })
        assert.equal(res.status, 200)
        return (await res.json()) as any
      }

      // 1. Each endpoint exposes ONLY its own single-harness unprefixed catalog
      const nativeListed = await rpc(srv.baseUrl, '/mcp/native', 'tools/list', {})
      const nativeNames = (nativeListed.result.tools as Array<{ name: string }>).map((t) => t.name)
      assert.equal(nativeNames.length, 18)
      assert.ok(nativeNames.includes('batch_edit'))
      assert.ok(nativeNames.includes('exec'))
      assert.ok(nativeNames.includes('job_status'))
      assert.ok(!nativeNames.some((n) => n.startsWith('pi_') || n.startsWith('codex_') || n.startsWith('dsh_')))

      const piListed = await rpc(srv.baseUrl, '/mcp/pi', 'tools/list', {})
      const piNames = (piListed.result.tools as Array<{ name: string }>).map((t) => t.name)
      for (const expected of ['open_workspace', 'read', 'edit', 'write', 'bash', 'grep', 'find', 'ls', 'push_branch']) {
        assert.ok(piNames.includes(expected), `missing Pi tool ${expected}`)
      }
      assert.ok(!piNames.includes('batch_edit'))
      assert.ok(!piNames.includes('exec'))
      assert.ok(!piNames.includes('job_status'))
      assert.ok(!piNames.some((n) => n.startsWith('pi_') || n.startsWith('codex_')))

      const codexListed = await rpc(srv.baseUrl, '/mcp/codex', 'tools/list', {})
      const codexNames = (codexListed.result.tools as Array<{ name: string }>).map((t) => t.name)
      for (const expected of ['open_workspace', 'exec_command', 'write_stdin', 'read', 'grep', 'batch_edit', 'write', 'push_branch']) {
        assert.ok(codexNames.includes(expected), `missing Codex tool ${expected}`)
      }
      assert.ok(!codexNames.includes('exec'))
      assert.ok(!codexNames.includes('job_status'))
      assert.ok(!codexNames.some((n) => n.startsWith('codex_') || n.startsWith('pi_')))

      // Unenabled provider endpoint (/mcp/dsh) returns 404
      const dshRes = await fetch(`${srv.baseUrl}/mcp/dsh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      })
      assert.equal(dshRes.status, 404)

      // 2. Pre-clone validation rejects unenabled provider ("dsh") before creating workspace
      const badOpen = await rpc(srv.baseUrl, '/mcp', 'tools/call', {
        name: 'open_workspace',
        arguments: { repository: 'demo/multi', task: 'should fail', runtime_provider: 'dsh' },
      })
      assert.equal(badOpen.result.isError, true)
      assert.match(badOpen.result.content[0].text, /not enabled or unavailable/)

      // 3. Create 3 workspaces from the same repo bound to native, pi, and codex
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

      // 4. Pi unprefixed edit + bash on wsPi via /mcp/pi
      const piEdit = await rpc(srv.baseUrl, '/mcp/pi', 'tools/call', {
        name: 'edit',
        arguments: { workspace_id: wsPi.id, path: 'README.md', edits: [{ oldText: 'hello seed', newText: 'hello pi' }] },
      })
      assert.equal(piEdit.result.isError, undefined)
      const piBash = await rpc(srv.baseUrl, '/mcp/pi', 'tools/call', {
        name: 'bash',
        arguments: { workspace_id: wsPi.id, command: 'cat README.md' },
      })
      assert.match(piBash.result.content[0].text, /hello pi/)

      // Cross-harness mismatch rejected on /mcp/pi against wsNative
      const wrongTool = await rpc(srv.baseUrl, '/mcp/pi', 'tools/call', {
        name: 'read',
        arguments: { workspace_id: wsNative.id, path: 'README.md' },
      })
      assert.equal(wrongTool.result.isError, true)
      assert.match(wrongTool.result.content[0].text, /bound to runtime_provider="native", not "pi"/)

      // 5. Codex async job on /mcp/codex via unprefixed exec_command / write_stdin
      const codexRun = await rpc(srv.baseUrl, '/mcp/codex', 'tools/call', {
        name: 'exec_command',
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

      // Concurrent exec_command on wsCodex is rejected because write lease is held
      const concurrent = await rpc(srv.baseUrl, '/mcp/codex', 'tools/call', {
        name: 'exec_command',
        arguments: { workspace_id: wsCodex.id, command: 'echo blocked' },
      })
      assert.equal(concurrent.result.isError, true)
      assert.match(concurrent.result.content[0].text, /active operation/)

      // Stdin write via unprefixed write_stdin routes by job_id without lock contention
      const fed = await rpc(srv.baseUrl, '/mcp/codex', 'tools/call', {
        name: 'write_stdin',
        arguments: { job_id: codexJobId, stdin: 'lease-ok\n', wait_ms: 300 },
      })
      assert.equal(fed.result.isError, undefined)
      assert.match(fed.result.content[0].text, /CX:lease-ok/)

      // Cancel via unprefixed write_stdin waits for process exit, marks cancelled, and releases lease
      const cancelled = await rpc(srv.baseUrl, '/mcp/codex', 'tools/call', {
        name: 'write_stdin',
        arguments: { job_id: codexJobId, terminate: true },
      })
      assert.equal(cancelled.result.isError, undefined)
      assert.match(cancelled.result.content[0].text, /status: cancelled/)

      // After lease release, a new Codex command on wsCodex succeeds immediately
      const afterCancel = await rpc(srv.baseUrl, '/mcp/codex', 'tools/call', {
        name: 'exec_command',
        arguments: { workspace_id: wsCodex.id, command: 'echo lease-released' },
      })
      assert.equal(afterCancel.result.isError, undefined)
      assert.match(afterCancel.result.content[0].text, /lease-released/)

      // 6. Restart server with a DIFFERENT default provider ('pi'):
      // /mcp now serves Pi's single-harness catalog, while existing workspace bindings remain unchanged!
      await srv.close()
      srv = await startRemoteCodingServer(makeConfig('pi'))
      const defaultAfter = await rpc(srv.baseUrl, '/mcp', 'tools/list', {})
      const defaultNamesAfter = (defaultAfter.result.tools as Array<{ name: string }>).map((t) => t.name)
      assert.ok(defaultNamesAfter.includes('bash'))
      assert.ok(!defaultNamesAfter.includes('batch_edit'))

      const listedAfter = await rpc(srv.baseUrl, '/mcp', 'tools/call', { name: 'list_workspaces', arguments: {} })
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

test(
  'subagent auto-assignment and per-session dynamic harness mounting on a single /mcp endpoint',
  { skip: (!piTestPath || !codexTestPath) ? 'set RCM_TEST_PI_PATH and RCM_TEST_CODEX_PATH to run auto-assign session mount E2E' : false },
  async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-auto-mount-'))
    const bare = await createSeedBareRepo(tmp)
    const srv = await startRemoteCodingServer(
      loadConfig({
        host: '127.0.0.1',
        port: 0,
        dataDir: path.join(tmp, 'data'),
        workspaceDir: path.join(tmp, 'workspaces'),
        allowedRepos: ['demo/auto'],
        authMode: 'none',
        deploymentProfile: 'development',
        execBackend: 'local',
        runtimeProvider: 'native',
        runtimeInstallPaths: { pi: piTestPath!, codex: codexTestPath! },
      }),
      { testLocalRemotes: new Map([['demo/auto', bare]]) },
    )

    try {
      const initSession = async () => {
        const res = await fetch(`${srv.baseUrl}/mcp`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'subagent', version: '1.0.0' } },
          }),
        })
        assert.equal(res.status, 200)
        const sid = res.headers.get('mcp-session-id')
        assert.ok(sid && sid.startsWith('rcm_sess_'), `expected Mcp-Session-Id header, got ${sid}`)
        return sid
      }

      const rpcSession = async (sid: string, method: string, params: Record<string, unknown>) => {
        const res = await fetch(`${srv.baseUrl}/mcp`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'Mcp-Session-Id': sid,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        })
        assert.equal(res.status, 200)
        return { body: (await res.json()) as any, activeHarness: res.headers.get('x-rcm-active-harness') }
      }

      // 3 subagents initialize separate sessions on the exact same /mcp URL
      const s1 = await initSession()
      const s2 = await initSession()
      const s3 = await initSession()

      // Each calls open_workspace(runtime_provider="auto") -> distributed across native, pi, codex & auto-mounted
      const o1 = await rpcSession(s1, 'tools/call', { name: 'open_workspace', arguments: { repository: 'demo/auto', task: 'sub1', runtime_provider: 'auto' } })
      const o2 = await rpcSession(s2, 'tools/call', { name: 'open_workspace', arguments: { repository: 'demo/auto', task: 'sub2', runtime_provider: 'auto' } })
      const o3 = await rpcSession(s3, 'tools/call', { name: 'open_workspace', arguments: { repository: 'demo/auto', task: 'sub3', runtime_provider: 'auto' } })

      const w1 = JSON.parse(o1.body.result.content[0].text)
      const w2 = JSON.parse(o2.body.result.content[0].text)
      const w3 = JSON.parse(o3.body.result.content[0].text)

      assert.deepEqual([w1.runtime_provider, w2.runtime_provider, w3.runtime_provider], ['native', 'pi', 'codex'])
      assert.equal(w1.auto_assigned, true)
      assert.equal(w2.auto_assigned, true)
      assert.equal(w3.auto_assigned, true)
      assert.equal(w1.mounted_to_session, true)
      assert.equal(w2.mounted_to_session, true)
      assert.equal(w3.mounted_to_session, true)
      assert.equal(w1.catalog_switched, false)
      assert.equal(w2.catalog_switched, true)
      assert.equal(w3.catalog_switched, true)

      // Subsequent tools/list on /mcp serves ONLY each session's mounted harness catalog
      const l1 = await rpcSession(s1, 'tools/list', {})
      const l2 = await rpcSession(s2, 'tools/list', {})
      const l3 = await rpcSession(s3, 'tools/list', {})
      assert.equal(l1.activeHarness, 'native')
      assert.equal(l2.activeHarness, 'pi')
      assert.equal(l3.activeHarness, 'codex')

      const n1 = (l1.body.result.tools as Array<{ name: string }>).map((t) => t.name)
      const n2 = (l2.body.result.tools as Array<{ name: string }>).map((t) => t.name)
      const n3 = (l3.body.result.tools as Array<{ name: string }>).map((t) => t.name)
      assert.equal(n1.length, 18)
      assert.ok(n2.includes('bash') && n2.includes('edit') && !n2.includes('batch_edit'))
      assert.ok(n3.includes('exec_command') && n3.includes('write_stdin') && !n3.includes('exec'))

      // Each subagent calls its own unprefixed native tool directly on /mcp
      const r2 = await rpcSession(s2, 'tools/call', { name: 'bash', arguments: { workspace_id: w2.workspace_id, command: 'echo PI_MOUNT_OK' } })
      assert.match(r2.body.result.content[0].text, /PI_MOUNT_OK/)
      const r3 = await rpcSession(s3, 'tools/call', { name: 'exec_command', arguments: { workspace_id: w3.workspace_id, command: 'echo CODEX_MOUNT_OK' } })
      assert.match(r3.body.result.content[0].text, /CODEX_MOUNT_OK/)
    } finally {
      await srv.close()
      await fs.rm(tmp, { recursive: true, force: true })
    }
  },
)

test('subagent auto-assignment and per-session dynamic harness mounting on /mcp (native + dsh bridge)', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-auto-mount-always-'))
  const bare = await createSeedBareRepo(tmp)
  const fakeBridge = path.join(tmp, 'fake-dsh-bridge.mjs')
  await fs.writeFile(
    fakeBridge,
    `import readline from 'node:readline'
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
      description: 'Fake DSH tool',
      inputSchema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    }] } })
  } else if (msg.method === 'tools/call') {
    send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'DSH_MOUNTED:' + String(msg.params?.arguments?.message ?? '') }] } })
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
      allowedRepos: ['demo/auto'],
      authMode: 'none',
      deploymentProfile: 'development',
      execBackend: 'local',
      runtimeProvider: 'native',
      runtimeInstallPaths: { dsh: fakeBridge },
    }),
    { testLocalRemotes: new Map([['demo/auto', bare]]) },
  )

  try {
    const initSession = async () => {
      const res = await fetch(`${srv.baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'subagent', version: '1.0.0' } },
        }),
      })
      assert.equal(res.status, 200)
      const sid = res.headers.get('mcp-session-id')
      assert.ok(sid && sid.startsWith('rcm_sess_'))
      return sid
    }

    const rpcSession = async (sid: string, method: string, params: Record<string, unknown>) => {
      const res = await fetch(`${srv.baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'Mcp-Session-Id': sid,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      })
      assert.equal(res.status, 200)
      return { body: (await res.json()) as any, activeHarness: res.headers.get('x-rcm-active-harness') }
    }

    const s1 = await initSession()
    const s2 = await initSession()
    const o1 = await rpcSession(s1, 'tools/call', { name: 'open_workspace', arguments: { repository: 'demo/auto', task: 'sub1', runtime_provider: 'auto' } })
    const o2 = await rpcSession(s2, 'tools/call', { name: 'open_workspace', arguments: { repository: 'demo/auto', task: 'sub2', runtime_provider: 'auto' } })
    const w1 = JSON.parse(o1.body.result.content[0].text)
    const w2 = JSON.parse(o2.body.result.content[0].text)

    assert.deepEqual([w1.runtime_provider, w2.runtime_provider], ['native', 'dsh'])
    assert.equal(w1.auto_assigned, true)
    assert.equal(w2.auto_assigned, true)
    assert.equal(w1.mounted_to_session, true)
    assert.equal(w2.mounted_to_session, true)
    assert.equal(w2.catalog_switched, true)

    const l1 = await rpcSession(s1, 'tools/list', {})
    const l2 = await rpcSession(s2, 'tools/list', {})
    assert.equal(l1.activeHarness, 'native')
    assert.equal(l2.activeHarness, 'dsh')
    const n1 = (l1.body.result.tools as Array<{ name: string }>).map((t) => t.name)
    const n2 = (l2.body.result.tools as Array<{ name: string }>).map((t) => t.name)
    assert.equal(n1.length, 18)
    assert.ok(n2.includes('echo') && !n2.includes('batch_edit') && !n2.includes('exec'))

    const callDsh = await rpcSession(s2, 'tools/call', { name: 'echo', arguments: { workspace_id: w2.workspace_id, message: 'subagent-ok' } })
    assert.equal(callDsh.body.result.content[0].text, 'DSH_MOUNTED:subagent-ok')
  } finally {
    await srv.close()
    await fs.rm(tmp, { recursive: true, force: true })
  }
})
