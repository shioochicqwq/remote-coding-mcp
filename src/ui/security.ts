import crypto from 'node:crypto'
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http'

export const BOOTSTRAP_TOKEN_BYTES = 32
export const SESSION_HEADER_NAME = 'x-rcm-session'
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
  return Object.keys(headers).find(name => name.startsWith('x-forwarded-') ||
    ['x-forwarded', 'forwarded', 'cf-connecting-ip', 'x-real-ip'].includes(name)) ?? null
}

export function isAllowedHost(hostHeader: string | undefined, boundPort: number): boolean {
  if (!hostHeader || typeof hostHeader !== 'string') return false
  const normalized = hostHeader.trim().toLowerCase()
  return normalized === `127.0.0.1:${boundPort}`
}

export function isAllowedOrigin(originHeader: string | undefined, boundPort: number): boolean {
  if (!originHeader || typeof originHeader !== 'string') return false
  const normalized = originHeader.trim().toLowerCase()
  return normalized === `http://127.0.0.1:${boundPort}`
}

function timingSafeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return crypto.timingSafeEqual(bufA, bufB)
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
  bootstrapTtlMs?: number
  bootstrapToken?: string
}

export class UiSecurityManager {
  private readonly bootstrapToken: string
  private bootstrapConsumed = false
  private readonly bootstrapExpiresAt: number
  private readonly sessionTtlMs: number
  private session: UiSession | null = null

  constructor(options: UiSecurityOptions = {}) {
    this.bootstrapToken = options.bootstrapToken ?? crypto.randomBytes(BOOTSTRAP_TOKEN_BYTES).toString('base64url')
    this.bootstrapExpiresAt = Date.now() + (options.bootstrapTtlMs ?? 5 * 60 * 1000)
    this.sessionTtlMs = options.sessionTtlMs ?? 60 * 60 * 1000
  }

  getBootstrapToken(): string {
    return this.bootstrapToken
  }

  exchangeBootstrapToken(candidate: string): UiSession | null {
    const now = Date.now()
    if (this.bootstrapConsumed || now >= this.bootstrapExpiresAt || !candidate || !timingSafeEqualString(candidate.trim(), this.bootstrapToken)) return null
    this.bootstrapConsumed = true
    this.session = {
      sessionId: crypto.randomBytes(32).toString('base64url'),
      csrfToken: crypto.randomBytes(32).toString('base64url'),
      createdAt: now,
      expiresAt: now + this.sessionTtlMs,
    }
    return this.session
  }

  authenticateRequest(req: IncomingMessage): UiSession | null {
    const id = req.headers[SESSION_HEADER_NAME]
    const session = this.session
    if (!session || typeof id !== 'string' || !timingSafeEqualString(id, session.sessionId)) return null
    if (Date.now() >= session.expiresAt) {
      this.session = null
      return null
    }
    return session
  }

  verifyCsrf(req: IncomingMessage, session: UiSession): boolean {
    const header = req.headers[CSRF_HEADER_NAME]
    if (typeof header !== 'string' || !header) return false
    return timingSafeEqualString(header, session.csrfToken)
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
