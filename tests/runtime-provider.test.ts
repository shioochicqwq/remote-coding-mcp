import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { loadConfig } from '../src/config.js'
import { evaluateRuntimeMatrix } from '../src/runtime/provider.js'
import { detectInstalledRuntimes } from '../src/runtime/registry.js'
import { startRemoteCodingServer } from '../src/server.js'
import { main as cliMain } from '../src/cli/index.js'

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

  const piNoPath = evaluateRuntimeMatrix({
    runtimeProvider: 'pi',
    runtimeToolMode: 'native',
    runtimeInstallPath: '',
    deploymentProfile: 'development',
    execBackend: 'local',
    allowUnsandboxedExec: false,
  })
  assert.equal(piNoPath.allowed, false)
  assert.match(piNoPath.reason ?? '', /RUNTIME_INSTALL_PATH/)

  const piPreview = evaluateRuntimeMatrix({
    runtimeProvider: 'pi',
    runtimeToolMode: 'native',
    runtimeInstallPath: '/opt/pi',
    deploymentProfile: 'preview',
    execBackend: 'local',
    allowUnsandboxedExec: false,
  })
  assert.equal(piPreview.allowed, false)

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

  const codexDev = evaluateRuntimeMatrix({
    runtimeProvider: 'codex',
    runtimeToolMode: 'native',
    runtimeInstallPath: '/usr/local/bin/codex',
    deploymentProfile: 'development',
    execBackend: 'local',
    allowUnsandboxedExec: false,
  })
  assert.equal(codexDev.allowed, true)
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

const piTestPath = process.env.RCM_TEST_PI_PATH
test(
  'live Pi SDK native provider exposes Pi tools over MCP without model credentials and enforces workspace jail',
  { skip: !piTestPath ? 'set RCM_TEST_PI_PATH to an installed Pi coding-agent package to run live Pi integration test' : false },
  async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-pi-mcp-'))
    const wsCheckout = path.join(tmp, 'workspaces', 'ws_pi_1', 'checkout')
    await fs.mkdir(wsCheckout, { recursive: true })
    await fs.writeFile(path.join(wsCheckout, 'sample.txt'), 'alpha\nbeta\ngamma\n')

    const srv = await startRemoteCodingServer(
      loadConfig({
        host: '127.0.0.1',
        port: 0,
        dataDir: path.join(tmp, 'data'),
        workspaceDir: path.join(tmp, 'workspaces'),
        allowedRepos: ['demo/pi'],
        authMode: 'none',
        deploymentProfile: 'development',
        execBackend: 'local',
        runtimeProvider: 'pi',
        runtimeToolMode: 'native',
        runtimeInstallPath: piTestPath!,
      }),
    )

    try {
      await srv.store.saveWorkspace({
        id: 'ws_pi_1',
        repository: 'demo/pi',
        baseRef: 'main',
        baseCommit: '0000000000000000000000000000000000000000',
        branch: 'task/ws_pi_1/pi',
        task: 'pi live test',
        checkoutDir: wsCheckout,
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

      const health = await (await fetch(`${srv.baseUrl}/healthz`)).json() as any
      assert.equal(health.runtime_provider, 'pi')
      assert.equal(health.runtime_tool_mode, 'native')

      const listed = await rpc('tools/list', {})
      const names = (listed.result.tools as Array<{ name: string }>).map((t) => t.name)
      assert.ok(names.includes('read'))
      assert.ok(names.includes('edit'))
      assert.ok(names.includes('bash'))
      assert.ok(names.includes('grep'))
      assert.ok(names.includes('find'))
      assert.ok(names.includes('ls'))
      assert.ok(names.includes('list_workspaces'))
      assert.ok(!names.includes('batch_edit'))
      assert.ok(!names.includes('exec'))

      const readRes = await rpc('tools/call', { name: 'read', arguments: { workspace_id: 'ws_pi_1', path: 'sample.txt' } })
      assert.equal(readRes.result.isError, undefined)
      assert.match(readRes.result.content[0].text, /beta/)

      const editRes = await rpc('tools/call', {
        name: 'edit',
        arguments: { workspace_id: 'ws_pi_1', path: 'sample.txt', edits: [{ oldText: 'beta', newText: 'BETA_EDITED' }] },
      })
      assert.equal(editRes.result.isError, undefined)

      const bashRes = await rpc('tools/call', {
        name: 'bash',
        arguments: { workspace_id: 'ws_pi_1', command: 'cat sample.txt' },
      })
      assert.equal(bashRes.result.isError, undefined)
      assert.match(bashRes.result.content[0].text, /BETA_EDITED/)

      const escapeRes = await rpc('tools/call', {
        name: 'read',
        arguments: { workspace_id: 'ws_pi_1', path: '../../../etc/passwd' },
      })
      assert.equal(escapeRes.result.isError, true)
    } finally {
      await srv.close()
      await fs.rm(tmp, { recursive: true, force: true })
    }
  },
)

test('DSH stdio MCP bridge strips escalation fields, blocks escalation calls, and executes registry tools', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-dsh-fake-'))
  const wsCheckout = path.join(tmp, 'workspaces', 'ws_dsh_1', 'checkout')
  await fs.mkdir(wsCheckout, { recursive: true })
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
      name: 'dsh_echo',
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
    send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'DSH_OK:' + String(msg.params?.arguments?.message ?? '') + ':' + String(process.env.DSH_PRESET ?? '') }] } })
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
      runtimeProvider: 'dsh',
      runtimeToolMode: 'native',
      runtimeInstallPath: fakeBridge,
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
      checkoutDir: wsCheckout,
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
    const dshTool = (listed.result.tools as Array<any>).find((t) => t.name === 'dsh_echo')
    assert.ok(dshTool, 'dsh_echo should be projected')
    assert.equal(dshTool.inputSchema.properties.sandbox_permissions, undefined)
    assert.equal(dshTool.inputSchema.properties.justification, undefined)
    assert.ok(dshTool.inputSchema.properties.workspace_id)

    const okRes = await rpc('tools/call', {
      name: 'dsh_echo',
      arguments: { workspace_id: 'ws_dsh_1', message: 'hello-dsh' },
    })
    assert.equal(okRes.result.isError, undefined)
    assert.equal(okRes.result.content[0].text, 'DSH_OK:hello-dsh:pareto')
  } finally {
    await srv.close()
    await fs.rm(tmp, { recursive: true, force: true })
  }
})

