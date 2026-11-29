import { webcrypto } from 'node:crypto'
if (typeof globalThis.crypto === 'undefined') {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto })
}
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { OAuthService } from './auth/oauth.js'
import type { ServerConfig } from './config.js'
import { GitHubClient } from './github/client.js'
import { createMcpServer } from './protocol/server.js'
import { JobManager } from './runtime/job-manager.js'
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

function readJsonBody(req: IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > maxBytes) {
        reject(new Error('Request payload exceeds limit'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) return resolve(undefined)
      try {
        resolve(JSON.parse(raw))
      } catch (err) {
        reject(err)
      }
    })
    req.on('error', reject)
  })
}

export async function startRemoteCodingServer(config: ServerConfig): Promise<RunningServer> {
  const store = new StateStore(config.dataDir)
  await store.init()

  const workspaces = new WorkspaceManager(config, store)
  await workspaces.init()

  const jobs = new JobManager(config, store, workspaces)
  const interruptedCount = await jobs.init()

  const github = new GitHubClient(config)
  const oauth = new OAuthService(config)

  const handleHttp = async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)

      if (req.method === 'GET' && url.pathname === '/healthz') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(
          JSON.stringify({
            ok: true,
            service: 'remote-coding-mcp',
            version: '0.1.0',
            auth_mode: config.authMode,
            exec_backend: config.execBackend,
            interrupted_recovered_on_boot: interruptedCount,
          }),
        )
        return
      }

      // Start reading POST body for /mcp BEFORE any await so IncomingMessage events are never missed.
      const isMcpPath = url.pathname === '/mcp' || url.pathname === '/mcp/v1'
      const bodyPromise = isMcpPath && req.method === 'POST' ? readJsonBody(req) : Promise.resolve(undefined)

      // OAuth 2.1 Discovery, DCR, Authorize, Token, Revoke
      if (!isMcpPath && (await oauth.handleRequest(req, res, url))) {
        return
      }

      // MCP Streamable HTTP endpoint (/mcp and versioned alias /mcp/v1)
      if (isMcpPath) {
        const authorized = await oauth.verifyBearerHeader(req.headers.authorization)
        if (!authorized) {
          res.writeHead(401, {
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
          body = await bodyPromise
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              error: { code: -32700, message: 'Parse error: invalid JSON body' },
              id: null,
            }),
          )
          return
        }

        // Fresh stateless McpServer + StreamableHTTPServerTransport per request:
        // zero dependency on MCP transport session IDs; all state lives in durable workspaces.
        const mcpServer = createMcpServer({ config, workspaces, jobs, github })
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
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(
          JSON.stringify({
            error: 'internal_server_error',
            message: err instanceof Error ? err.message : String(err),
          }),
        )
      }
    }
  }

  const httpServer = http.createServer((req, res) => {
    void handleHttp(req, res)
  })

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject)
    httpServer.listen(config.port, config.host, () => resolve())
  })

  const addr = httpServer.address()
  const actualPort = typeof addr === 'object' && addr ? addr.port : config.port
  const baseUrl = `http://${config.host}:${actualPort}`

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
      await new Promise<void>((resolve) => httpServer.close(() => resolve()))
    },
  }
}
