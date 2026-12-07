import fs from 'node:fs/promises'
import path from 'node:path'
import { assertWindowsPrivatePaths, assertWindowsPrivateFile } from './platform/windows-acl.js'
import { randomBytes, webcrypto } from 'node:crypto'
if (typeof globalThis.crypto === 'undefined') {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto })
}
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import { isIP } from 'node:net'
import { performance } from 'node:perf_hooks'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { isInitializeRequest, isJSONRPCRequest } from '@modelcontextprotocol/sdk/types.js'
import { ConnectionTelemetryStore, isHandshakeComplete } from './auth/connection-telemetry.js'
import { OAuthService } from './auth/oauth.js'
import { assertSafeStartup, SERVICE_VERSION, type ServerConfig } from './config.js'
import { GitHubClient } from './github/client.js'
import { AgentManager } from './delegation/manager.js'
import { createDshAgentAdapter } from './delegation/dsh.js'
import { createAgyRemoteAgentAdapter } from './delegation/agy-remote.js'
import { createDevBridgeAgentAdapter, probeDevBridge } from './delegation/dev-bridge.js'
import { createMcpServer } from './protocol/server.js'
import { verifyWorkerIdentity } from './runtime/worker-launch.js'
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
  telemetry: ConnectionTelemetryStore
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
  if (process.platform === 'win32' && config.authMode === 'oauth21') {
    // Never treat the experimental opt-in as proof of filesystem security.
    // The native OS check runs before state initialization or opening a socket.
    assertWindowsPrivatePaths([config.dataDir, config.workspaceDir, config.oauthClientRegistry])
    const state = path.join(config.dataDir, 'state')
    try {
      const info = await fs.lstat(state)
      assertWindowsPrivatePaths([state])
      if (!info.isDirectory()) throw new Error('Windows state must be a private directory.')
      const entries = await fs.readdir(state)
      for (const entry of entries) assertWindowsPrivateFile(path.join(state, entry))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  const publicUrl = new URL(config.publicBaseUrl)
  const store = new StateStore(config.dataDir)
  await store.init()

  const workspaces = new WorkspaceManager(config, store, options.testLocalRemotes)
  await workspaces.init()

  if (config.workerIdentity) await verifyWorkerIdentity(config.workerIdentity, config.workspaceDir, config.dataDir)

  const sourceCommit = process.env.RCM_SOURCE_COMMIT
  if (config.agentDevBridge) await probeDevBridge(config.agentDevBridge.socketPath)
  const agentAdapter = config.agentDevBridge
    ? createDevBridgeAgentAdapter(config, workspaces)
    : await createDshAgentAdapter(config, workspaces)
  const agyAdapter = createAgyRemoteAgentAdapter(config)
  const adapters = [agentAdapter, agyAdapter].filter(a => a !== undefined)
  const agents = adapters.length ? new AgentManager(config, workspaces, adapters) : undefined
  await agents?.init()

  const jobs = new JobManager(config, store, workspaces)
  const interruptedCount = await jobs.init()
  const runtimes = new RuntimePool(config, store, workspaces)
  const SESSION_TTL_MS = 12 * 60 * 60 * 1000
  const MAX_SESSIONS = 512
  interface HarnessSession {
    readonly principal: string | undefined
    provider: RuntimeProviderId
    workspaceId?: string
    lastActiveAt: number
  }
  const sessions = new Map<string, HarnessSession>()
  function getHeaderSessionId(req: IncomingMessage): string | null | undefined {
    const standard = req.headers['mcp-session-id']
    const legacy = req.headers['x-rcm-session-id']
    if (standard !== undefined && legacy !== undefined && standard !== legacy) return null
    const value = standard ?? legacy
    if (value === undefined) return undefined
    return typeof value === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(value) ? value : null
  }
  function getOwnedSession(id: string, principal: string | undefined, now: number): HarnessSession | undefined {
    const session = sessions.get(id)
    if (!session) return undefined
    if (now - session.lastActiveAt >= SESSION_TTL_MS) {
      sessions.delete(id)
      return undefined
    }
    return session.principal === principal ? session : undefined
  }
  function touchSession(id: string, session: HarnessSession, now: number): void {
    session.lastActiveAt = now
    // Keep the least recently active session first for capacity eviction.
    sessions.delete(id)
    sessions.set(id, session)
  }
  function bindSession(id: string, principal: string | undefined, provider: RuntimeProviderId): void {
    const now = performance.now()
    for (const [key, session] of sessions) {
      if (now - session.lastActiveAt >= SESSION_TTL_MS) sessions.delete(key)
    }
    if (sessions.size >= MAX_SESSIONS) {
      const oldest = sessions.keys().next().value
      if (oldest !== undefined) sessions.delete(oldest)
    }
    sessions.set(id, { principal, provider, lastActiveAt: now })
  }
  function sessionNotFound(res: ServerResponse): void {
    res.writeHead(404, { 'Cache-Control': 'no-store', Connection: 'close', 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null }))
  }
  await runtimes.init()

  const github = new GitHubClient(config)
  const telemetry = new ConnectionTelemetryStore(config.dataDir)
  const oauth = new OAuthService(config, {
    onOAuthAuthorized: (clientId) => telemetry.recordOAuthAuthorized(clientId),
  })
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

  let closing = false
  const rejectDuringShutdown = (res: ServerResponse) => {
    res.writeHead(503, { Connection: 'close', 'Cache-Control': 'no-store' }).end()
  }
  const handleHttp = async (req: IncomingMessage, res: ServerResponse) => {
    if (closing) return rejectDuringShutdown(res)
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
            ...(sourceCommit && /^[a-f0-9]{40}$/.test(sourceCommit) ? { source_commit: sourceCommit } : {}),
            auth_mode: config.authMode,
            deployment_profile: config.deploymentProfile,
            exec_backend: config.deploymentProfile === 'preview' ? 'disabled' : config.execBackend,
            isolation: config.deploymentProfile === 'isolated' && config.execBackend === 'sandbox' ? 'sandbox' : 'none',
            runtime_provider: config.runtimeProvider,
            runtime_tool_mode: config.runtimeToolMode,
            enabled_runtime_providers: runtimes.enabledProviderIds(),
            ...(agents ? { agent_delegation: { harness: adapters[0].id, harnesses: adapters.map(a => a.id), isolation: config.agentDevBridge ? 'dev-harness' : config.execBackend === 'sandbox' ? 'sandbox' : 'full-access' } } : {}),
            ...(config.workerIdentity ? { full_access_worker_identity: 'separate' } : {}),
            allow_image_content: config.allowImageContent,
            interrupted_recovered_on_boot: interruptedCount,
          }),
        )
        return
      }

      if (req.method === 'GET' && url.pathname === '/internal/connection-status') {
        const peer = req.socket.remoteAddress ?? ''
        const isDirectLoopback =
          (peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1') &&
          req.headers['x-forwarded-for'] === undefined &&
          req.headers['x-real-ip'] === undefined &&
          req.headers['cf-connecting-ip'] === undefined &&
          req.headers.forwarded === undefined
        if (!isDirectLoopback) {
          res.writeHead(403, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ error: 'forbidden', message: 'Loopback access only.' }))
          return
        }
        const snapshot = await telemetry.read()
        const clientIdParam = url.searchParams.get('client_id')
        if (clientIdParam) {
          const client = snapshot.clients[clientIdParam] ?? null
          res.writeHead(200, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({
            ok: true,
            client_id: clientIdParam,
            handshake_complete: isHandshakeComplete(client),
            client,
            global: snapshot.global,
          }))
          return
        }
        res.writeHead(200, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: true, ...snapshot }))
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

        // Static harness endpoints never take part in dynamic session routing.
        const sessionId = staticProvider ? undefined : getHeaderSessionId(req)
        const session = typeof sessionId === 'string' ? getOwnedSession(sessionId, access.principal, performance.now()) : undefined
        if (sessionId === null || (sessionId !== undefined && !session)) {
          sessionNotFound(res)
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

        if (closing) return rejectDuringShutdown(res)
        const initializeRequest = isJSONRPCRequest(body) && isInitializeRequest(body) ? body : undefined
        const now = performance.now()
        if (sessionId !== undefined && session) {
          // Body reads can outlive the idle timeout or the session's eviction.
          if (getOwnedSession(sessionId, access.principal, now) !== session) {
            sessionNotFound(res)
            return
          }
          if (initializeRequest) {
            res.writeHead(400, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32600, message: 'Session already initialized' }, id: initializeRequest.id }))
            return
          }
          touchSession(sessionId, session, now)
        }
        const requestedProvider: RuntimeProviderId = staticProvider ?? session?.provider ?? config.runtimeProvider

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
          sessionId !== undefined && session
            ? (provider: RuntimeProviderId, workspaceId: string) => {
                const mountedAt = performance.now()
                // An asynchronous workspace open must not restore a session that expired or was evicted.
                if (getOwnedSession(sessionId, access.principal, mountedAt) !== session) {
                  return { mounted: false, catalogSwitched: false }
                }
                const catalogSwitched = session.provider !== provider
                session.provider = provider
                session.workspaceId = workspaceId
                touchSession(sessionId, session, mountedAt)
                if (!res.headersSent) res.setHeader('X-RCM-Active-Harness', provider)
                return { mounted: true, catalogSwitched }
              }
            : undefined

        // Only a fresh dynamic initialize uses SDK session creation. Subsequent requests use fresh
        // stateless transports after the outer ownership check, so each sees the current catalog.
        const issueSession = !staticProvider && sessionId === undefined && initializeRequest !== undefined
        const mcpServer = createMcpServer(
          { config, store, workspaces, jobs, github, runtimes, agents, activeProvider: requestedProvider, sessionId, onMountHarness },
          access,
        )
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: issueSession
            ? () => {
                let id: string
                do {
                  id = `rcm_sess_${randomBytes(16).toString('hex')}`
                } while (sessions.has(id))
                return id
              }
            : undefined,
          onsessioninitialized: issueSession ? (id) => bindSession(id, access.principal, requestedProvider) : undefined,
          enableJsonResponse: true,
        })
        await mcpServer.connect(transport)
        res.on('close', () => {
          void transport.close()
          void mcpServer.close()
        })
        if (closing) return rejectDuringShutdown(res)
        const isToolsListRequest = isJSONRPCRequest(body) && body.method === 'tools/list'
        if (initializeRequest || isToolsListRequest) {
          const origSend = transport.send.bind(transport)
          transport.send = async (message, options) => {
            if (message && typeof message === 'object' && 'result' in message && message.result !== undefined) {
              const writeTelemetry = initializeRequest
                ? telemetry.recordMcpInitialized({
                    clientId: access.principal,
                    provider: requestedProvider,
                    clientName: (initializeRequest.params as { clientInfo?: { name?: unknown } } | undefined)?.clientInfo?.name,
                  })
                : telemetry.recordToolsListed({
                    clientId: access.principal,
                    provider: requestedProvider,
                  })
              await writeTelemetry.catch(() => {})
            }
            return origSend(message, options)
          }
        }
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

  let closePromise: Promise<void> | undefined
  return {
    httpServer,
    port: actualPort,
    baseUrl,
    store,
    workspaces,
    jobs,
    oauth,
    telemetry,
    close: () => {
      if (closePromise) return closePromise
      closing = true
      const drained = new Promise<void>((resolve) => httpServer.close(() => resolve()))
      closePromise = Promise.all([drained, jobs.shutdown(), runtimes.shutdown(), agents?.close()]).then(() => {})
      return closePromise
    },
  }
}
