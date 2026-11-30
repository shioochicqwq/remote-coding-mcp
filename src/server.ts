import { randomBytes, webcrypto } from 'node:crypto'
if (typeof globalThis.crypto === 'undefined') {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto })
}
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import { isIP } from 'node:net'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { OAuthService } from './auth/oauth.js'
import { assertSafeStartup, SERVICE_VERSION, type ServerConfig } from './config.js'
import { GitHubClient } from './github/client.js'
import { createMcpServer } from './protocol/server.js'
import { JobManager } from './runtime/job-manager.js'
import type { RuntimeProviderId } from './runtime/provider.js'
import { RuntimePool } from './runtime/registry.js'
import { WorkspaceManager } from './workspace/manager.js'
import { StateStore } from './workspace/store.js'

export interface RunningServer {
  httpServer: http.Server
  port: number
  baseUrl: string
  store: StateStore
  workspaces: WorkspaceManager
  jobs: JobManager
  oauth: OAuthService
  close: () => Promise<void>
}

class PayloadTooLarge extends Error {}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  if (Number(req.headers['content-length']) > maxBytes) throw new PayloadTooLarge()
  const chunks: Buffer[] = []
  let size = 0
  for await (const c of req.iterator({ destroyOnReturn: false })) {
    const chunk = Buffer.isBuffer(c) ? c : Buffer.from(c)
    size += chunk.length
    if (size > maxBytes) throw new PayloadTooLarge()
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) throw new SyntaxError('Missing JSON request body')
  return JSON.parse(raw)
}

