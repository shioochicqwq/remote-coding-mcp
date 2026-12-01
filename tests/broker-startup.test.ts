import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { startModelBroker } from '../src/net/model-broker-main.js'
import { assertModelBrokerSocketPath, ModelBrokerClient } from '../src/net/model-broker.js'

const testCredentials = {
  DEEPSEEK_API_KEY: 'ds_fixture_1234567890',
  CPA_API_KEY: 'cpa_fixture_1234567890',
}
const unixOnly = { skip: process.platform === 'win32' }

function tempDir() {
  return fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'rcm-mb-'))
}

test('the broker entry point executes through a release directory symlink', unixOnly, (t) => {
  const dir = tempDir()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const entry = fileURLToPath(new URL('../src/net/model-broker-main.js', import.meta.url))
  const current = path.join(dir, 'current')
  fs.symlinkSync(path.dirname(entry), current, 'dir')
  // With no configuration the executable must fail explicitly, not skip main and exit 0.
  const child = spawnSync(process.execPath, [path.join(current, path.basename(entry))], {
    env: {}, encoding: 'utf8', timeout: 5000,
  })
  assert.ifError(child.error)
  assert.equal(child.status, 1)
  assert.match(child.stderr, /startup configuration or credentials are invalid/)
})

test('systemd activation does not downgrade to standalone credentials or binding', { skip: process.platform !== 'linux' }, async (t) => {
  const dir = tempDir()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const socket = path.join(dir, 'models.sock')
  const activation = { LISTEN_PID: String(process.pid), LISTEN_FDS: '1', MODEL_BROKER_SOCKET: socket }
  await assert.rejects(startModelBroker({ env: { ...activation, ...testCredentials } }), /CREDENTIALS_DIRECTORY only/)
  await assert.rejects(startModelBroker({
    env: { ...activation, ...testCredentials, CREDENTIALS_DIRECTORY: dir },
  }), { code: 'ENOENT' })
  fs.writeFileSync(path.join(dir, 'deepseek-api-key'), testCredentials.DEEPSEEK_API_KEY, { mode: 0o600 })
  fs.writeFileSync(path.join(dir, 'cpa-api-key'), 'invalid', { mode: 0o600 })
  await assert.rejects(startModelBroker({
    env: { ...activation, ...testCredentials, CREDENTIALS_DIRECTORY: dir },
  }), /Invalid credential/)
  await assert.rejects(startModelBroker({
    argv: ['--deepseek-key-file', path.join(dir, 'deepseek-api-key')],
    env: { ...activation, ...testCredentials, CREDENTIALS_DIRECTORY: dir },
  }), /CREDENTIALS_DIRECTORY only/)
  await assert.rejects(startModelBroker({
    argv: ['--socket', socket], env: { ...activation, ...testCredentials },
  }), /activation configuration/)
  await assert.rejects(startModelBroker({ env: { ...activation, ...testCredentials, LISTEN_FDS: '2' } }), /activation configuration/)
  assert.equal(fs.existsSync(socket), false)
})

test('standalone binding preserves active sockets and rejects directories without private permissions', unixOnly, async (t) => {
  const dir = tempDir()
  const socket = path.join(dir, 'models.sock')
  const options = { argv: ['--socket', socket], env: testCredentials }
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.chmodSync(dir, 0o750)
  await assert.rejects(startModelBroker(options), /private \(0700\) socket directory/)
  assert.equal(fs.existsSync(socket), false)
  fs.chmodSync(dir, 0o700)

  const broker = await startModelBroker({
    ...options,
    requestFetch: async () => new Response(JSON.stringify({
      model: 'deepseek-flash',
      content: [{ type: 'text', text: 'ready' }],
    })),
  })
  try {
    const { ino, mode } = fs.lstatSync(socket)
    assert.equal(mode & 0o777, 0o600)
    await assert.rejects(startModelBroker(options), { code: 'EADDRINUSE' })
    assert.equal(fs.lstatSync(socket).ino, ino)
    const client = new ModelBrokerClient(socket)
    try {
      assert.equal(await client.generate({ model: 'deepseek-v4.1-flash', prompt: 'test', max_output_tokens: 16 }), 'ready')
    } finally {
      client.close()
    }
  } finally {
    await broker.close()
  }
  assert.equal(fs.existsSync(socket), false)
})

test('broker refuses Windows pipes and rejects Darwin socket names too long for sockaddr_un', async () => {
  const pipe = '\\\\.\\pipe\\rcm-model-broker'
  assert.throws(() => assertModelBrokerSocketPath(pipe), /private Windows pipe ACL/)
  await assert.rejects(startModelBroker({ argv: ['--socket', pipe], env: testCredentials, platform: 'win32' }), /private Windows pipe ACL/)
  const socket = `/${'a'.repeat(103)}`
  assert.doesNotThrow(() => assertModelBrokerSocketPath(socket, 'linux'))
  assert.throws(() => assertModelBrokerSocketPath(socket, 'darwin'), /at most 103 bytes/)
})
