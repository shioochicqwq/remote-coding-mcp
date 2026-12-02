import { spawn } from 'node:child_process'
import http, { type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'

export function findQuickOrigin(text: string): string | null {
  // Only accept the provider-owned, single-label HTTPS hostname printed by cloudflared.
  const host = /(?:^|[\s|])https:\/\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com)(?=$|[\s|])/i.exec(text)?.[1]
  return host ? `https://${host.toLowerCase()}` : null
}

export function tunnelEnvironment(home: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = { HOME: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, XDG_CACHE_HOME: home }
  for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'PREFIX', 'SSL_CERT_FILE', 'SSL_CERT_DIR']) {
    if (env[key]) clean[key] = env[key]
  }
  return clean
}

export interface QuickTunnel {
  origin: Promise<string>
  exited: Promise<{ code: number | null; signal: string | null }>
  close(): Promise<void>
}

/** No shell or inherited account credentials; use a private home for cloudflared. */
export function startQuickTunnel(binary: string, port: number, home: string, signal: AbortSignal, timeoutMs = 35_000): QuickTunnel {
  const child = spawn(binary, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`], {
    cwd: home, env: tunnelEnvironment(home), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  })
  let finishExit: (value: { code: number | null; signal: string | null }) => void
  const exited = new Promise<{ code: number | null; signal: string | null }>(resolve => { finishExit = resolve })
  let stopped = false
  child.once('close', (code, sig) => { stopped = true; finishExit({ code, signal: sig }) })
  // Keep an error listener throughout the process lifetime.
  child.on('error', () => {})
  let closePromise: Promise<void> | undefined
  const close = () => closePromise ??= (async () => {
    if (stopped) return
    child.kill('SIGTERM')
    const kill = setTimeout(() => { if (!stopped) child.kill('SIGKILL') }, 2_000)
    try { await exited } finally { clearTimeout(kill) }
  })()
  const origin = new Promise<string>((resolve, reject) => {
    let done = false
    const finish = (error: Error | null, url?: string) => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      if (error) { reject(error); void close() } else resolve(url!)
    }
    const abort = () => finish(new Error('Quick tunnel cancelled.'))
    const timer = setTimeout(() => finish(new Error('Cloudflare did not allocate a Quick Tunnel hostname; check outbound network and cloudflared.')), timeoutMs)
    // Wait for a complete delimiter, so a split line cannot make an attacker-controlled suffix look valid.
    const consumer = () => {
      let buffer = ''
      return (data: Buffer) => {
        if (done) return
        buffer = (buffer + data.toString('utf8')).slice(-16_384)
        const newline = buffer.lastIndexOf('\n')
        if (newline < 0) return
        const url = findQuickOrigin(buffer.slice(0, newline + 1))
        buffer = buffer.slice(newline + 1)
        if (url) finish(null, url)
      }
    }
    child.stdout?.on('data', consumer())
    child.stderr?.on('data', consumer())
    child.once('error', () => finish(new Error('Could not start cloudflared. Check the installed executable.')))
    void exited.then(() => finish(new Error('cloudflared exited before allocating a Quick Tunnel hostname.')))
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
  })
  return { origin, exited, close }
}

// The tunnel never points at a guessed free port. A dedicated loopback gate stays
// closed until the actual OAuth server is bound, and never forwards admin/internal routes.
const PUBLIC_PATH = /^(?:\/healthz|\/mcp(?:\/v1)?(?:\/(?:native|pi|dsh|codex))?|\/\.well-known\/oauth-(?:protected-resource(?:\/mcp(?:\/v1)?)?|authorization-server)|\/oauth\/(?:authorize|token|revoke))$/
export function isQuickPublicPath(raw: string): boolean {
  return PUBLIC_PATH.test(raw.split('?')[0] ?? '')
}

function forwardingHeaders(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const copy = { ...headers }
  const named = String(headers.connection ?? '').split(',').map(v => v.trim().toLowerCase())
  for (const key of [...named, 'connection', 'proxy-connection', 'keep-alive', 'upgrade', 'te', 'trailer', 'transfer-encoding', 'proxy-authorization', 'proxy-authenticate']) delete copy[key]
  return copy
}

export async function startQuickGate() {
  let target: number | null = null
  const gate = http.createServer((req, res) => {
    if (!req.url || !isQuickPublicPath(req.url)) return res.writeHead(404).end()
    if (target === null) return res.writeHead(503, { 'Cache-Control': 'no-store', Connection: 'close' }).end()
    const headers = forwardingHeaders(req.headers)
    // Trust only Cloudflare's client-IP header, never arbitrary X-Real-IP values.
    delete headers['x-real-ip']
    headers['x-forwarded-for'] = '127.0.0.1'
    const upstream = http.request({ hostname: '127.0.0.1', port: target, method: req.method, path: req.url, headers }, reply => {
      res.writeHead(reply.statusCode ?? 502, forwardingHeaders(reply.headers))
      reply.pipe(res)
      reply.on('error', () => res.destroy())
    })
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502).end()
      else res.destroy()
    })
    req.on('aborted', () => upstream.destroy())
    res.on('close', () => upstream.destroy())
    req.pipe(upstream)
  })
  gate.headersTimeout = 10_000
  gate.maxConnections = 64
  await new Promise<void>((resolve, reject) => {
    gate.once('error', reject)
    gate.listen(0, '127.0.0.1', resolve)
  })
  const port = (gate.address() as AddressInfo).port
  return {
    port,
    setTarget(value: number | null) { target = value },
    async close() {
      target = null
      const done = new Promise<void>(resolve => gate.close(() => resolve()))
      gate.closeAllConnections()
      await done
    },
  }
}
