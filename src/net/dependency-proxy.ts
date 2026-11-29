import dns from 'node:dns/promises'
import fs from 'node:fs/promises'
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
  request as httpRequest,
} from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { isBlockedAddress, isListedDependencyHost, normalizeDependencyHost } from './host-policy.js'

/** Directory under DATA_DIR that holds per-job egress sockets. Never inside a workspace. */
export const EGRESS_DIRECTORY = 'egress'

/** Loopback port the in-sandbox bridge listens on; the proxy itself never binds TCP. */
export const DEPENDENCY_BRIDGE_PORT = 8899

const CONNECT_PORT = 443
const PLAIN_HTTP_PORT = 80
const JOB_ID = /^[A-Za-z0-9_-]{1,64}$/
const SOCKET_ENTRY = /^[A-Za-z0-9_-]{1,64}\.sock$/
const MAX_AUTHORITY_LENGTH = 300
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

export interface DependencyProxyLimits {
  /** Total bytes (both directions) one job may transfer through the proxy. */
  maxJobBytes: number
  /** Total connections one job may open. */
  maxConnections: number
  /** Concurrent connections one job may hold. */
  maxConcurrentConnections: number
  /** Upper bound for DNS resolution plus the TCP connect to the registry. */
  connectTimeoutMs: number
  /** A connection with no traffic for this long is destroyed. */
  idleTimeoutMs: number
}

export const DEPENDENCY_PROXY_LIMITS: Readonly<DependencyProxyLimits> = {
  maxJobBytes: 256 * 1024 * 1024,
  maxConnections: 256,
  maxConcurrentConnections: 32,
  connectTimeoutMs: 30_000,
  idleTimeoutMs: 120_000,
}

export interface DependencyProxyEvent {
  type: 'connect' | 'deny' | 'close' | 'error'
  /** The requested hostname only. Never a path, query string, header or payload. */
  host?: string
  reason?: string
}

export interface DependencyProxyOptions {
  jobId: string
  dataDir: string
  /** Registry hostnames. An empty list is rejected: the feature stays disabled. */
  allowHosts: readonly string[]
  limits?: Partial<DependencyProxyLimits>
  /** Trusted-side diagnostics callback. Receives hostnames only, never request paths. */
  onEvent?: (event: DependencyProxyEvent) => void
}

export interface DependencyProxyStats {
  connections: number
  denied: number
  bytesIn: number
  bytesOut: number
}

export interface DependencyProxyHandle {
  /** Host path of the listening UNIX socket. Never log this value or pass it to a tool response. */
  readonly socketPath: string
  stats(): Readonly<DependencyProxyStats>
  close(): Promise<void>
}

interface UpstreamTarget {
  host: string
  port: number
}

interface ResolvedAddress {
  address: string
  family: number
}

function isHttpUrlTarget(value: string | undefined): URL | null {
  if (!value) return null
  try {
    const url = new URL(value)
    return url.protocol === 'http:' ? url : null
  } catch {
    return null
  }
}

/**
 * Strict `host:port` parser for CONNECT. Rejects userinfo, paths, bracketed/IPv6 literals,
 * IP literals, non-443 ports and anything that is not a lowercase DNS name.
 */
function parseConnectAuthority(authority: string | undefined): UpstreamTarget | null {
  if (!authority || authority.length > MAX_AUTHORITY_LENGTH) return null
  if (/[@/?#\s\x00-\x1f\x7f]/u.test(authority)) return null
  const separator = authority.lastIndexOf(':')
  if (separator <= 0) return null
  const rawHost = authority.slice(0, separator)
  const rawPort = authority.slice(separator + 1)
  if (!/^\d{1,5}$/.test(rawPort) || Number(rawPort) !== CONNECT_PORT) return null
  if (rawHost.includes(':') || rawHost.includes('[') || rawHost.includes(']')) return null
  if (net.isIP(rawHost) !== 0) return null
  try {
    return { host: normalizeDependencyHost(rawHost), port: CONNECT_PORT }
  } catch {
    return null
  }
}

/** Creates `<DATA_DIR>/egress` as a 0700 directory owned by the service user. */
async function prepareEgressDirectory(dataDir: string): Promise<string> {
  const dir = path.join(dataDir, EGRESS_DIRECTORY)
  // Filesystem errors are re-thrown without the path: these messages can reach tool responses.
  try {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 })
    const stat = await fs.lstat(dir)
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error('The dependency egress directory is not a private directory.')
    }
    await fs.chmod(dir, 0o700)
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('The dependency egress directory')) throw err
    const code = (err as NodeJS.ErrnoException).code
    throw new Error(`The dependency egress directory is not usable${code ? ` (${code})` : ''}.`)
  }
  return dir
}

