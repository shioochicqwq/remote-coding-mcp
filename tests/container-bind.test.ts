import assert from 'node:assert/strict'
import test from 'node:test'
import { assertSafeStartup, loadConfig } from '../src/config.js'
import { startRemoteCodingServer } from '../src/server.js'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const skip = process.platform !== 'linux' ? 'the container runtime is Linux' : false

test('container bind opt-in is fail-closed for unauthenticated or non-development use', { skip }, () => {
  const prior = process.env.ALLOW_CONTAINER_BIND
  try {
    const valid = loadConfig({
      host: '0.0.0.0', publicBaseUrl: 'http://127.0.0.1:3101',
      deploymentProfile: 'development', authMode: 'bearer', bearerToken: 't'.repeat(48),
    })
    delete process.env.ALLOW_CONTAINER_BIND
    assert.throws(() => assertSafeStartup(valid), /must listen on loopback/)
    process.env.ALLOW_CONTAINER_BIND = '1'
    assert.doesNotThrow(() => assertSafeStartup(valid))
    for (const host of ['0.0.0.0', '::']) {
      for (const override of [
        { authMode: 'none' }, { authMode: 'oauth21' }, { bearerToken: '' },
        { bearerToken: 'short-test-token' }, { deploymentProfile: 'isolated' }, { deploymentProfile: 'preview' },
      ] as const) {
        assert.throws(() => assertSafeStartup({ ...valid, host, ...override }), /32–256 character MCP_BEARER_TOKEN/)
      }
    }
    assert.doesNotThrow(() => assertSafeStartup({ ...valid, host: '127.0.0.1', authMode: 'none', bearerToken: '' }))
  } finally {
    if (prior === undefined) delete process.env.ALLOW_CONTAINER_BIND
    else process.env.ALLOW_CONTAINER_BIND = prior
  }
})

test('a container-profile server requires the configured bearer for MCP', { skip }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'rcm-container-bind-'))
  const previous = process.env.ALLOW_CONTAINER_BIND
  process.env.ALLOW_CONTAINER_BIND = '1'
  let app: Awaited<ReturnType<typeof startRemoteCodingServer>> | undefined
  try {
    const token = 'test-only-container-bearer-token-0000000000000000'
    app = await startRemoteCodingServer(loadConfig({
      host: '0.0.0.0', port: 0, publicBaseUrl: 'http://127.0.0.1:3101',
      dataDir: join(root, 'control'), workspaceDir: join(root, 'workspaces'),
      deploymentProfile: 'development', authMode: 'bearer', bearerToken: token,
      runtimeProvider: 'native', enabledRuntimeProviders: ['native'], modelBrokerSocket: '',
    }))
    const rpc = (authorization?: string) => fetch(`http://127.0.0.1:${app!.port}/mcp`, {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(authorization ? { authorization } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    assert.equal((await rpc()).status, 401)
    assert.equal((await rpc('Bearer wrong')).status, 401)
    const reply = await rpc(`Bearer ${token}`)
    assert.equal(reply.status, 200)
    const { result } = await reply.json() as { result: { tools: { name: string }[] } }
    assert.ok(result.tools.some(t => t.name === 'exec'))
  } finally {
    await app?.close()
    if (previous === undefined) delete process.env.ALLOW_CONTAINER_BIND
    else process.env.ALLOW_CONTAINER_BIND = previous
    await rm(root, { recursive: true, force: true })
  }
})
