import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createUpstreamModelServer } from '../src/net/upstream-models.js'

const keys = { deepseek: 'test-only-deepseek-secret', cpa: 'test-only-cpa-secret' }
const input = { model: 'deepseek-v4.1-flash', prompt: 'Explain this isolated fixture safely.', max_output_tokens: 128 }

function invoke(socketPath: string, body: unknown, requestPath = '/generate'): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: requestPath, method: 'POST', headers: { 'content-type': 'application/json' } }, res => {
      const chunks: Buffer[] = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('error', reject)
      res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString()) }))
    })
    req.on('error', reject)
    req.end(JSON.stringify(body))
  })
}

test('separate model broker binds exact providers, enforces bounds, and sanitizes upstream failures', async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-upstream-'))
  const socketPath = path.join(tmp, 'models.sock')
  const calls: { url: string; options: RequestInit }[] = []
  let mode: 'success' | 'wrong-model' | 'upstream-error' | 'echo-secret' = 'success'
  const server = createUpstreamModelServer(keys, async (url, opts) => {
    calls.push({ url: String(url), options: opts! })
    if (mode === 'upstream-error') return Response.json({ error: keys.cpa }, { status: 500 })
    const body = JSON.parse(String(opts?.body))
    const model = mode === 'wrong-model' ? 'unexpected-upstream' : body.model
    const text = mode === 'echo-secret' ? keys.cpa : 'verified answer'
    return Response.json(String(url).startsWith('https:')
      ? { model, content: [{ type: 'thinking', thinking: 'not returned' }, { type: 'text', text }] }
      : { model, choices: [{ message: { content: text, reasoning_content: 'not returned' } }] })
  })
  server.listen(socketPath)
  await once(server, 'listening')
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
    await fs.rm(tmp, { recursive: true, force: true })
  })

  assert.deepEqual(await invoke(socketPath, input, '/v1/chat/completions'), { status: 404, body: { error: 'not_found' } })
  for (const body of [{ ...input, model: 'gpt-6-sol' }, { ...input, url: 'https://example.test' }, { ...input, max_output_tokens: 4097 }, { ...input, prompt: 'x'.repeat(16_385) }]) {
    assert.deepEqual(await invoke(socketPath, body), { status: 400, body: { error: 'invalid_request' } })
  }
  assert.equal(calls.length, 0)

  assert.deepEqual(await invoke(socketPath, input), { status: 200, body: { text: 'verified answer' } })
  assert.deepEqual(await invoke(socketPath, { ...input, model: 'gpt-6.2-sol' }), { status: 200, body: { text: 'verified answer' } })
  const messages = [{ role: 'user', content: input.prompt }]
  assert.deepEqual(calls.map(({ url, options }) => [url, options.headers, options.redirect, JSON.parse(String(options.body))]), [
    ['https://api.deepseek.com/anthropic/v1/messages', { 'content-type': 'application/json', 'x-api-key': keys.deepseek, 'anthropic-version': '2023-06-01' }, 'error',
      { model: 'deepseek-flash', messages, max_tokens: 128, thinking: { type: 'disabled' } }],
    ['http://127.0.0.1:8317/v1/chat/completions', { 'content-type': 'application/json', authorization: `Bearer ${keys.cpa}` }, 'error',
      { model: 'gpt-6.2-sol', messages, max_tokens: 128, stream: false }],
  ])

  for (mode of ['wrong-model', 'upstream-error', 'echo-secret'] as const) {
    assert.deepEqual(await invoke(socketPath, input), { status: 502, body: { error: 'model_unavailable' } })
  }
  mode = 'success'
  for (let i = 0; i < 7; i++) assert.equal((await invoke(socketPath, input)).status, 200)
  assert.deepEqual(await invoke(socketPath, input), { status: 429, body: { error: 'rate_limit' } })
  assert.equal(calls.length, 12)
})
