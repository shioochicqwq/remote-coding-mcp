import { randomBytes, timingSafeEqual } from 'node:crypto'
import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

const REQUEST_LIMIT = 4 * 1024 * 1024
const RESPONSE_LIMIT = 8 * 1024 * 1024
const TURN_REQUEST_LIMIT = 32
const MAX_MODEL_OUTPUT = 8192

export function validateMessagesUrl(raw: string): URL {
  const url = new URL(raw)
  if (url.username || url.password || url.search || url.hash || !url.pathname.endsWith('/v1/messages') ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1'))) {
    throw new Error('Agent model URL must be a fixed HTTPS /v1/messages endpoint (HTTP permitted for an explicitly configured IPv4 loopback gateway).')
  }
  return url
}

export async function readModelKey(filename: string): Promise<string> {
  const fd = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await fd.stat()
    // systemd uses root:root 0440 with a named UID ACL in a private mount
    // (the group mode bits represent the ACL mask, not a public group grant).
    const credentialDir = process.env.CREDENTIALS_DIRECTORY
    const mountedCredential = Boolean(credentialDir && /^\/run\/credentials\/[A-Za-z0-9_.@-]+\.service$/.test(credentialDir) &&
      filename === path.join(credentialDir, 'agent-model-key') && stat.uid === 0 && stat.gid === 0 && (stat.mode & 0o777) === 0o440)
    if (!stat.isFile() || stat.nlink !== 1 || ((stat.mode & 0o077) && !mountedCredential) ||
        ![0, process.getuid?.()].includes(stat.uid)) throw new Error('Unsafe agent model key file.')
    const buf = Buffer.alloc(4097)
    const { bytesRead } = await fd.read(buf, 0, buf.length, 0)
    const key = buf.subarray(0, bytesRead).toString('utf8').trim()
    if (bytesRead > 4096 || !/^[\x21-\x7e]{8,4096}$/.test(key)) throw new Error('Invalid agent model key file.')
    return key
  } finally { await fd.close() }
}

function isClientContent(value: unknown): boolean {
  if (typeof value === 'string') return true
  if (!Array.isArray(value)) return false
  return value.every(block => {
    if (!block || typeof block !== 'object') return false
    if (block.type === 'text') return typeof block.text === 'string'
    if (block.type === 'tool_use') return typeof block.id === 'string' && typeof block.name === 'string' && block.input && typeof block.input === 'object'
    if (block.type === 'tool_result') return typeof block.tool_use_id === 'string' && isTextResult(block.content)
    if (block.type === 'thinking') return typeof block.thinking === 'string' && typeof block.signature === 'string'
    if (block.type === 'redacted_thinking') return typeof block.data === 'string'
    return false
  })
}

function isTextResult(value: unknown): boolean {
  return typeof value === 'string' || (Array.isArray(value) && value.every(block => block && block.type === 'text' && typeof block.text === 'string'))
}

