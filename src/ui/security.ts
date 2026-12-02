import crypto from 'node:crypto'
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http'

export const BOOTSTRAP_TOKEN_BYTES = 32
export const SESSION_COOKIE_NAME = 'rcm_ui_session'
export const CSRF_HEADER_NAME = 'x-rcm-csrf'

export const UI_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ')

const PROXY_HEADER_NAMES = [
  'x-forwarded-for',
  'forwarded',
  'cf-connecting-ip',
  'x-real-ip',
  'x-forwarded-host',
  'x-forwarded-proto',
] as const

const LOOPBACK_PEERS = new Set(['127.0.0.1', '::ffff:127.0.0.1', '::1'])

export function securityHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    'Cache-Control': 'no-store',
    Pragma: 'no-cache',
    'Content-Security-Policy': UI_CSP,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    ...extra,
  }
}

export function isLoopbackRemoteAddress(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) return false
  return LOOPBACK_PEERS.has(remoteAddress)
}

export function findProxyHeader(headers: IncomingHttpHeaders): string | null {
  for (const name of PROXY_HEADER_NAMES) {
    const value = headers[name]
    if (value !== undefined && value !== '') return name
  }
  return null
}

export function isAllowedHost(hostHeader: string | undefined, boundPort: number): boolean {
  if (!hostHeader || typeof hostHeader !== 'string') return false
  const normalized = hostHeader.trim().toLowerCase()
  return normalized === `127.0.0.1:${boundPort}` || normalized === `localhost:${boundPort}`
}

export function isAllowedOrigin(originHeader: string | undefined, boundPort: number): boolean {
  if (!originHeader || typeof originHeader !== 'string') return false
  const normalized = originHeader.trim().toLowerCase()
  return normalized === `http://127.0.0.1:${boundPort}` || normalized === `http://localhost:${boundPort}`
}

function timingSafeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return crypto.timingSafeEqual(bufA, bufB)
}

export function parseCookieHeader(cookieHeader: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = Object.create(null) as Record<string, string>
  if (!cookieHeader) return cookies
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const key = part.slice(0, idx).trim()
    const value = part.slice(idx + 1).trim()
    if (key) cookies[key] = value
  }
  return cookies
}

export interface UiSession {
  sessionId: string
  csrfToken: string
  createdAt: number
  expiresAt: number
}

export interface SecurityCheckResult {
  ok: boolean
  status: number
  error?: string
}

export function checkRequestBoundary(
  req: IncomingMessage,
  boundPort: number,
  options: { requireOrigin: boolean },
): SecurityCheckResult {
  if (!isLoopbackRemoteAddress(req.socket.remoteAddress)) {
    return { ok: false, status: 403, error: 'Non-loopback peer rejected.' }
  }
  const proxyHeader = findProxyHeader(req.headers)
  if (proxyHeader) {
    return { ok: false, status: 403, error: `Proxy header "${proxyHeader}" is not allowed on the local UI controller.` }
  }
  const host = typeof req.headers.host === 'string' ? req.headers.host : undefined
  if (!isAllowedHost(host, boundPort)) {
    return { ok: false, status: 403, error: 'Unexpected Host header rejected.' }
  }
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined
  if (origin !== undefined) {
    if (!isAllowedOrigin(origin, boundPort)) {
      return { ok: false, status: 403, error: 'Cross-origin request rejected.' }
    }
  } else if (options.requireOrigin) {
    return { ok: false, status: 403, error: 'Origin header is required for mutating requests.' }
  }
  const fetchSite = typeof req.headers['sec-fetch-site'] === 'string' ? req.headers['sec-fetch-site'].toLowerCase() : undefined
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return { ok: false, status: 403, error: 'Cross-site request rejected.' }
  }
  if (req.url) {
    const queryIdx = req.url.indexOf('?')
    if (queryIdx >= 0) {
      const params = new URLSearchParams(req.url.slice(queryIdx + 1))
      if (params.has('token') || params.has('bootstrap') || params.has('csrf')) {
        return { ok: false, status: 400, error: 'Authentication tokens must never be passed in query strings.' }
      }
    }
  }
  return { ok: true, status: 200 }
}

