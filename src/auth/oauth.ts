/**
 * OAuth 2.1 + PKCE (S256) + Dynamic Client Registration (RFC 7591) + Discovery
 * aligned with Google Connected Apps Platform OAuth 2.1 Implementation Guide:
 * - `/.well-known/oauth-authorization-server`
 * - `/.well-known/oauth-protected-resource`
 * - `/oauth/register` (DCR)
 * - `/oauth/authorize` (GET consent form + POST owner approval)
 * - `/oauth/token` (`authorization_code` + `refresh_token` with Persistent Linking: no rotation)
 * - `/oauth/revoke`
 */

import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import type { ServerConfig } from '../config.js'
import { atomicWriteText, withFileMutationQueue } from '../runtime/pareto-edit.js'

interface RegisteredClient {
  clientId: string
  clientSecret?: string
  clientName: string
  redirectUris: string[]
  createdAt: number
}

interface AuthCodeRecord {
  code: string
  clientId: string
  redirectUri: string
  codeChallenge: string
  scope: string
  expiresAt: number
}

interface TokenRecord {
  accessToken: string
  refreshToken: string
  clientId: string
  scope: string
  accessExpiresAt: number
  refreshExpiresAt: number
}

interface OAuthState {
  clients: Record<string, RegisteredClient>
  codes: Record<string, AuthCodeRecord>
  tokens: Record<string, TokenRecord> // keyed by accessToken
  refreshIndex: Record<string, string> // refreshToken -> accessToken
}

const ALLOWED_REDIRECT_PREFIXES = [
  'https://oauth-redirect.googleusercontent.com/r/',
  'https://oauth-redirect-sandbox.googleusercontent.com/r/',
  'https://oauth-redirect-test.googleusercontent.com/r/',
  'https://oauth-redirect.googleusercontent.com/a/',
  'https://oauth-redirect-sandbox.googleusercontent.com/a/',
  'https://oauth-redirect-test.googleusercontent.com/a/',
  'http://127.0.0.1:',
  'http://localhost:',
]

function isAllowedRedirectUri(uri: string): boolean {
  return ALLOWED_REDIRECT_PREFIXES.some((prefix) => uri.startsWith(prefix))
}

function sha256Base64Url(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('base64url')
}

function timingSafeStrEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  if (ba.length !== bb.length) return false
  return crypto.timingSafeEqual(ba, bb)
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

