import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import http from 'node:http'
import { performance } from 'node:perf_hooks'
import { MODEL_BROKER_MODELS, MODEL_BROKER_MAX_OUTPUT_TOKENS, MODEL_BROKER_PROMPT_MAX_LENGTH, type ModelBrokerRequest } from './model-broker.js'

const MAX_REQUEST_BYTES = 100 * 1024 // Includes worst-case JSON escapes in a 16K prompt.
const MAX_UPSTREAM_BYTES = 512 * 1024
const MAX_RESULT_BYTES = 96 * 1024
const UPSTREAM_DEADLINE_MS = 55_000
const MAX_IN_FLIGHT = 4
const REQUESTS_PER_MINUTE = 12

export interface ModelCredentials {
  deepseek: string
  cpa: string
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function decodeRequest(value: unknown): ModelBrokerRequest | undefined {
  const v = object(value)
  if (!v || Object.keys(v).length !== 3 || (v.model !== MODEL_BROKER_MODELS[0] && v.model !== MODEL_BROKER_MODELS[1]) ||
      typeof v.prompt !== 'string' || v.prompt.length < 1 || v.prompt.length > MODEL_BROKER_PROMPT_MAX_LENGTH ||
      typeof v.max_output_tokens !== 'number' || !Number.isInteger(v.max_output_tokens) ||
      v.max_output_tokens < 1 || v.max_output_tokens > MODEL_BROKER_MAX_OUTPUT_TOKENS) return
  return { model: v.model, prompt: v.prompt, max_output_tokens: v.max_output_tokens }
}

async function readUpstream(res: Response): Promise<unknown> {
  if (!res.ok || !res.body || Number(res.headers.get('content-length')) > MAX_UPSTREAM_BYTES) {
    await res.body?.cancel()
    throw new Error('Invalid upstream response')
  }
  const reader = res.body.getReader()
  const chunks: Buffer[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      if (size > MAX_UPSTREAM_BYTES) {
        await reader.cancel()
        throw new Error('Upstream response too large')
      }
      chunks.push(Buffer.from(value))
    }
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8')) as unknown
  } finally {
    reader.releaseLock()
  }
}

async function generate(request: ModelBrokerRequest, keys: ModelCredentials, signal: AbortSignal, requestFetch: typeof fetch) {
  const deepseek = request.model === 'deepseek-v4.1-flash'
  const messages = [{ role: 'user', content: request.prompt }]
  // Do not route Sol via an alias gateway: silently substituted model responses are rejected.
  const wireModel = deepseek ? 'deepseek-flash' : 'gpt-6.2-sol'
  const res = await requestFetch(deepseek
    ? 'https://api.deepseek.com/anthropic/v1/messages'
    : 'http://127.0.0.1:8317/v1/chat/completions', {
    method: 'POST', redirect: 'error', signal,
    headers: deepseek
      ? { 'content-type': 'application/json', 'x-api-key': keys.deepseek, 'anthropic-version': '2023-06-01' }
      : { 'content-type': 'application/json', authorization: `Bearer ${keys.cpa}` },
    body: JSON.stringify(deepseek
      ? { model: wireModel, messages, max_tokens: request.max_output_tokens, thinking: { type: 'disabled' } }
      : { model: wireModel, messages, max_tokens: request.max_output_tokens, stream: false }),
  })
  const data = object(await readUpstream(res))
  if (data?.model !== wireModel) throw new Error('Unexpected upstream model')
  let text: unknown
  if (deepseek && Array.isArray(data.content)) {
    text = data.content.map((block: unknown) => {
      const part = object(block)
      return part?.type === 'text' && typeof part.text === 'string' ? part.text : ''
    }).join('')
  } else if (!deepseek && Array.isArray(data.choices)) {
    text = object(object(data.choices[0])?.message)?.content
  }
  if (typeof text !== 'string' || !text || Buffer.byteLength(JSON.stringify({ text })) > MAX_RESULT_BYTES ||
      text.includes(keys.deepseek) || text.includes(keys.cpa)) throw new Error('Invalid model output')
  return text
}

function reply(res: ServerResponse, status: number, data: { text: string } | { error: string }): void {
  if (res.destroyed || res.writableEnded) return
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', connection: 'close' })
  res.end(JSON.stringify(data))
}

async function readModelRequest(req: IncomingMessage): Promise<ModelBrokerRequest | undefined> {
  if (Number(req.headers['content-length']) > MAX_REQUEST_BYTES) return
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += b.length
    if (size > MAX_REQUEST_BYTES) return
    chunks.push(b)
  }
  try { return decodeRequest(JSON.parse(Buffer.concat(chunks, size).toString('utf8'))) } catch { return }
}

/** A standalone, different-UID service; access is controlled by the socket's OS permissions. */
export function createUpstreamModelServer(keys: ModelCredentials, requestFetch: typeof fetch = fetch): Server {
  let inFlight = 0
  const starts: number[] = []
  const server = http.createServer({ requestTimeout: 5000, connectionsCheckingInterval: 1000, keepAliveTimeout: 1000 }, (req, res) => {
    if (req.method !== 'POST' || req.url !== '/generate' || req.headers['content-type'] !== 'application/json') {
      reply(res, 404, { error: 'not_found' })
      return
    }
    if (inFlight >= MAX_IN_FLIGHT) {
      reply(res, 429, { error: 'busy' })
      return
    }
    inFlight++
    const controller = new AbortController()
    const disconnect = () => controller.abort()
    res.once('close', disconnect)
    void (async () => {
      const input = await readModelRequest(req)
      if (!input) {
        reply(res, 400, { error: 'invalid_request' })
        return
      }
      if (controller.signal.aborted) return
      const now = performance.now()
      while (starts.length && starts[0] <= now - 60_000) starts.shift()
      if (starts.length >= REQUESTS_PER_MINUTE) {
        reply(res, 429, { error: 'rate_limit' })
        return
      }
      starts.push(now)
      const deadline = AbortSignal.timeout(UPSTREAM_DEADLINE_MS)
      const text = await generate(input, keys, AbortSignal.any([deadline, controller.signal]), requestFetch)
      reply(res, 200, { text })
    })().catch(() => {
      reply(res, 502, { error: 'model_unavailable' })
    }).finally(() => {
      res.off('close', disconnect)
      inFlight--
    })
  })
  server.headersTimeout = 5000
  server.maxConnections = 16
  server.maxRequestsPerSocket = 1
  return server
}
