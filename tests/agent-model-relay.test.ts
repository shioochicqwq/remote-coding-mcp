import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import { startAgentModelRelay, validateMessagesUrl } from '../src/delegation/model-relay.js'

test('Agent model relay exposes one fixed Messages endpoint with bounded credentials and tool fields', { skip: process.platform === 'win32' }, async () => {
  const upstreamKey = 'synthetic-provider-secret'
  const seen: { url: string; headers: http.IncomingHttpHeaders; body: any }[] = []
  let redirect = false
  const server = http.createServer(async (req, res) => {
    const data: Buffer[] = []
    for await (const chunk of req) data.push(chunk)
    seen.push({ url: req.url!, headers: req.headers, body: JSON.parse(Buffer.concat(data).toString()) })
    if (redirect) res.writeHead(307, { Location: '/other' }).end()
    else res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  const controller = new AbortController()
  const relay = await startAgentModelRelay({ url: validateMessagesUrl(`http://127.0.0.1:${addr.port}/fixed/v1/messages`), key: upstreamKey, model: 'fixture', signal: controller.signal })
  const request = (path: string, body: unknown) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request({ socketPath: relay.socketPath, path, method: 'POST', headers: { Authorization: 'Bearer client', 'x-api-key': 'client', 'x-arbitrary': 'client' } }, res => {
      const parts: Buffer[] = []
      res.on('data', chunk => parts.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode!, body: Buffer.concat(parts).toString() }))
    })
    req.once('error', reject)
    req.end(JSON.stringify(body))
  })
  try {
    const base = { model: 'fixture', max_tokens: 50000, messages: [{ role: 'user', content: 'fixture' }] }
    assert.equal((await request('/different', base)).status, 404)
    assert.equal((await request('/v1/messages', { ...base, model: 'not-allowed' })).status, 400)
    assert.equal((await request('/v1/messages', { ...base, tools: [{ type: 'hosted_tool', name: 'hosted', input_schema: {} }] })).status, 400)
    assert.equal((await request('/v1/messages', { ...base, messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'url', url: 'https://example.test' } }] }] })).status, 400)
    assert.equal(seen.length, 0)
    const ok = await request('/v1/messages', { ...base, container: 'ignored', tools: [{ name: 'read_file', input_schema: {}, ignored: true }] })
    assert.equal(ok.status, 200)
    assert.equal(seen.length, 1)
    assert.equal(seen[0].url, '/fixed/v1/messages')
    assert.equal(seen[0].headers['x-api-key'], upstreamKey)
    assert.equal(seen[0].headers.authorization, undefined)
    assert.equal(seen[0].headers['x-arbitrary'], undefined)
    assert.equal(seen[0].body.max_tokens, 8192)
    assert.equal(seen[0].body.container, undefined)
    assert.equal(seen[0].body.tools[0].ignored, undefined)
    redirect = true
    const failed = await request('/v1/messages', base)
    assert.equal(failed.status, 502)
    assert.ok(!failed.body.includes(upstreamKey))
    assert.equal(seen.length, 2)
  } finally {
    controller.abort()
    await relay.close()
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() })
  }
})


test('Full Access relay requires a short-lived loopback token and never forwards it', async () => {
  const upstreamKey = 'synthetic-provider-key'
  const seen: (string | undefined)[] = []
  const upstream = http.createServer((req, res) => {
    seen.push(req.headers['x-api-key'] as string | undefined)
    req.resume()
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}')
  })
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const address = upstream.address()
  assert.ok(address && typeof address !== 'string')
  const controller = new AbortController()
  const relay = await startAgentModelRelay({ url: new URL(`http://127.0.0.1:${address.port}/v1/messages`), key: upstreamKey,
    model: 'fixture', signal: controller.signal, transport: 'loopback' })
  try {
    assert.ok(relay.loopback)
    assert.equal(new URL(relay.loopback.baseUrl).hostname, '127.0.0.1')
    const request = (key?: string) => fetch(`${relay.loopback!.baseUrl}/v1/messages`, { method: 'POST',
      headers: key ? { 'x-api-key': key } : {}, body: JSON.stringify({ model: 'fixture', messages: [], max_tokens: 10 }),
      signal: AbortSignal.timeout(5000) })
    for (const key of [undefined, upstreamKey, '0'.repeat(64)]) {
      const resp = await request(key)
      assert.equal(resp.status, 401)
      await resp.body?.cancel()
    }
    assert.deepEqual(seen, [])
    const response = await request(relay.loopback.token)
    assert.equal(response.status, 200)
    await response.body?.cancel()
    assert.deepEqual(seen, [upstreamKey])
  } finally {
    controller.abort()
    await relay.close()
    await new Promise<void>(resolve => { upstream.close(() => resolve()); upstream.closeAllConnections() })
  }
})