export interface UiSecurityOptions {
  sessionTtlMs?: number
  maxSessions?: number
  bootstrapToken?: string
}

export class UiSecurityManager {
  private readonly bootstrapToken: string
  private bootstrapConsumed = false
  private readonly sessionTtlMs: number
  private readonly maxSessions: number
  private readonly sessions = new Map<string, UiSession>()

  constructor(options: UiSecurityOptions = {}) {
    this.bootstrapToken = options.bootstrapToken ?? crypto.randomBytes(BOOTSTRAP_TOKEN_BYTES).toString('base64url')
    this.sessionTtlMs = options.sessionTtlMs ?? 60 * 60 * 1000
    this.maxSessions = options.maxSessions ?? 16
  }

  /** Expose the bootstrap token strictly for initial CLI handoff (never log or return in API responses). */
  getBootstrapToken(): string {
    return this.bootstrapToken
  }

  isBootstrapConsumed(): boolean {
    return this.bootstrapConsumed
  }

  exchangeBootstrapToken(candidate: string): {
    session: UiSession
    cookieHeader: string
  } | null {
    if (this.bootstrapConsumed) return null
    if (!candidate || typeof candidate !== 'string') return null
    if (!timingSafeEqualString(candidate.trim(), this.bootstrapToken)) return null

    this.bootstrapConsumed = true
    const now = Date.now()
    this.evictExpired(now)
    if (this.sessions.size >= this.maxSessions) {
      const oldest = this.sessions.keys().next().value
      if (oldest !== undefined) this.sessions.delete(oldest)
    }

    const sessionId = crypto.randomBytes(32).toString('base64url')
    const csrfToken = crypto.randomBytes(32).toString('base64url')
    const expiresAt = now + this.sessionTtlMs
    const session: UiSession = { sessionId, csrfToken, createdAt: now, expiresAt }
    this.sessions.set(sessionId, session)

    const maxAgeSec = Math.max(1, Math.floor(this.sessionTtlMs / 1000))
    // Local loopback HTTP (http://127.0.0.1:<port>): HttpOnly + SameSite=Strict without Secure
    // so local browsers store the cookie reliably on loopback HTTP.
    const cookieHeader = `${SESSION_COOKIE_NAME}=${sessionId}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}`
    return { session, cookieHeader }
  }

  authenticateRequest(req: IncomingMessage): UiSession | null {
    const cookies = parseCookieHeader(req.headers.cookie)
    const sessionId = cookies[SESSION_COOKIE_NAME]
    if (!sessionId) return null
    const session = this.sessions.get(sessionId)
    if (!session) return null
    if (Date.now() >= session.expiresAt) {
      this.sessions.delete(sessionId)
      return null
    }
    return session
  }

  verifyCsrf(req: IncomingMessage, session: UiSession): boolean {
    const header = req.headers[CSRF_HEADER_NAME]
    if (typeof header !== 'string' || !header) return false
    return timingSafeEqualString(header, session.csrfToken)
  }

  private evictExpired(now: number): void {
    for (const [id, session] of this.sessions) {
      if (now >= session.expiresAt) this.sessions.delete(id)
    }
  }
}

const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bgh[pousr]_[A-Za-z0-9_]{16,}\b/g, '[redacted-github-token]'],
  [/\bgithub_pat_[A-Za-z0-9_]{16,}\b/g, '[redacted-github-token]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi, 'Bearer [redacted]'],
  [/("(?:client_secret|clientSecret|clientSecretHash|access_token|refresh_token|password|token|secret)"\s*:\s*)"[^"]*"/gi, '$1"[redacted]"'],
  [/(\b(?:GITHUB_TOKEN|CLIENT_SECRET|OAUTH_SECRET|OWNER_PASSWORD|API_KEY|ACCESS_TOKEN|REFRESH_TOKEN)\s*=\s*)[^\s,;]+/gi, '$1[redacted]'],
  [/\/[^\s"'`]*\/(?:client-secrets\/[^\s"'`]+|github-token|isolated-owner-password)/g, '[redacted-credential-path]'],
]

export function redactSensitiveText(input: string): string {
  let out = input
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement)
  }
  return out
}