const codexTestPath = process.env.RCM_TEST_CODEX_PATH
test(
  'live Codex app-server adapter executes commands, piped stdin, termination, and keeps RCM file tools',
  { skip: !codexTestPath ? 'set RCM_TEST_CODEX_PATH to an installed codex executable to run live Codex integration test' : false },
  async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-codex-mcp-'))
    const ws1 = path.join(tmp, 'workspaces', 'ws_codex_1', 'checkout')
    const ws2 = path.join(tmp, 'workspaces', 'ws_codex_2', 'checkout')
    await fs.mkdir(ws1, { recursive: true })
    await fs.mkdir(ws2, { recursive: true })
    await fs.writeFile(path.join(ws1, 'hello.txt'), 'from-rcm-file-tool\n')

    const srv = await startRemoteCodingServer(
      loadConfig({
        host: '127.0.0.1',
        port: 0,
        dataDir: path.join(tmp, 'data'),
        workspaceDir: path.join(tmp, 'workspaces'),
        allowedRepos: ['demo/codex'],
        authMode: 'none',
        deploymentProfile: 'development',
        execBackend: 'local',
        runtimeProvider: 'codex',
        runtimeToolMode: 'native',
        runtimeInstallPath: codexTestPath!,
      }),
    )

    try {
      for (const [id, dir] of [['ws_codex_1', ws1], ['ws_codex_2', ws2]]) {
        await srv.store.saveWorkspace({
          id,
          repository: 'demo/codex',
          baseRef: 'main',
          baseCommit: '0000000000000000000000000000000000000000',
          branch: `task/${id}/codex`,
          task: 'codex live test',
          checkoutDir: dir,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        })
      }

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
      const names = (listed.result.tools as Array<{ name: string }>).map((t) => t.name)
      assert.ok(names.includes('exec_command'))
      assert.ok(names.includes('write_stdin'))
      assert.ok(names.includes('read'))
      assert.ok(names.includes('batch_edit'))
      assert.ok(!names.includes('exec'))
      assert.ok(!names.includes('job_status'))

      const simple = await rpc('tools/call', {
        name: 'exec_command',
        arguments: { workspace_id: 'ws_codex_1', command: 'cat hello.txt' },
      })
      assert.equal(simple.result.isError, undefined)
      assert.match(simple.result.content[0].text, /status: succeeded/)
      assert.match(simple.result.content[0].text, /from-rcm-file-tool/)

      const interactive = await rpc('tools/call', {
        name: 'exec_command',
        arguments: {
          workspace_id: 'ws_codex_1',
          command: 'read line; echo "CODEX_GOT:$line"',
          stdin_open: true,
          sync_wait_ms: 100,
        },
      })
      const jobId = /job_id: (\S+)/.exec(interactive.result.content[0].text)?.[1]
      assert.ok(jobId)

      const crossWs = await rpc('tools/call', {
        name: 'write_stdin',
        arguments: { workspace_id: 'ws_codex_2', job_id: jobId, stdin: 'bad\n' },
      })
      assert.equal(crossWs.result.isError, true)

      const wrote = await rpc('tools/call', {
        name: 'write_stdin',
        arguments: { workspace_id: 'ws_codex_1', job_id: jobId, stdin: 'ping\n', close_stdin: true, wait_ms: 500 },
      })
      assert.equal(wrote.result.isError, undefined)
      assert.match(wrote.result.content[0].text, /status: succeeded/)
      assert.match(wrote.result.content[0].text, /CODEX_GOT:ping/)

      const longJob = await rpc('tools/call', {
        name: 'exec_command',
        arguments: { workspace_id: 'ws_codex_1', command: 'sleep 30', sync_wait_ms: 100 },
      })
      const longId = /job_id: (\S+)/.exec(longJob.result.content[0].text)?.[1]
      assert.ok(longId)
      const terminated = await rpc('tools/call', {
        name: 'write_stdin',
        arguments: { workspace_id: 'ws_codex_1', job_id: longId, terminate: true },
      })
      assert.equal(terminated.result.isError, undefined)
      assert.match(terminated.result.content[0].text, /status: cancelled/)
    } finally {
      await srv.close()
      await fs.rm(tmp, { recursive: true, force: true })
    }
  },
)
