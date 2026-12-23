import fs from 'node:fs'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import type { Layout } from '../cli/layout.js'
import { buildProviderCatalog, createRealUiAdapter, type UiBackendAdapter, type RealAdapterOptions } from './adapters.js'
import { createFixtureUiAdapter } from './fixtures.js'
import { OperationTracker } from './operations.js'
import { checkRequestBoundary, securityHeaders, UiSecurityManager } from './security.js'
import type { ConnectionPlanRequest, ConnectionStartRequest, UiMode } from './types.js'

const MAX_BODY_BYTES = 64 * 1024
const SSE_HEARTBEAT_MS = 15_000
const MAX_SSE_CLIENTS = 4

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
}

const PLACEHOLDER_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Remote Coding MCP — Local Management UI</title>
</head>
<body>
  <main>
    <h1>Remote Coding MCP — Local Management UI</h1>
    <p>The local management API is running on loopback. Static frontend assets (<code>dist/web/index.html</code>) have not been built yet.</p>
  </main>
</body>
</html>
`

class PayloadTooLargeError extends Error {}
class InvalidJsonError extends Error {}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    throw new PayloadTooLargeError('Request body exceeds 64 KiB limit.')
  }
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > MAX_BODY_BYTES) {
      throw new PayloadTooLargeError('Request body exceeds 64 KiB limit.')
    }
    chunks.push(buf)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new InvalidJsonError('Request body must be valid JSON.')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new InvalidJsonError('Request body must be a JSON object.')
  }
  return parsed as Record<string, unknown>
}

const PLAN_PROVIDERS = new Set(buildProviderCatalog('fixture').map(provider => provider.id))
const PLAN_FIELDS = new Set(['provider', 'repos', 'securityMode', 'clientPreset', 'redirectUri', 'customUrl', 'proposedOrigin', 'runtime', 'localPort'])
const CONSENT_FIELDS = new Set(['consentPublicAccess', 'consentUnsandboxed', 'confirmRebind'])

function isConnectionRequest(body: Record<string, unknown>, start: boolean): body is Record<string, unknown> & ConnectionStartRequest {
  if (Object.keys(body).some(key => !PLAN_FIELDS.has(key) && !(start && CONSENT_FIELDS.has(key)))) return false
  if (!PLAN_PROVIDERS.has(body.provider as ConnectionPlanRequest['provider']) || typeof body.repos !== 'string' || body.repos.length > 8192) return false
  if (body.securityMode !== undefined && body.securityMode !== 'sandboxed' && body.securityMode !== 'full-access') return false
  if (body.runtime !== undefined && !['native', 'pi', 'codex', 'dsh'].includes(body.runtime as string)) return false
  if (body.localPort !== undefined && (typeof body.localPort !== 'number' || !Number.isInteger(body.localPort) || body.localPort < 1024 || body.localPort > 65535)) return false
  for (const key of ['clientPreset', 'redirectUri', 'customUrl', 'proposedOrigin']) {
    const value = body[key]
    if (value !== undefined && (typeof value !== 'string' || value.length > 2048 || /[\u0000-\u001f\u007f]/.test(value))) return false
  }
  for (const key of CONSENT_FIELDS) if (body[key] !== undefined && typeof body[key] !== 'boolean') return false
  return true
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, securityHeaders({ 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders }))
  res.end(payload)
}

function sendText(res: ServerResponse, status: number, text: string, contentType = 'text/plain; charset=utf-8'): void {
  res.writeHead(status, securityHeaders({ 'Content-Type': contentType }))
  res.end(text)
}

function resolveStaticFile(staticDir: string, pathname: string): string | null {
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    return null
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return null
  const normalized = path.posix.normalize(decoded)
  if (normalized.startsWith('/..') || normalized.includes('/../')) return null

  const rootReal = fs.existsSync(staticDir) ? fs.realpathSync(staticDir) : path.resolve(staticDir)
  const rel = normalized === '/' ? 'index.html' : normalized.replace(/^\/+/, '')
  const candidate = path.resolve(rootReal, rel)
  if (candidate !== rootReal && !candidate.startsWith(`${rootReal}${path.sep}`)) {
    return null
  }
  try {
    const st = fs.statSync(candidate)
    if (!st.isFile()) return null
    const realCandidate = fs.realpathSync(candidate)
    if (!realCandidate.startsWith(`${rootReal}${path.sep}`)) return null
    return realCandidate
  } catch {
    return null
  }
}

export interface StartUiServerOptions {
  layout: Layout
  port?: number
  mode?: UiMode
  adapter?: UiBackendAdapter
  realOptions?: RealAdapterOptions
  staticDir?: string
  sessionTtlMs?: number
  bootstrapTtlMs?: number
  bootstrapToken?: string
  sseHeartbeatMs?: number
}

export interface RunningUiServer {
  httpServer: http.Server
  port: number
  baseUrl: string
  mode: UiMode
  bootstrapToken: string
  tracker: OperationTracker
  close: () => Promise<void>
}

export async function startUiServer(options: StartUiServerOptions): Promise<RunningUiServer> {
  const mode: UiMode = options.adapter?.mode ?? options.mode ?? 'real'
  const adapter = options.adapter ?? (mode === 'fixture' ? createFixtureUiAdapter() : createRealUiAdapter(options.layout, options.realOptions))
  const security = new UiSecurityManager({
    sessionTtlMs: options.sessionTtlMs,
    bootstrapToken: options.bootstrapToken,
    bootstrapTtlMs: options.bootstrapTtlMs,
  })
  const tracker = new OperationTracker()
  const staticDir = options.staticDir ?? path.join(options.layout.root, 'dist', 'web')
  const heartbeatMs = options.sseHeartbeatMs ?? SSE_HEARTBEAT_MS

  const sseClients = new Set<ServerResponse>()
  let boundPort = options.port ?? 0
  let closing = false

  const broadcastSse = (eventName: string, data: unknown) => {
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`
    for (const client of sseClients) {
      if (!client.writableEnded) {
        if (!client.write(frame)) client.destroy()
      }
    }
  }

  const unsubscribeTracker = tracker.subscribe((operation) => {
    broadcastSse('operation', { mode, operation })
  })

  const unsubscribeStatus = adapter.subscribeStatus?.(() => { if (!closing) broadcastSse('status', { mode }) })

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (closing) {
      sendJson(res, 503, { error: 'UI controller is shutting down.' })
      return
    }

    const method = (req.method ?? 'GET').toUpperCase()
    const rawUrl = req.url ?? '/'
    if (!rawUrl.startsWith('/') || rawUrl.startsWith('//') || rawUrl.includes('\\')) {
      sendJson(res, 400, { error: 'Invalid request path.' })
      return
    }
    const parsedUrl = new URL(rawUrl, `http://127.0.0.1:${boundPort}`)
    const pathname = parsedUrl.pathname

    const isMutatingMethod = method !== 'GET' && method !== 'HEAD'
    const boundary = checkRequestBoundary(req, boundPort, { requireOrigin: isMutatingMethod })
    if (!boundary.ok) {
      sendJson(res, boundary.status, { error: boundary.error })
      return
    }

    // Non-API requests serve static assets from dist/web/ (GET/HEAD only)
    if (!pathname.startsWith('/api/')) {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { error: 'Method not allowed.' })
        return
      }
      // Reject obvious traversal sequences even before staticDir lookup
      if (rawUrl.includes('..') || rawUrl.toLowerCase().includes('%2e%2e')) {
        sendText(res, 403, 'Forbidden')
        return
      }
      const file = resolveStaticFile(staticDir, pathname)
      if (file) {
        const ext = path.extname(file).toLowerCase()
        const contentType = MIME_TYPES[ext] ?? 'application/octet-stream'
        const content = fs.readFileSync(file)
        res.writeHead(200, securityHeaders({ 'Content-Type': contentType }))
        if (method === 'HEAD') res.end()
        else res.end(content)
        return
      }
      if (pathname === '/' || pathname === '/index.html') {
        res.writeHead(200, securityHeaders({ 'Content-Type': 'text/html; charset=utf-8' }))
        if (method === 'HEAD') res.end()
        else res.end(PLACEHOLDER_HTML)
        return
      }
      sendText(res, 404, 'Not found')
      return
    }

    // Bootstrap endpoint: exchanges one-time token for header credentials
    if (pathname === '/api/v1/auth/bootstrap') {
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'Use POST /api/v1/auth/bootstrap.' })
        return
      }
      let body: Record<string, unknown>
      try {
        body = await readJsonBody(req)
      } catch (err) {
        const status = err instanceof PayloadTooLargeError ? 413 : 400
        sendJson(res, status, { error: err instanceof Error ? err.message : 'Invalid request body.' })
        return
      }
      const token = typeof body.token === 'string' ? body.token : ''
      const exchanged = security.exchangeBootstrapToken(token)
      if (!exchanged) {
        sendJson(res, 401, { error: 'Invalid, expired, or already-consumed bootstrap token.' })
        return
      }
      sendJson(
        res,
        200,
        {
          ok: true,
          mode,
          sessionToken: exchanged.sessionId,
          csrfToken: exchanged.csrfToken,
          expiresAt: new Date(exchanged.expiresAt).toISOString(),
        },
      )
      return
    }

    // All other /api/v1/* endpoints require a valid operator session header
    const session = security.authenticateRequest(req)
    if (!session) {
      sendJson(res, 401, { error: 'Authentication required. Exchange the one-time unlock token via POST /api/v1/auth/bootstrap.' })
      return
    }

    // Mutating API routes require POST + X-RCM-CSRF
    if (isMutatingMethod && !security.verifyCsrf(req, session)) {
      sendJson(res, 403, { error: 'Missing or invalid X-RCM-CSRF header.' })
      return
    }

    // Enforce GET read-only semantics on mutating paths
    const isMutatingRoute =
      pathname === '/api/v1/connections/plan' ||
      pathname === '/api/v1/connections/start' ||
      pathname === '/api/v1/connections/stop' ||
      /^\/api\/v1\/operations\/[^/]+\/cancel$/.test(pathname) ||
      /^\/api\/v1\/clients\/[^/]+\/(reveal|access)$/.test(pathname)

    if (isMutatingRoute && method !== 'POST') {
      sendJson(res, 405, { error: 'This endpoint requires POST.' })
      return
    }

    // GET endpoints (strictly read-only)
    if (method === 'GET') {
      if (pathname === '/api/v1/capabilities') {
        sendJson(res, 200, await adapter.getCapabilities())
        return
      }
      if (pathname === '/api/v1/status') {
        sendJson(res, 200, await adapter.getStatus(tracker.getCurrentId()))
        return
      }
      if (pathname === '/api/v1/workspaces') {
        sendJson(res, 200, await adapter.getWorkspaces())
        return
      }
      if (pathname === '/api/v1/runtimes') {
        sendJson(res, 200, await adapter.getRuntimes())
        return
      }
      if (pathname === '/api/v1/clients') {
        sendJson(res, 200, await adapter.getClients())
        return
      }
      if (pathname === '/api/v1/diagnostics') {
        sendJson(res, 200, await adapter.getDiagnostics())
        return
      }
      if (pathname === '/api/v1/logs') {
        const rawLines = Number(parsedUrl.searchParams.get('lines') ?? '50')
        const lines = Number.isFinite(rawLines) ? rawLines : 50
        sendJson(res, 200, await adapter.getLogs(lines))
        return
      }
      const opMatch = /^\/api\/v1\/operations\/([^/]+)$/.exec(pathname)
      if (opMatch) {
        const op = tracker.get(decodeURIComponent(opMatch[1]!))
        if (!op) {
          sendJson(res, 404, { error: 'Operation not found.' })
          return
        }
        sendJson(res, 200, { mode, operation: op })
        return
      }
      if (pathname === '/api/v1/events') {
        if (sseClients.size >= MAX_SSE_CLIENTS) {
          sendJson(res, 429, { error: 'Too many event streams.' })
          return
        }
        res.writeHead(
          200,
          securityHeaders({
            'Content-Type': 'text/event-stream; charset=utf-8',
            Connection: 'keep-alive',
          }),
        )
        res.write(`event: ready\ndata: ${JSON.stringify({ mode, connectedAt: new Date().toISOString() })}\n\n`)
        const current = tracker.getCurrent()
        if (current) {
          res.write(`event: operation\ndata: ${JSON.stringify({ mode, operation: current })}\n\n`)
        }
        sseClients.add(res)
        const timer = setInterval(() => {
          if (!res.writableEnded && !res.write(': heartbeat\n\n')) res.destroy()
        }, heartbeatMs)
        timer.unref()
        const expiry = setTimeout(() => res.end(), Math.max(0, session.expiresAt - Date.now()))
        expiry.unref()
        res.on('close', () => {
          clearTimeout(expiry)
          clearInterval(timer)
          sseClients.delete(res)
        })
        return
      }
      sendJson(res, 404, { error: 'Unknown API endpoint.' })
      return
    }

    // POST endpoints
    if (method === 'POST') {
      let body: Record<string, unknown>
      try {
        body = await readJsonBody(req)
      } catch (err) {
        const status = err instanceof PayloadTooLargeError ? 413 : 400
        sendJson(res, status, { error: err instanceof Error ? err.message : 'Invalid JSON body.' })
        return
      }

      if (closing || !security.authenticateRequest(req)) {
        sendJson(res, 401, { error: 'Local session expired or shutting down.' })
        return
      }

      if (pathname === '/api/v1/connections/plan' || pathname === '/api/v1/connections/start') {
        const start = pathname.endsWith('/start')
        if (!isConnectionRequest(body, start)) {
          sendJson(res, 400, { error: 'Invalid connection request fields.' })
          return
        }
        if (start) {
          const result = await adapter.startConnection(body, tracker)
          sendJson(res, result.status, result.body)
        } else {
          sendJson(res, 200, await adapter.planConnection(body))
        }
        return
      }

      if (pathname === '/api/v1/connections/stop') {
        const result = await adapter.stopConnection(body.confirm === true, tracker)
        sendJson(res, result.status, result.body)
        return
      }

      const cancelMatch = /^\/api\/v1\/operations\/([^/]+)\/cancel$/.exec(pathname)
      if (cancelMatch) {
        const opId = decodeURIComponent(cancelMatch[1]!)
        const cancelled = tracker.cancel(opId)
        if (!cancelled) {
          sendJson(res, 404, { error: 'Operation not found.' })
          return
        }
        sendJson(res, 200, { mode, operation: cancelled })
        return
      }

      const accessMatch = /^\/api\/v1\/clients\/([^/]+)\/access$/.exec(pathname)
      if (accessMatch) {
        const access = body.access
        if (access !== 'read-only' && access !== 'development') {
          sendJson(res, 400, { error: 'Choose read-only or development.' })
          return
        }
        if (!adapter.setClientAccess) {
          sendJson(res, 409, { error: 'Client access management is unavailable.' })
          return
        }
        const result = await adapter.setClientAccess(decodeURIComponent(accessMatch[1]!), access)
        sendJson(res, result.status, result.body)
        return
      }

      const revealMatch = /^\/api\/v1\/clients\/([^/]+)\/reveal$/.exec(pathname)
      if (revealMatch) {
        const clientId = decodeURIComponent(revealMatch[1]!)
        const result = await adapter.revealClientSecret(clientId)
        if (!security.authenticateRequest(req) || closing) {
          sendJson(res, 401, { error: 'Session expired.' })
          return
        }
        sendJson(res, result.status, result.body, { 'Cache-Control': 'no-store' })
        return
      }

      sendJson(res, 404, { error: 'Unknown API endpoint.' })
      return
    }

    sendJson(res, 405, { error: 'Method not allowed.' })
  }

  const httpServer = http.createServer((req, res) => {
    void handleRequest(req, res).catch(() => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'Local UI request failed.' })
      } else if (!res.writableEnded) {
        res.end()
      }
    })
  })

  httpServer.maxConnections = 32
  httpServer.headersTimeout = 10_000
  httpServer.requestTimeout = 15_000
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject)
    httpServer.listen({ host: '127.0.0.1', port: boundPort }, () => {
      httpServer.removeListener('error', reject)
      const addr = httpServer.address() as AddressInfo | null
      if (!addr) {
        reject(new Error('Failed to determine bound UI server port.'))
        return
      }
      boundPort = addr.port
      resolve()
    })
  })

  let shutdown: Promise<void> | undefined
  const close = (): Promise<void> => shutdown ??= (async () => {
    closing = true
    unsubscribeTracker()
    unsubscribeStatus?.()
    tracker.cancelAll()
    for (const client of sseClients) if (!client.writableEnded) client.end()
    sseClients.clear()
    const closedHttp = new Promise<void>((resolve) => {
      httpServer.close(() => resolve())
      httpServer.closeAllConnections()
    })
    await Promise.all([closedHttp, adapter.close?.()])
  })()

  return {
    httpServer,
    port: boundPort,
    baseUrl: `http://127.0.0.1:${boundPort}`,
    mode,
    bootstrapToken: security.getBootstrapToken(),
    tracker,
    close,
  }
}