export async function startRemoteCodingServer(config: ServerConfig, options: {
  // Trusted dependency injection for tests; neither env configuration nor MCP can set this.
  testLocalRemotes?: ReadonlyMap<string, string>
} = {}): Promise<RunningServer> {
  assertSafeStartup(config)
  const publicUrl = new URL(config.publicBaseUrl)
  const store = new StateStore(config.dataDir)
  await store.init()

  const workspaces = new WorkspaceManager(config, store, options.testLocalRemotes)
  await workspaces.init()

  const jobs = new JobManager(config, store, workspaces)
  const interruptedCount = await jobs.init()
  const runtimes = new RuntimePool(config, store, workspaces)
  const SESSION_TTL_MS = 12 * 60 * 60 * 1000
  const MAX_SESSION_MOUNTS = 512
  const sessionMounts = new Map<string, { principal: string; provider: RuntimeProviderId; workspaceId?: string; updatedAt: number }>()
  function getHeaderSessionId(req: IncomingMessage): string | undefined {
    const raw = req.headers['mcp-session-id'] ?? req.headers['x-rcm-session-id']
    const val = Array.isArray(raw) ? raw[0] : raw
    if (typeof val !== 'string') return undefined
    const trimmed = val.trim()
    return /^[a-zA-Z0-9._-]{1,128}$/.test(trimmed) ? trimmed : undefined
  }
  function pruneSessionMounts(now: number): void {
    for (const [k, v] of sessionMounts) {
      if (now - v.updatedAt > SESSION_TTL_MS) sessionMounts.delete(k)
    }
    while (sessionMounts.size > MAX_SESSION_MOUNTS) {
      const oldest = sessionMounts.keys().next().value
      if (!oldest) break
      sessionMounts.delete(oldest)
    }
  }
  await runtimes.init()

  const github = new GitHubClient(config)
  const oauth = new OAuthService(config)
  await oauth.validateConfiguration()
  const enrollmentBuckets = new Map<string, { count: number; expires: number }>()
  function permitEnrollment(req: IncomingMessage): boolean {
    if (config.deploymentProfile !== 'isolated') return true
    // Only a loopback peer may supply the client address: a local proxy, or cloudflared
    // (which sets CF-Connecting-IP rather than X-Real-IP).
    const peer = req.socket.remoteAddress ?? ''
    const loopbackPeer = peer === '127.0.0.1' || peer === '::1'
    const forwarded = [req.headers['x-real-ip'], req.headers['cf-connecting-ip']]
      .find((value): value is string => typeof value === 'string' && isIP(value) !== 0)
    const ip = loopbackPeer && forwarded ? forwarded : peer
    const now = Date.now()
    if (enrollmentBuckets.size >= 512) {
      for (const [k, bucket] of enrollmentBuckets) if (bucket.expires <= now) enrollmentBuckets.delete(k)
    }
    const bucket = enrollmentBuckets.get(ip)
    if (bucket && bucket.expires > now) return ++bucket.count <= 12
    if (enrollmentBuckets.size >= 512) return false
    enrollmentBuckets.set(ip, { count: 1, expires: now + 60_000 })
    return true
  }

  const handleHttp = async (req: IncomingMessage, res: ServerResponse) => {
    try {
      if (!req.url?.startsWith('/') || req.url.startsWith('//') || req.url.startsWith('/\\')) {
        res.writeHead(400, { Connection: 'close' }).end()
        return
      }
      const url = new URL(req.url, publicUrl)
      if (config.deploymentProfile !== 'development' && req.headers.origin && req.headers.origin !== publicUrl.origin) {
        res.writeHead(403, { Connection: 'close' }).end()
        return
      }

      if (req.method === 'GET' && url.pathname === '/healthz') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(
          JSON.stringify({
            ok: true,
            service: 'remote-coding-mcp',
            version: SERVICE_VERSION,
            auth_mode: config.authMode,
            deployment_profile: config.deploymentProfile,
            exec_backend: config.deploymentProfile === 'preview' ? 'disabled' : config.execBackend,
            isolation: config.deploymentProfile === 'isolated' && config.execBackend === 'sandbox' ? 'sandbox' : 'none',
            runtime_provider: config.runtimeProvider,
            runtime_tool_mode: config.runtimeToolMode,
            enabled_runtime_providers: runtimes.enabledProviderIds(),
            allow_image_content: config.allowImageContent,
            interrupted_recovered_on_boot: interruptedCount,
          }),
        )
        return
      }

      const mcpMatch = /^\/mcp(?:\/v1)?(?:\/(native|pi|dsh|codex))?$/.exec(url.pathname)
      const isMcpPath = mcpMatch !== null
      const staticProvider = mcpMatch?.[1] as RuntimeProviderId | undefined

      if (((req.method === 'POST' && (url.pathname === '/oauth/register' || url.pathname === '/oauth/authorize')) ||
           (req.method === 'GET' && config.oauthClientRegistry && url.pathname === '/oauth/authorize')) &&
          !permitEnrollment(req)) {
        res.writeHead(429, { 'Retry-After': '60', 'Cache-Control': 'no-store', Connection: 'close' }).end()
        return
      }
      // OAuth 2.1 Discovery, DCR, Authorize, Token, Revoke
      if (!isMcpPath && (await oauth.handleRequest(req, res, url))) {
        return
      }

      // MCP Streamable HTTP endpoint (/mcp and versioned alias /mcp/v1)
      if (isMcpPath) {
        const access = await oauth.verifyBearerHeader(req.headers.authorization)
        if (!access) {
          res.writeHead(401, {
            Connection: 'close',
            'Cache-Control': 'no-store',
            'Content-Type': 'application/json; charset=utf-8',
            'WWW-Authenticate': oauth.getUnauthorizedHeader(),
          })
          res.end(JSON.stringify({ error: 'unauthorized', message: 'Valid Bearer token required.' }))
          return
        }

        if (req.method === 'GET' || req.method === 'DELETE') {
          // Google Connected Apps MCP spec explicitly supports HTTP 405 for stateless servers.
          res.writeHead(405, { Allow: 'POST', 'Content-Type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ error: 'method_not_allowed', message: 'Use HTTP POST for stateless Streamable HTTP MCP.' }))
          return
        }

        if (req.method !== 'POST') {
          res.writeHead(405, { Allow: 'POST' })
          res.end()
          return
        }

        let body: unknown
        try {
          body = await readJsonBody(req, config.deploymentProfile === 'preview' ? 64 * 1024 : 2 * 1024 * 1024)
        } catch (err) {
          if (res.destroyed) return
          if (err instanceof PayloadTooLarge) {
            res.writeHead(413, { Connection: 'close' }).end()
            return
          }
          res.writeHead(400, { Connection: 'close', 'Content-Type': 'application/json; charset=utf-8' })
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              error: { code: -32700, message: 'Parse error: invalid JSON body' },
              id: null,
            }),
          )
          return
        }

        const now = Date.now()
        pruneSessionMounts(now)
        let sessionId = getHeaderSessionId(req)
        const isInitialize =
          body !== null &&
          typeof body === 'object' &&
          !Array.isArray(body) &&
          (body as { method?: unknown }).method === 'initialize'
        if (!staticProvider && !sessionId && isInitialize) {
          sessionId = `rcm_sess_${randomBytes(12).toString('hex')}`
        }
        if (sessionId) {
          res.setHeader('Mcp-Session-Id', sessionId)
        }
        const existingMount = sessionId ? sessionMounts.get(sessionId) : undefined
        const mountedProvider =
          existingMount && existingMount.principal === (access.principal ?? '') ? existingMount.provider : undefined
        const requestedProvider: RuntimeProviderId = staticProvider ?? mountedProvider ?? config.runtimeProvider

        if (requestedProvider !== 'native' && !runtimes.get(requestedProvider)) {
          res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end(
            JSON.stringify({
              error: 'runtime_provider_unavailable',
              message: `Runtime provider "${requestedProvider}" is not enabled on this server (enabled: ${runtimes.enabledProviderIds().join(', ')}).`,
            }),
          )
          return
        }

        res.setHeader('X-RCM-Active-Harness', requestedProvider)

        const onMountHarness =
          !staticProvider && sessionId
            ? (provider: RuntimeProviderId, workspaceId: string) => {
                const prev = sessionMounts.get(sessionId!)?.provider ?? requestedProvider
                sessionMounts.set(sessionId!, {
                  principal: access.principal ?? '',
                  provider,
                  workspaceId,
                  updatedAt: Date.now(),
                })
                res.setHeader('X-RCM-Active-Harness', provider)
                return { mounted: true, catalogSwitched: prev !== provider }
              }
            : undefined

        // Fresh McpServer + StreamableHTTPServerTransport per request:
        // static /mcp/<provider> or session-mounted /mcp serves only that single harness's unprefixed catalog.
        const mcpServer = createMcpServer(
          { config, store, workspaces, jobs, github, runtimes, activeProvider: requestedProvider, sessionId, onMountHarness },
          access,
        )
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        })
        await mcpServer.connect(transport)
        res.on('close', () => {
          void transport.close()
          void mcpServer.close()
        })
        await transport.handleRequest(req, res, body)
        return
      }

      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: 'not_found' }))
    } catch {
      if (!res.destroyed && !res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(
          JSON.stringify({
            error: 'internal_server_error',
          }),
        )
      }
    }
  }

  const httpServer = http.createServer({ requestTimeout: 30_000, connectionsCheckingInterval: 5_000 }, (req, res) => {
    void handleHttp(req, res)
  })
  httpServer.headersTimeout = 10_000
  if (config.deploymentProfile !== 'development') httpServer.maxConnections = 64

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject)
    httpServer.listen(config.port, config.host, () => resolve())
  })

  const addr = httpServer.address()
  const actualPort = typeof addr === 'object' && addr ? addr.port : config.port
  const localHost = config.host.includes(':') && !config.host.startsWith('[') ? `[${config.host}]` : config.host
  const baseUrl = `http://${localHost}:${actualPort}`

  return {
    httpServer,
    port: actualPort,
    baseUrl,
    store,
    workspaces,
    jobs,
    oauth,
    close: async () => {
      await jobs.shutdown()
      await runtimes.shutdown()
      await new Promise<void>((resolve) => httpServer.close(() => resolve()))
    },
  }
}
