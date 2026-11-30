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

  const dsh = evaluateRuntimeMatrix({
    runtimeProvider: 'dsh',
    runtimeToolMode: 'native',
    runtimeInstallPath: '/usr/local/bin/dsh',
    deploymentProfile: 'development',
    execBackend: 'local',
    allowUnsandboxedExec: false,
  })
  assert.equal(dsh.allowed, false)
  assert.match(dsh.reason ?? '', /experimental/i)

  const codex = evaluateRuntimeMatrix({
    runtimeProvider: 'codex',
    runtimeToolMode: 'native',
    runtimeInstallPath: '/usr/local/bin/codex',
    deploymentProfile: 'development',
    execBackend: 'local',
    allowUnsandboxedExec: false,
  })
  assert.equal(codex.allowed, false)
  assert.match(codex.reason ?? '', /experimental/i)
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