/** Model-only capability; no CONNECT, arbitrary URL, forwarded headers, or credentials in the worker. */
export async function startAgentModelRelay(options: { url: URL; key: string; model: string; signal: AbortSignal; transport?: 'loopback' }) {
  const directory = options.transport === 'loopback' ? undefined : await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-agent-relay-'))
  const socketPath = directory && path.join(directory, 'model.sock')
  const token = socketPath ? undefined : randomBytes(32).toString('hex')
  let requests = 0, busy = false
  let lastFailure: string | undefined
  const fail = (res: http.ServerResponse, status: number, message: string) => {
    if (!res.headersSent && !res.destroyed) res.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' }).end(JSON.stringify({ type: 'error', error: { type: 'api_error', message } }))
    else res.destroy()
  }
  const handle = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    if (token) {
      const supplied = req.headers['x-api-key']
      if (typeof supplied !== 'string' || Buffer.byteLength(supplied) !== token.length ||
          !timingSafeEqual(Buffer.from(supplied), Buffer.from(token))) return fail(res, 401, 'Invalid local relay credential.')
    }
    if (req.url !== '/v1/messages' || req.method !== 'POST') return fail(res, 404, 'Only the configured model route is available.')
    if (busy || options.signal.aborted || requests >= TURN_REQUEST_LIMIT) return fail(res, 429, 'The model relay request limit was reached.')
    busy = true
    requests++
    const dropped = new AbortController()
    req.on('aborted', () => dropped.abort())
    res.on('close', () => dropped.abort())
    const signal = AbortSignal.any([options.signal, dropped.signal, AbortSignal.timeout(120_000)])
    try {
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > REQUEST_LIMIT) return fail(res, 413, 'The model request exceeds the byte limit.')
        chunks.push(chunk as Buffer)
      }
      let msg: Record<string, unknown>
      try { msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return fail(res, 400, 'Invalid model request.') }
      if (!msg || msg.model !== options.model || !Array.isArray(msg.messages) ||
          msg.messages.some(item => !item || !['user', 'assistant'].includes(item.role) || !isClientContent(item.content)) ||
          (msg.system !== undefined && !isTextResult(msg.system)) || !Number.isInteger(msg.max_tokens) || Number(msg.max_tokens) < 1 ||
          (msg.tools !== undefined && (!Array.isArray(msg.tools) || msg.tools.some(t => !t || typeof t.name !== 'string' || !t.input_schema || (t.type && t.type !== 'custom'))))) {
        return fail(res, 400, 'Only the selected model and client-side tool definitions are allowed.')
      }
      // Forward only selected Messages fields, not optional remote execution/container features.
      const body: Record<string, unknown> = {}
      for (const field of ['model', 'messages', 'system', 'stream', 'temperature', 'top_p', 'top_k', 'stop_sequences', 'tools', 'tool_choice', 'thinking', 'output_config']) {
        if (Object.hasOwn(msg, field)) body[field] = msg[field]
      }
      body.max_tokens = Math.min(Number(msg.max_tokens), MAX_MODEL_OUTPUT)
      // Strip optional hosted-tool metadata rather than passing user-provided extension fields.
      if (Array.isArray(body.tools)) body.tools = body.tools.map(t => ({ name: t.name, description: t.description, input_schema: t.input_schema }))
      // A fixed, single-model route may be briefly throttled; retry only while
      // nothing has been written to the caller, with a bounded backoff.
      let upstream: Response | undefined
      for (let attempt = 0; ; attempt++) {
        upstream = await fetch(options.url, {
          method: 'POST', redirect: 'error', signal,
          headers: { 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01', 'x-api-key': options.key },
          body: JSON.stringify(body),
        })
        if ((upstream.ok && upstream.body) || attempt >= 3 ||
            ![429, 500, 502, 503, 504, 529].includes(upstream.status)) break
        await upstream.body?.cancel().catch(() => {})
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 2000 * (attempt + 1))
          signal.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')) }, { once: true })
        }).catch(() => { throw new Error('cancelled') })
      }
      if (!upstream || !upstream.ok || !upstream.body) {
        lastFailure = `Model upstream returned HTTP ${upstream?.status ?? 502}.`
        await upstream?.body?.cancel()
        return fail(res, upstream && upstream.status >= 400 ? upstream.status : 502, lastFailure)
      }
      const contentType = upstream.headers.get('content-type')?.split(';')[0]
      if (contentType !== 'application/json' && contentType !== 'text/event-stream') {
        await upstream.body.cancel()
        return fail(res, 502, 'Unexpected model response format.')
      }
      let bytes = 0
      res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-store' })
      await pipeline(Readable.from(upstream.body as unknown as AsyncIterable<Uint8Array>), new Transform({
        transform(chunk, _encoding, cb) {
          bytes += chunk.length
          cb(bytes > RESPONSE_LIMIT ? new Error('Model response limit exceeded.') : null, chunk)
        },
      }), res, { signal })
    } catch {
      if (!options.signal.aborted && !dropped.signal.aborted) lastFailure = 'The configured model upstream was unavailable.'
      fail(res, 502, 'The model request did not finish.')
    } finally { busy = false }
  }
  const server = http.createServer({ maxHeaderSize: 8192, requestTimeout: 15_000 }, (req, res) => { void handle(req, res) })
  server.maxConnections = 8
  server.headersTimeout = 5000
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      if (socketPath) server.listen(socketPath, resolve)
      else server.listen(0, '127.0.0.1', resolve)
    })
    if (socketPath) await fs.chmod(socketPath, 0o600)
  } catch (error) {
    server.close()
    if (directory) await fs.rm(directory, { recursive: true, force: true })
    throw error
  }
  const address = server.address()
  const loopback = token && address && typeof address !== 'string' ? { baseUrl: `http://127.0.0.1:${address.port}`, token } : undefined
  return { socketPath, loopback, failure: () => lastFailure, async close() {
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() })
    if (directory) await fs.rm(directory, { recursive: true, force: true })
  } }
}