async function prepareSocketPath(dataDir: string, jobId: string): Promise<string> {
  const dir = await prepareEgressDirectory(dataDir)
  const socketPath = path.join(dir, `${jobId}.sock`)
  try {
    const existing = await fs.lstat(socketPath)
    if (!existing.isSocket()) throw new Error('A non-socket entry already occupies the dependency proxy path.')
    await fs.unlink(socketPath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return socketPath
    if (err instanceof Error && err.message.startsWith('A non-socket entry')) throw err
    const code = (err as NodeJS.ErrnoException).code
    throw new Error(`The dependency proxy socket path is not usable${code ? ` (${code})` : ''}.`)
  }
  return socketPath
}

/**
 * Removes leftover egress sockets from a previous process. Only socket files that match the
 * per-job naming scheme are touched; this assumes a single control plane owns DATA_DIR.
 */
export async function cleanupStaleEgressSockets(dataDir: string): Promise<void> {
  const dir = path.join(dataDir, EGRESS_DIRECTORY)
  let entries: string[]
  try {
    entries = await fs.readdir(dir)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
    throw err
  }
  for (const entry of entries) {
    if (!SOCKET_ENTRY.test(entry)) continue
    const target = path.join(dir, entry)
    const stat = await fs.lstat(target).catch(() => null)
    if (stat?.isSocket()) await fs.unlink(target).catch(() => {})
  }
}

function isPrivateStat(stat: { mode: number }): boolean {
  return (stat.mode & 0o077) === 0
}

/**
 * Trusted-side egress proxy for one job. It listens on a UNIX socket (never on TCP), accepts
 * only CONNECT host:443 and plain GET/HEAD to absolute `http://` URLs, matches the hostname
 * against the allowlist, resolves DNS itself, refuses non-public addresses, and pipes raw
 * bytes so TLS stays end to end. It never sees or logs request paths.
 */
export async function startDependencyProxy(options: DependencyProxyOptions): Promise<DependencyProxyHandle> {
  if (!JOB_ID.test(options.jobId)) throw new Error('Invalid job id for the dependency proxy.')
  const allowHosts = options.allowHosts.map((host) => normalizeDependencyHost(host))
  if (allowHosts.length === 0) {
    throw new Error('The dependency network is disabled: no allowed package registry hosts are configured.')
  }
  const limits: DependencyProxyLimits = { ...DEPENDENCY_PROXY_LIMITS, ...options.limits }
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isFinite(value) || value <= 0) throw new Error(`Invalid dependency proxy limit: ${name}.`)
  }
  const emit = (event: DependencyProxyEvent): void => {
    try {
      options.onEvent?.(event)
    } catch {
      // A diagnostic callback must never break proxying.
    }
  }

  const socketPath = await prepareSocketPath(options.dataDir, options.jobId)
  const sockets = new Set<net.Socket>()
  const stats: DependencyProxyStats = { connections: 0, denied: 0, bytesIn: 0, bytesOut: 0 }
  let concurrentConnections = 0
  let totalBytes = 0
  let exhausted = false
  let closed = false
  let closePromise: Promise<void> | undefined

  function charge(bytes: number): void {
    totalBytes += bytes
    if (totalBytes <= limits.maxJobBytes || exhausted) return
    exhausted = true
    emit({ type: 'error', reason: 'byte cap reached' })
    for (const socket of sockets) socket.destroy()
  }

  function track(socket: net.Socket): void {
    sockets.add(socket)
    socket.on('error', () => socket.destroy())
    socket.setTimeout(limits.idleTimeoutMs, () => socket.destroy())
    socket.once('close', () => sockets.delete(socket))
  }

  /** Returns a refusal reason, or null when the request may proceed. */
  function admit(host: string): string | null {
    if (exhausted) return 'per-job byte cap reached'
    if (!isListedDependencyHost(host, allowHosts)) return 'host is not on the dependency allowlist'
    if (stats.connections >= limits.maxConnections) return 'per-job connection cap reached'
    if (concurrentConnections >= limits.maxConcurrentConnections) return 'per-job concurrent connection cap reached'
    return null
  }

  function refuse(socket: net.Socket, status: number, reason: string): void {
    if (!socket.destroyed) {
      socket.end(`HTTP/1.1 ${status} ${reason}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`)
    }
    socket.destroy()
  }

  function deny(socket: net.Socket, host: string, reason: string): void {
    stats.denied++
    emit({ type: 'deny', host, reason })
    refuse(socket, 403, 'Forbidden')
  }

  async function lookupPublicAddresses(host: string, deadline: number): Promise<ResolvedAddress[]> {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new Error('The upstream connection timed out.')
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('DNS resolution timed out.')), remaining)
    })
    try {
      const resolved = await Promise.race([dns.lookup(host, { all: true, verbatim: true }), timeout])
      if (resolved.length === 0) throw new Error('DNS returned no addresses.')
      // A name that mixes public and non-public answers must not be usable.
      if (resolved.some((entry) => isBlockedAddress(entry.address))) {
        throw new Error('The resolved address is not a public address.')
      }
      return resolved
    } finally {
      clearTimeout(timer)
    }
  }

  function connectAddress(address: string, port: number, deadline: number): Promise<net.Socket> {
    return new Promise<net.Socket>((resolve, reject) => {
      const remaining = Math.max(1, deadline - Date.now())
      const socket = net.connect({ host: address, port })
      const timer = setTimeout(() => {
        socket.destroy()
        reject(new Error('The upstream connection timed out.'))
      }, remaining)
      socket.once('connect', () => {
        clearTimeout(timer)
        socket.removeListener('error', onError)
        resolve(socket)
      })
      const onError = (err: Error): void => {
        clearTimeout(timer)
        reject(err)
      }
      socket.once('error', onError)
    })
  }

  async function openUpstream(host: string, port: number): Promise<net.Socket> {
    const deadline = Date.now() + limits.connectTimeoutMs
    const resolved = await lookupPublicAddresses(host, deadline)
    let lastError: Error | undefined
    for (const entry of resolved) {
      if (closed) throw new Error('The dependency proxy is closed.')
      try {
        return await connectAddress(entry.address, port, deadline)
      } catch (err) {
        lastError = err instanceof Error ? err : new Error('The upstream connection failed.')
      }
      if (Date.now() >= deadline) break
    }
    throw lastError ?? new Error('Could not connect to the resolved address.')
  }

  const server: Server = createServer()
  server.headersTimeout = 15_000
  server.requestTimeout = 30_000
  server.keepAliveTimeout = 5_000
  server.maxHeadersCount = 64

  server.on('connect', (req: IncomingMessage, clientSocket: net.Socket, head: Buffer) => {
    if (closed) {
      refuse(clientSocket, 503, 'Service Unavailable')
      return
    }
    track(clientSocket)
    const target = parseConnectAuthority(req.url)
    if (!target) {
      stats.denied++
      emit({ type: 'deny', reason: 'invalid CONNECT authority' })
      refuse(clientSocket, 400, 'Bad Request')
      return
    }
    const refusal = admit(target.host)
    if (refusal) {
      deny(clientSocket, target.host, refusal)
      return
    }
    stats.connections++
    concurrentConnections++
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      concurrentConnections--
    }
    void openUpstream(target.host, target.port).then((upstream) => {
      if (closed || clientSocket.destroyed) {
        upstream.destroy()
        release()
        return
      }
      track(upstream)
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0) upstream.write(head)
      // Raw byte pipe in both directions: TLS is never terminated or inspected.
      clientSocket.on('data', (chunk: Buffer) => charge(chunk.length))
      upstream.on('data', (chunk: Buffer) => charge(chunk.length))
      clientSocket.pipe(upstream)
      upstream.pipe(clientSocket)
      clientSocket.once('close', () => {
        upstream.destroy()
        release()
      })
      upstream.once('close', () => {
        clientSocket.destroy()
        release()
      })
      emit({ type: 'connect', host: target.host })
    }).catch(() => {
      // Deliberately generic: the underlying error may contain a resolved address.
      refuse(clientSocket, 502, 'Bad Gateway')
      release()
    })
  })

  const handlePlainRequest = (req: IncomingMessage, res: ServerResponse): void => {
    if (closed) {
      res.writeHead(503, { Connection: 'close' }).end()
      return
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      stats.denied++
      emit({ type: 'deny', reason: 'method is not GET or HEAD' })
      res.writeHead(405, { Allow: 'GET, HEAD', Connection: 'close' }).end()
      return
    }
    const url = isHttpUrlTarget(req.url)
    if (!url) {
      stats.denied++
      emit({ type: 'deny', reason: 'plain HTTP proxy requests require an absolute http:// URL' })
      res.writeHead(400, { Connection: 'close' }).end()
      return
    }
    if (url.username || url.password || (url.port !== '' && Number(url.port) !== PLAIN_HTTP_PORT)) {
      stats.denied++
      emit({ type: 'deny', reason: 'unsupported HTTP authority' })
      res.writeHead(403, { Connection: 'close' }).end()
      return
    }
    let host: string
    try {
      if (net.isIP(url.hostname) !== 0) throw new Error('IP literals are not allowed.')
      host = normalizeDependencyHost(url.hostname)
    } catch {
      stats.denied++
      emit({ type: 'deny', reason: 'invalid host' })
      res.writeHead(403, { Connection: 'close' }).end()
      return
    }
    const refusal = admit(host)
    if (refusal) {
      stats.denied++
      emit({ type: 'deny', host, reason: refusal })
      res.writeHead(403, { Connection: 'close' }).end()
      return
    }
    stats.connections++
    concurrentConnections++
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      concurrentConnections--
    }
    const deadline = Date.now() + limits.connectTimeoutMs
    void lookupPublicAddresses(host, deadline).then((resolved) => {
      if (closed || res.destroyed) {
        release()
        return
      }
      const headers: Record<string, string | string[]> = {}
      for (let index = 0; index < req.rawHeaders.length; index += 2) {
        const name = req.rawHeaders[index].toLowerCase()
        const value = req.rawHeaders[index + 1]
        if (HOP_BY_HOP.has(name) || name === 'host') continue
        const existing = headers[name]
        if (existing === undefined) headers[name] = value
        else if (Array.isArray(existing)) existing.push(value)
        else headers[name] = [existing, value]
      }
      headers.host = url.host
      headers.connection = 'close'
      const upstreamReq = httpRequest({
        host: resolved[0].address,
        port: PLAIN_HTTP_PORT,
        method: req.method,
        path: `${url.pathname}${url.search}`,
        headers,
        agent: false,
        timeout: limits.connectTimeoutMs,
      }, (upstreamRes) => {
        const responseHeaders: Record<string, string | string[]> = {}
        for (const [name, value] of Object.entries(upstreamRes.headers)) {
          if (value === undefined || HOP_BY_HOP.has(name.toLowerCase())) continue
          responseHeaders[name] = value
        }
        upstreamRes.on('data', (chunk: Buffer) => charge(chunk.length))
        res.writeHead(upstreamRes.statusCode ?? 502, responseHeaders)
        upstreamRes.pipe(res)
        upstreamRes.once('error', () => res.destroy())
        res.once('close', release)
      })
      upstreamReq.on('data', (chunk: Buffer) => charge(chunk.length))
      upstreamReq.on('timeout', () => upstreamReq.destroy(new Error('Upstream timeout.')))
      upstreamReq.once('error', () => {
        if (!res.headersSent && !res.destroyed) res.writeHead(502, { Connection: 'close' }).end()
        else res.destroy()
        release()
      })
      req.pipe(upstreamReq)
    }).catch(() => {
      stats.denied++
      emit({ type: 'deny', host, reason: 'upstream resolution or connection failed' })
      if (!res.headersSent && !res.destroyed) res.writeHead(502, { Connection: 'close' }).end()
      else res.destroy()
      release()
    })
  }

  server.on('request', handlePlainRequest)
  server.on('upgrade', (_req, socket) => {
    socket.destroy()
  })

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => {
      server.off('listening', onListening)
      const code = (err as NodeJS.ErrnoException).code
      reject(new Error(`The dependency proxy could not start${code ? ` (${code})` : ''}.`))
    }
    const onListening = (): void => {
      server.off('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen({ path: socketPath, exclusive: true })
  }).catch(async (err: Error) => {
    if (server.listening) server.close()
    await fs.unlink(socketPath).catch(() => {})
    throw err
  })

  try {
    await fs.chmod(socketPath, 0o600)
    const stat = await fs.lstat(socketPath)
    if (!stat.isSocket() || !isPrivateStat(stat)) {
      throw new Error('The dependency proxy socket is not private.')
    }
  } catch (err) {
    if (server.listening) server.close()
    await fs.unlink(socketPath).catch(() => {})
    const code = (err as NodeJS.ErrnoException).code
    throw new Error(`The dependency proxy socket could not be secured${code ? ` (${code})` : ''}.`)
  }

  return {
    socketPath,
    stats: () => ({ ...stats }),
    close: () => {
      closePromise ??= (async () => {
        closed = true
        for (const socket of sockets) socket.destroy()
        sockets.clear()
        await new Promise<void>((resolve) => {
          server.close(() => resolve())
        })
        await fs.unlink(socketPath).catch(() => {})
        emit({ type: 'close' })
      })()
      return closePromise
    },
  }
}