async function readBody(req: IncomingMessage, maxBytes = 64 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (c: Buffer) => {
      total += c.length
      if (total > maxBytes) {
        reject(new Error('Request body too large'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function sendJson(res: ServerResponse, status: number, payload: unknown, extraHeaders: Record<string, string> = {}): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  })
  res.end(body)
}

export class OAuthService {
  private readonly stateFile: string

  constructor(private readonly config: ServerConfig) {
    this.stateFile = path.join(config.dataDir, 'state', 'oauth.json')
  }

  private async readState(): Promise<OAuthState> {
    try {
      const raw = await fs.readFile(this.stateFile, 'utf8')
      const parsed = JSON.parse(raw) as Partial<OAuthState>
      return {
        clients: parsed.clients ?? {},
        codes: parsed.codes ?? {},
        tokens: parsed.tokens ?? {},
        refreshIndex: parsed.refreshIndex ?? {},
      }
    } catch {
      return { clients: {}, codes: {}, tokens: {}, refreshIndex: {} }
    }
  }

  private async mutateState<T>(fn: (state: OAuthState) => T | Promise<T>): Promise<T> {
    return withFileMutationQueue(this.stateFile, async () => {
      const state = await this.readState()
      const res = await fn(state)
      await atomicWriteText(this.stateFile, JSON.stringify(state, null, 2) + '\n')
      return res
    })
  }

  async verifyBearerHeader(authHeader: string | undefined): Promise<boolean> {
    if (this.config.authMode === 'none') return true
    if (!authHeader || !authHeader.startsWith('Bearer ')) return false
    const token = authHeader.slice('Bearer '.length).trim()
    if (!token) return false

    if (this.config.authMode === 'bearer') {
      return Boolean(this.config.bearerToken) && timingSafeStrEqual(token, this.config.bearerToken)
    }

    // oauth21 mode
    const state = await this.readState()
    const rec = state.tokens[token]
    if (!rec) return false
    return Date.now() < rec.accessExpiresAt
  }

  getUnauthorizedHeader(): string {
    return `Bearer resource_metadata="${this.config.publicBaseUrl}/.well-known/oauth-protected-resource"`
  }

  async handleRequest(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const base = this.config.publicBaseUrl

    if (req.method === 'GET' && url.pathname === '/.well-known/oauth-protected-resource') {
      sendJson(res, 200, {
        resource: `${base}/mcp`,
        authorization_servers: [base],
        bearer_methods_supported: ['header'],
        scopes_supported: ['mcp:read', 'mcp:write'],
      })
      return true
    }

    if (
      req.method === 'GET' &&
      (url.pathname === '/.well-known/oauth-authorization-server' ||
        url.pathname === '/.well-known/openid-configuration')
    ) {
      sendJson(res, 200, {
        issuer: base,
        authorization_endpoint: `${base}/oauth/authorize`,
        token_endpoint: `${base}/oauth/token`,
        registration_endpoint: `${base}/oauth/register`,
        revocation_endpoint: `${base}/oauth/revoke`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
        scopes_supported: ['mcp:read', 'mcp:write'],
      })
      return true
    }

    if (req.method === 'POST' && url.pathname === '/oauth/register') {
      const raw = await readBody(req)
      let payload: Record<string, unknown>
      try {
        payload = JSON.parse(raw || '{}')
      } catch {
        sendJson(res, 400, { error: 'invalid_client_metadata' })
        return true
      }
      const redirectUris = Array.isArray(payload.redirect_uris)
        ? payload.redirect_uris.filter((u): u is string => typeof u === 'string')
        : []
      if (redirectUris.length === 0 || !redirectUris.every(isAllowedRedirectUri)) {
        sendJson(res, 400, {
          error: 'invalid_redirect_uri',
          error_description: 'redirect_uris must match Google OAuth redirect allowlist or localhost.',
        })
        return true
      }

      const clientId = `rcm_${crypto.randomBytes(12).toString('hex')}`
      const clientSecret = crypto.randomBytes(24).toString('base64url')
      const clientName = typeof payload.client_name === 'string' ? payload.client_name : 'MCP Client'

      await this.mutateState((s) => {
        s.clients[clientId] = {
          clientId,
          clientSecret,
          clientName,
          redirectUris,
          createdAt: Date.now(),
        }
      })

      sendJson(res, 201, {
        client_id: clientId,
        client_secret: clientSecret,
        client_name: clientName,
        redirect_uris: redirectUris,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'client_secret_post',
      })
      return true
    }

    if (req.method === 'GET' && url.pathname === '/oauth/authorize') {
      const clientId = url.searchParams.get('client_id') ?? ''
      const redirectUri = url.searchParams.get('redirect_uri') ?? ''
      const responseType = url.searchParams.get('response_type') ?? ''
      const stateParam = url.searchParams.get('state') ?? ''
      const codeChallenge = url.searchParams.get('code_challenge') ?? ''
      const codeChallengeMethod = url.searchParams.get('code_challenge_method') ?? ''
      const scope = url.searchParams.get('scope') ?? 'mcp:read mcp:write'

      const state = await this.readState()
      const client = state.clients[clientId]
      if (!client || !client.redirectUris.includes(redirectUri)) {
        sendJson(res, 400, { error: 'invalid_client', error_description: 'Unknown client_id or redirect_uri.' })
        return true
      }
      if (responseType !== 'code' || !codeChallenge || codeChallengeMethod !== 'S256') {
        sendJson(res, 400, {
          error: 'invalid_request',
          error_description: 'OAuth 2.1 requires response_type=code and PKCE S256.',
        })
        return true
      }

      const html = `<!doctype html>
<html><head><meta charset="utf-8"><title>Authorize Remote Coding MCP</title></head>
<body style="font-family:system-ui,sans-serif;max-width:440px;margin:48px auto;padding:16px">
  <h2>Authorize ${escapeHtml(client.clientName)}</h2>
  <p>Requested scopes: <code>${escapeHtml(scope)}</code></p>
  <form method="POST" action="/oauth/authorize">
    <input type="hidden" name="client_id" value="${escapeHtml(clientId)}"/>
    <input type="hidden" name="redirect_uri" value="${escapeHtml(redirectUri)}"/>
    <input type="hidden" name="state" value="${escapeHtml(stateParam)}"/>
    <input type="hidden" name="code_challenge" value="${escapeHtml(codeChallenge)}"/>
    <input type="hidden" name="scope" value="${escapeHtml(scope)}"/>
    <label>Owner Password:<br/><input type="password" name="password" required style="width:100%;padding:8px;margin:8px 0"/></label>
    <button type="submit" style="padding:10px 18px;cursor:pointer">Approve Access</button>
  </form>
</body></html>`
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(html)
      return true
    }

    if (req.method === 'POST' && url.pathname === '/oauth/authorize') {
      const form = new URLSearchParams(await readBody(req))
      const clientId = form.get('client_id') ?? ''
      const redirectUri = form.get('redirect_uri') ?? ''
      const stateParam = form.get('state') ?? ''
      const codeChallenge = form.get('code_challenge') ?? ''
      const scope = form.get('scope') ?? 'mcp:read mcp:write'
      const password = form.get('password') ?? ''

      if (!this.config.oauthAdminPassword || !timingSafeStrEqual(password, this.config.oauthAdminPassword)) {
        sendJson(res, 403, { error: 'access_denied', error_description: 'Invalid owner password.' })
        return true
      }

      const code = crypto.randomBytes(24).toString('base64url')
      const ok = await this.mutateState((s) => {
        const client = s.clients[clientId]
        if (!client || !client.redirectUris.includes(redirectUri)) return false
        s.codes[code] = {
          code,
          clientId,
          redirectUri,
          codeChallenge,
          scope,
          expiresAt: Date.now() + 5 * 60 * 1000,
        }
        return true
      })

      if (!ok) {
        sendJson(res, 400, { error: 'invalid_client' })
        return true
      }

      const target = new URL(redirectUri)
      target.searchParams.set('code', code)
      if (stateParam) target.searchParams.set('state', stateParam)
      res.writeHead(302, { Location: target.toString(), 'Cache-Control': 'no-store' })
      res.end()
      return true
    }

    if (req.method === 'POST' && url.pathname === '/oauth/token') {
      const raw = await readBody(req)
      const ct = req.headers['content-type'] ?? ''
      const params = ct.includes('application/json')
        ? new URLSearchParams(
            Object.entries(JSON.parse(raw || '{}') as Record<string, string>),
          )
        : new URLSearchParams(raw)

      const grantType = params.get('grant_type') ?? ''

      if (grantType === 'authorization_code') {
        const code = params.get('code') ?? ''
        const redirectUri = params.get('redirect_uri') ?? ''
        const clientId = params.get('client_id') ?? ''
        const codeVerifier = params.get('code_verifier') ?? ''

        const issued = await this.mutateState((s) => {
          const rec = s.codes[code]
          if (!rec) return { error: 'invalid_grant' as const }
          delete s.codes[code]
          if (Date.now() > rec.expiresAt) return { error: 'invalid_grant' as const }
          if (rec.clientId !== clientId || rec.redirectUri !== redirectUri) {
            return { error: 'invalid_grant' as const }
          }
          if (!codeVerifier || sha256Base64Url(codeVerifier) !== rec.codeChallenge) {
            return { error: 'invalid_grant' as const }
          }

          const accessToken = crypto.randomBytes(32).toString('base64url')
          const refreshToken = crypto.randomBytes(32).toString('base64url')
          const now = Date.now()
          s.tokens[accessToken] = {
            accessToken,
            refreshToken,
            clientId: rec.clientId,
            scope: rec.scope,
            accessExpiresAt: now + this.config.oauthAccessTtlSec * 1000,
            refreshExpiresAt: now + this.config.oauthRefreshTtlSec * 1000,
          }
          s.refreshIndex[refreshToken] = accessToken
          return {
            access_token: accessToken,
            token_type: 'Bearer',
            expires_in: this.config.oauthAccessTtlSec,
            refresh_token: refreshToken,
            scope: rec.scope,
          }
        })

        if ('error' in issued) {
          sendJson(res, 400, issued)
        } else {
          sendJson(res, 200, issued)
        }
        return true
      }

      if (grantType === 'refresh_token') {
        const refreshToken = params.get('refresh_token') ?? ''
        const refreshed = await this.mutateState((s) => {
          const oldAccess = s.refreshIndex[refreshToken]
          const oldRec = oldAccess ? s.tokens[oldAccess] : undefined
          if (!oldRec || Date.now() > oldRec.refreshExpiresAt) {
            return { error: 'invalid_grant' as const }
          }
          delete s.tokens[oldRec.accessToken]
          const newAccess = crypto.randomBytes(32).toString('base64url')
          const now = Date.now()
          // Google Persistent Linking: return the exact same refresh_token and extend its expiry.
          s.tokens[newAccess] = {
            accessToken: newAccess,
            refreshToken,
            clientId: oldRec.clientId,
            scope: oldRec.scope,
            accessExpiresAt: now + this.config.oauthAccessTtlSec * 1000,
            refreshExpiresAt: now + this.config.oauthRefreshTtlSec * 1000,
          }
          s.refreshIndex[refreshToken] = newAccess
          return {
            access_token: newAccess,
            token_type: 'Bearer',
            expires_in: this.config.oauthAccessTtlSec,
            refresh_token: refreshToken,
            scope: oldRec.scope,
          }
        })

        if ('error' in refreshed) {
          sendJson(res, 400, refreshed)
        } else {
          sendJson(res, 200, refreshed)
        }
        return true
      }

      sendJson(res, 400, { error: 'unsupported_grant_type' })
      return true
    }

    if (req.method === 'POST' && url.pathname === '/oauth/revoke') {
      const params = new URLSearchParams(await readBody(req))
      const token = params.get('token') ?? ''
      if (token) {
        await this.mutateState((s) => {
          if (s.tokens[token]) {
            const rt = s.tokens[token].refreshToken
            delete s.tokens[token]
            delete s.refreshIndex[rt]
          } else if (s.refreshIndex[token]) {
            const at = s.refreshIndex[token]
            delete s.tokens[at]
            delete s.refreshIndex[token]
          }
        })
      }
      res.writeHead(200, { 'Cache-Control': 'no-store' })
      res.end()
      return true
    }

    return false
  }
}
