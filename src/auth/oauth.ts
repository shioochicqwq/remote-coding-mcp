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
import { withFileMutationQueue } from '../runtime/pareto-edit.js'
import { CLIENT_ID, intersectClientScope, listManualClients, type ManualClient } from './client-registry.js'

type RegisteredClient = ManualClient

interface AuthCodeRecord {
  clientId: string
  credentialGeneration?: string
  redirectUri: string
  codeChallenge: string
  scope: string
  expiresAt: number
}

interface TokenRecord {
  refreshHash: string
  clientId: string
  credentialGeneration?: string
  scope: string
  accessExpiresAt: number
  refreshExpiresAt: number
}

interface OAuthState {
  clients: Record<string, RegisteredClient>
  codes: Record<string, AuthCodeRecord> // keyed by SHA-256(code)
  tokens: Record<string, TokenRecord> // keyed by SHA-256(access token)
  refreshIndex: Record<string, string> // SHA-256(refresh token) -> SHA-256(access token)
}

export interface McpAuthorization {
  canWrite: boolean
  principal?: string
}

const GOOGLE_PRODUCTION_CALLBACK = 'oauth-redirect.googleusercontent.com'
const GOOGLE_TEST_CALLBACKS = new Set([
  'oauth-redirect-sandbox.googleusercontent.com',
  'oauth-redirect-test.googleusercontent.com',
])
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])
const S256_CHALLENGE = /^[A-Za-z0-9_-]{43}$/
const PKCE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/
const TOKEN_HASH = S256_CHALLENGE
const CLIENT_LIMIT = 128
const CODE_LIMIT = 256
const GRANT_LIMIT = 256
const ENROLLMENT_TTL_MS = 30 * 60 * 1000
const CONSENT_TTL_MS = 5 * 60 * 1000
const CONSENT_LIMIT = 128
const MAX_STATE_BYTES = 4 * 1024 * 1024
const REGISTRATION_CONTENT_TYPE = 'application/json'
const FORM_CONTENT_TYPE = 'application/x-www-form-urlencoded'
const DEFAULT_SCOPE = 'mcp:read mcp:write'

function parseRedirectUri(uri: string): URL | null {
  if (uri.length > 2048 || /[\u0000-\u0020\u007f\\#]/.test(uri)) return null
  // Check the raw authority as well as the parsed URL; URL normalizes empty userinfo and some malformed spellings.
  const rawHost = /^https?:\/\/(\[[a-fA-F0-9:]+\]|[A-Za-z0-9.-]+)(?::[0-9]+)?(?=[/?]|$)/.exec(uri)?.[1]
  if (!rawHost) return null
  try {
    const url = new URL(uri)
    if (url.hostname !== rawHost.toLowerCase() || url.username || url.password) return null
    return url
  } catch {
    return null
  }
}

function isAllowedRedirectUri(uri: string, allowDevelopment: boolean): boolean {
  const target = parseRedirectUri(uri)
  if (!target) return false
  if (target.origin === 'https://gemini.google.com' && target.pathname === '/oauth-redirect' && !target.search) return true
  if (target.protocol === 'https:' && !target.port && /^\/(?:r|a)\/.+/.test(target.pathname)) {
    if (target.hostname === GOOGLE_PRODUCTION_CALLBACK) return true
    if (allowDevelopment && GOOGLE_TEST_CALLBACKS.has(target.hostname)) return true
  }
  return allowDevelopment && target.protocol === 'http:' && Boolean(target.port) && LOOPBACK_HOSTS.has(target.hostname)
}

function oauthScope(raw: string): string | null {
  const scopes = new Set(raw.split(' '))
  if (scopes.size === 0 || [...scopes].some((scope) => scope !== 'mcp:read' && scope !== 'mcp:write')) return null
  return [...scopes].join(' ')
}

function nullMap<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>
}

function ownRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid OAuth object')
  return Object.assign(nullMap(), value)
}

function emptyState(): OAuthState {
  return { clients: nullMap(), codes: nullMap(), tokens: nullMap(), refreshIndex: nullMap() }
}

function pruneState(state: OAuthState, now: number, expireClients: boolean): boolean {
  let changed = false
  const activeClients = new Set<string>()
  for (const [key, rec] of Object.entries(state.tokens)) {
    if (rec.refreshExpiresAt <= now || !state.clients[rec.clientId]) {
      delete state.tokens[key]
      delete state.refreshIndex[rec.refreshHash]
      changed = true
    } else {
      activeClients.add(rec.clientId)
    }
  }
  for (const [key, rec] of Object.entries(state.codes)) {
    if (rec.expiresAt <= now || !state.clients[rec.clientId]) {
      delete state.codes[key]
      changed = true
    } else {
      activeClients.add(rec.clientId)
    }
  }
  for (const [key, client] of Object.entries(state.clients)) {
    if (expireClients && !activeClients.has(key) && now - client.createdAt >= ENROLLMENT_TTL_MS) {
      delete state.clients[key]
      changed = true
    }
  }
  return changed
}

function sha256Base64Url(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('base64url')
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function deserializeState(raw: string, manualClients?: ManualClient[]): OAuthState {
  const parsed = ownRecord(JSON.parse(raw))
  const state = emptyState()
  for (const client of manualClients ?? []) state.clients[client.clientId] = client
  for (const [key, value] of manualClients ? [] : Object.entries(ownRecord(parsed.clients ?? {}))) {
    if (!CLIENT_ID.test(key)) continue
    const c = ownRecord(value)
    const { clientName, clientSecretHash, redirectUris, createdAt } = c
    if (c.clientId !== key || typeof clientSecretHash !== 'string' || !TOKEN_HASH.test(clientSecretHash) ||
        typeof clientName !== 'string' || !Array.isArray(redirectUris) ||
        !redirectUris.every((uri) => typeof uri === 'string') || !isTimestamp(createdAt)) {
      throw new Error('Invalid OAuth client state; pre-hardening state requires fresh enrollment')
    }
    state.clients[key] = { clientId: key, clientSecretHash, clientName, redirectUris, createdAt }
  }
  for (const [key, value] of Object.entries(ownRecord(parsed.codes ?? {}))) {
    const c = ownRecord(value)
    const { clientId, credentialGeneration, redirectUri, codeChallenge, scope, expiresAt } = c
    if (typeof clientId !== 'string' || !state.clients[clientId] ||
        credentialGeneration !== state.clients[clientId].credentialGeneration || typeof redirectUri !== 'string' ||
        typeof codeChallenge !== 'string' || !S256_CHALLENGE.test(codeChallenge) ||
        typeof scope !== 'string' || oauthScope(scope) === null || !isTimestamp(expiresAt)) continue
    if (TOKEN_HASH.test(key)) {
      state.codes[key] = { clientId, credentialGeneration: state.clients[clientId].credentialGeneration, redirectUri, codeChallenge, scope, expiresAt }
    }
  }
  for (const [key, value] of Object.entries(ownRecord(parsed.tokens ?? {}))) {
    const t = ownRecord(value)
    const { clientId, credentialGeneration, refreshHash, scope, accessExpiresAt, refreshExpiresAt } = t
    if (typeof clientId !== 'string' || !state.clients[clientId] ||
        credentialGeneration !== state.clients[clientId].credentialGeneration || typeof scope !== 'string' ||
        oauthScope(scope) === null || !isTimestamp(accessExpiresAt) || !isTimestamp(refreshExpiresAt) ||
        !TOKEN_HASH.test(key) || typeof refreshHash !== 'string' || !TOKEN_HASH.test(refreshHash)) continue
    state.tokens[key] = { refreshHash, clientId, credentialGeneration: state.clients[clientId].credentialGeneration, scope, accessExpiresAt, refreshExpiresAt }
    state.refreshIndex[refreshHash] = key
  }
  return state
}

function authenticateClient(state: OAuthState, params: URLSearchParams, authorization?: string): RegisteredClient | undefined {
  let clientId = params.get('client_id') ?? ''
  let secret = params.get('client_secret') ?? ''
  if (authorization !== undefined) {
    if (params.has('client_secret')) return undefined
    const basic = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(authorization)?.[1]
    if (!basic) return undefined
    const fields = /^([^:]+):([^:]+)$/.exec(Buffer.from(basic, 'base64').toString('utf8'))
    if (!fields || (clientId && clientId !== fields[1])) return undefined
    clientId = fields[1]
    secret = fields[2]
  }
  if (!CLIENT_ID.test(clientId) || !/^[A-Za-z0-9_-]{32}$/.test(secret)) return undefined
  const client = state.clients[clientId]
  if (!client?.clientSecretHash || !timingSafeStrEqual(sha256Base64Url(secret), client.clientSecretHash)) return undefined
  return client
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
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  })
  res.end(body)
}

function sendTokenError(res: ServerResponse, error: string): void {
  sendJson(res, error === 'temporarily_unavailable' ? 503 : error === 'invalid_client' ? 401 : 400, { error })
}

function mediaType(req: IncomingMessage): string | undefined {
  return req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase()
}

async function readOAuthParams(req: IncomingMessage): Promise<URLSearchParams | null> {
  const contentType = mediaType(req)
  if (contentType !== REGISTRATION_CONTENT_TYPE && contentType !== FORM_CONTENT_TYPE) return null
  const raw = await readBody(req)
  let params: URLSearchParams
  try {
    if (contentType === 'application/json') {
      params = new URLSearchParams()
      for (const [key, value] of Object.entries(ownRecord(JSON.parse(raw)))) {
        if (typeof value !== 'string') return null
        params.append(key, value)
      }
    } else {
      params = new URLSearchParams(raw)
    }
  } catch {
    return null
  }
  const seen = new Set<string>()
  for (const key of params.keys()) {
    if (seen.has(key)) return null
    seen.add(key)
  }
  return params
}

type TokenResponse =
  | { error: 'invalid_client' | 'invalid_grant' | 'invalid_scope' | 'temporarily_unavailable' }
  | { access_token: string; token_type: 'Bearer'; expires_in: number; refresh_token: string; scope: string }

export interface OAuthServiceOptions {
  onOAuthAuthorized?: (clientId: string) => void | Promise<void>
}

export class OAuthService {
  private readonly stateFile: string
  private readonly publicOrigin: string | null
  private readonly allowDevelopmentRedirects: boolean
  private readonly onOAuthAuthorized?: (clientId: string) => void | Promise<void>
  private readonly consents = new Map<string, { clientId: string; redirectUri: string; stateParam: string; codeChallenge: string; scope: string; expiresAt: number }>()

  constructor(private readonly config: ServerConfig, options: OAuthServiceOptions = {}) {
    this.onOAuthAuthorized = options.onOAuthAuthorized
    this.stateFile = path.join(config.dataDir, 'state', config.oauthClientRegistry ? 'oauth-manual.json' : 'oauth.json')
    const publicUrl = parseRedirectUri(config.publicBaseUrl)
    this.publicOrigin = publicUrl?.origin ?? null
    this.allowDevelopmentRedirects = Boolean(publicUrl && LOOPBACK_HOSTS.has(publicUrl.hostname))
    if (!config.oauthClientRegistry && config.oauthRedirectUri && !isAllowedRedirectUri(config.oauthRedirectUri, this.allowDevelopmentRedirects)) {
      throw new Error('Invalid OAuth callback policy.')
    }
  }

  async validateConfiguration(): Promise<void> {
    if (this.config.oauthClientRegistry) await listManualClients(this.config.oauthClientRegistry)
  }

  private allowsRedirect(uri: string): boolean {
    // Manual records were validated by the registry. Each use also requires exact membership in the client's record.
    return Boolean(this.config.oauthClientRegistry) || (!this.config.oauthRedirectUri || uri === this.config.oauthRedirectUri) &&
      isAllowedRedirectUri(uri, this.allowDevelopmentRedirects)
  }

  // Windows performs native descriptor checks through a child process. Share
  // the in-flight scan, but never retain it across requests after completion.
  private windowsRegistryScan?: ReturnType<typeof listManualClients>

  private readManualClients(registry: string) {
    if (process.platform !== 'win32') return listManualClients(registry)
    return this.windowsRegistryScan ??= listManualClients(registry).finally(() => { this.windowsRegistryScan = undefined })
  }

  private async readState(): Promise<OAuthState> {
    const manualClients = this.config.oauthClientRegistry ? await this.readManualClients(this.config.oauthClientRegistry) : undefined
    try {
      const file = await fs.open(this.stateFile, 'r')
      try {
        if ((await file.stat()).size > MAX_STATE_BYTES) throw new Error('OAuth state exceeds size limit')
        return deserializeState(await file.readFile('utf8'), manualClients)
      } finally {
        await file.close()
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return deserializeState('{}', manualClients)
      // Do not reset or overwrite corrupt or unreadable authorization state.
      throw new Error('OAuth state unavailable')
    }
  }

  private async writeState(state: OAuthState): Promise<void> {
    const body = JSON.stringify(this.config.oauthClientRegistry ? { ...state, clients: {} } : state) + '\n'
    if (Buffer.byteLength(body, 'utf8') > MAX_STATE_BYTES) throw new Error('OAuth state exceeds size limit')
    const tmp = `${this.stateFile}.${crypto.randomBytes(12).toString('hex')}.tmp`
    try {
      await fs.writeFile(tmp, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      await fs.rename(tmp, this.stateFile)
    } catch (err) {
      await fs.unlink(tmp).catch(() => {})
      throw err
    }
  }

  private async mutateState<T>(fn: (state: OAuthState) => { result: T; changed?: boolean }): Promise<T> {
    return withFileMutationQueue(this.stateFile, async () => {
      const state = await this.readState()
      const pruned = pruneState(state, Date.now(), !this.config.oauthClientRegistry)
      const { result, changed } = fn(state)
      if (pruned || changed) await this.writeState(state)
      return result
    })
  }

  async verifyBearerHeader(authHeader: string | undefined): Promise<McpAuthorization | null> {
    if (this.config.authMode === 'none') return { canWrite: true }
    if (!authHeader) return null
    const token = /^Bearer +([^\s]+)$/i.exec(authHeader.trim())?.[1]
    if (!token) return null

    if (this.config.authMode === 'bearer') {
      return this.config.bearerToken && timingSafeStrEqual(token, this.config.bearerToken) ? { canWrite: true } : null
    }

    if (!TOKEN_HASH.test(token)) return null
    const state = await this.readState()
    const rec = state.tokens[sha256Base64Url(token)]
    const now = Date.now()
    // A revoked client must invalidate its tokens immediately, not only at the next prune.
    if (!rec || !state.clients[rec.clientId] || now >= rec.accessExpiresAt || now >= rec.refreshExpiresAt) return null
    const scope = intersectClientScope(state.clients[rec.clientId], rec.scope)
    if (!scope) return null
    return { principal: rec.clientId, canWrite: this.config.deploymentProfile !== 'preview' && scope.split(' ').includes('mcp:write') }
  }

  private async issueCode(res: ServerResponse, input: {
    clientId: string; redirectUri: string; stateParam: string; codeChallenge: string; scope: string;
  }): Promise<void> {
    const { clientId, redirectUri, stateParam, codeChallenge, scope } = input
    const code = crypto.randomBytes(24).toString('base64url')
    const error = await this.mutateState((state) => {
      const client = state.clients[clientId]
      if (!client?.redirectUris.includes(redirectUri) || !this.allowsRedirect(redirectUri)) return { result: 'invalid_client' }
      const effectiveScope = intersectClientScope(client, scope)
      if (!effectiveScope) return { result: 'invalid_scope' }
      const codes = Object.values(state.codes)
      if (codes.length >= CODE_LIMIT || (this.config.oauthClientRegistry && codes.filter(entry => entry.clientId === clientId).length >= 32)) {
        return { result: 'temporarily_unavailable' }
      }
      state.codes[sha256Base64Url(code)] = {
        clientId, credentialGeneration: client.credentialGeneration, redirectUri, codeChallenge, scope: effectiveScope,
        expiresAt: Date.now() + CONSENT_TTL_MS,
      }
      return { result: null, changed: true }
    })
    if (error) return sendTokenError(res, error)
    const target = new URL(redirectUri)
    target.searchParams.set('code', code)
    if (stateParam) target.searchParams.set('state', stateParam)
    res.writeHead(302, { Location: target.toString(), 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' })
    res.end()
  }

  getUnauthorizedHeader(): string {
    return `Bearer resource_metadata="${this.config.publicBaseUrl}/.well-known/oauth-protected-resource"`
  }

  async handleRequest(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    if (this.config.authMode !== 'oauth21') return false
    const base = this.config.publicBaseUrl

    if (
      req.method === 'GET' &&
      ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp',
        '/.well-known/oauth-protected-resource/mcp/v1'].includes(url.pathname)
    ) {
      sendJson(res, 200, {
        resource: `${base}${url.pathname.endsWith('/mcp/v1') ? '/mcp/v1' : '/mcp'}`,
        authorization_servers: [base],
        bearer_methods_supported: ['header'],
        scopes_supported: ['mcp:read', 'mcp:write'],
      })
      return true
    }

    if (
      req.method === 'GET' &&
      url.pathname === '/.well-known/oauth-authorization-server'
    ) {
      sendJson(res, 200, {
        issuer: base,
        authorization_endpoint: `${base}/oauth/authorize`,
        token_endpoint: `${base}/oauth/token`,
        ...(!this.config.oauthClientRegistry && { registration_endpoint: `${base}/oauth/register` }),
        revocation_endpoint: `${base}/oauth/revoke`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
        revocation_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
        scopes_supported: ['mcp:read', 'mcp:write'],
      })
      return true
    }

    if (!this.config.oauthClientRegistry && req.method === 'POST' && url.pathname === '/oauth/register') {
      if (mediaType(req) !== REGISTRATION_CONTENT_TYPE) {
        sendJson(res, 400, { error: 'invalid_client_metadata' })
        return true
      }
      const raw = await readBody(req)
      let payload: Record<string, unknown>
      try {
        payload = ownRecord(JSON.parse(raw || '{}'))
      } catch {
        sendJson(res, 400, { error: 'invalid_client_metadata' })
        return true
      }
      const requestedUris = payload.redirect_uris
      if (!Array.isArray(requestedUris) || requestedUris.length === 0 || requestedUris.length > 8 ||
          !requestedUris.every((uri) => typeof uri === 'string' && this.allowsRedirect(uri))) {
        sendJson(res, 400, {
          error: 'invalid_redirect_uri',
          error_description: 'redirect_uris must match the configured Google OAuth redirect policy.',
        })
        return true
      }
      const authMethod = payload.token_endpoint_auth_method ?? 'client_secret_post'
      if (authMethod !== 'client_secret_post' && authMethod !== 'client_secret_basic') {
        sendJson(res, 400, { error: 'invalid_client_metadata', error_description: 'Client must use a confidential client secret method.' })
        return true
      }
      const redirectUris = [...new Set<string>(requestedUris)]
      const clientId = `rcm_${crypto.randomBytes(12).toString('hex')}`
      const clientSecret = crypto.randomBytes(24).toString('base64url')
      const clientName = typeof payload.client_name === 'string'
        ? payload.client_name.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 128) || 'MCP Client'
        : 'MCP Client'

      const registered = await this.mutateState((s) => {
        if (Object.keys(s.clients).length >= CLIENT_LIMIT) return { result: false }
        s.clients[clientId] = {
          clientId,
          clientSecretHash: sha256Base64Url(clientSecret),
          clientName,
          redirectUris,
          createdAt: Date.now(),
        }
        return { result: true, changed: true }
      })
      if (!registered) {
        sendTokenError(res, 'temporarily_unavailable')
        return true
      }

      sendJson(res, 201, {
        client_id: clientId,
        client_secret: clientSecret,
        client_name: clientName,
        redirect_uris: redirectUris,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: authMethod,
      })
      return true
    }

    if (req.method === 'GET' && url.pathname === '/oauth/authorize') {
      if (this.config.oauthClientRegistry && [...url.searchParams.keys()].some(key => url.searchParams.getAll(key).length !== 1)) {
        sendTokenError(res, 'invalid_request')
        return true
      }
      const clientId = url.searchParams.get('client_id') ?? ''
      const redirectUri = url.searchParams.get('redirect_uri') ?? ''
      const responseType = url.searchParams.get('response_type') ?? ''
      const stateParam = url.searchParams.get('state') ?? ''
      const codeChallenge = url.searchParams.get('code_challenge') ?? ''
      const codeChallengeMethod = url.searchParams.get('code_challenge_method') ?? ''
      let scope = oauthScope(url.searchParams.get('scope') ?? DEFAULT_SCOPE)
      if (scope === null) {
        sendJson(res, 400, { error: 'invalid_scope' })
        return true
      }

      const state = await this.readState()
      pruneState(state, Date.now(), !this.config.oauthClientRegistry)
      const client = state.clients[clientId]
      if (!client || !client.redirectUris.includes(redirectUri) || !this.allowsRedirect(redirectUri)) {
        sendJson(res, 400, { error: 'invalid_client', error_description: 'Unknown client_id or redirect_uri.' })
        return true
      }
      scope = intersectClientScope(client, scope)
      if (!scope) {
        sendJson(res, 400, { error: 'invalid_scope' })
        return true
      }
      if (responseType !== 'code' || !S256_CHALLENGE.test(codeChallenge) || codeChallengeMethod !== 'S256' || stateParam.length > 1024) {
        sendJson(res, 400, {
          error: 'invalid_request',
          error_description: 'OAuth 2.1 requires response_type=code and PKCE S256.',
        })
        return true
      }

      if (this.config.oauthClientRegistry) {
        await this.issueCode(res, { clientId, redirectUri, stateParam, codeChallenge, scope })
        return true
      }
      const consentId = crypto.randomBytes(24).toString('base64url')
      const now = Date.now()
      for (const [id, consent] of this.consents) if (consent.expiresAt <= now) this.consents.delete(id)
      if (this.consents.size >= CONSENT_LIMIT) {
        sendTokenError(res, 'temporarily_unavailable')
        return true
      }
      this.consents.set(consentId, { clientId, redirectUri, stateParam, codeChallenge, scope, expiresAt: now + CONSENT_TTL_MS })
      const html = `<!doctype html>
<html><head><meta charset="utf-8"><title>Authorize Remote Coding MCP</title></head>
<body style="font-family:system-ui,sans-serif;max-width:440px;margin:48px auto;padding:16px">
  <h2>Authorize a Remote Coding MCP client</h2>
  <p>Client name (self-reported): <b>${escapeHtml(client.clientName)}</b></p>
  <p>Callback: <code style="overflow-wrap:anywhere">${escapeHtml(redirectUri)}</code></p>
  <p>Permissions: ${this.config.deploymentProfile === 'preview'
    ? 'List workspaces only. Editing, command execution, and publishing are disabled.'
    : scope.includes('mcp:write') ? 'Read, edit, run commands, and publish changes' : 'Read-only access'}</p>
  <p>Approve only if you started this connection.</p>
  <form method="POST" action="/oauth/authorize">
    <input type="hidden" name="consent_id" value="${consentId}"/>
    <label>Owner Password:<br/><input type="password" name="password" required style="width:100%;padding:8px;margin:8px 0"/></label>
    <button type="submit" style="padding:10px 18px;cursor:pointer">Approve Access</button>
  </form>
</body></html>`
      // Chromium applies form-action to the redirect as well as the form submission.
      // Only add the origin of this exact registered and policy-validated callback.
      const callbackOrigin = new URL(redirectUri).origin
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${callbackOrigin}; base-uri 'none'; frame-ancestors 'none'`,
        'Referrer-Policy': 'same-origin',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
      })
      res.end(html)
      return true
    }

    if (!this.config.oauthClientRegistry && req.method === 'POST' && url.pathname === '/oauth/authorize') {
      if (req.headers.origin !== undefined && req.headers.origin !== this.publicOrigin) {
        sendJson(res, 403, { error: 'access_denied' })
        return true
      }
      const form = mediaType(req) === FORM_CONTENT_TYPE ? await readOAuthParams(req) : null
      if (!form) {
        sendJson(res, 400, { error: 'invalid_request' })
        return true
      }
      const consentId = form.get('consent_id') ?? ''
      const consent = this.consents.get(consentId)
      if ((!consent || consent.expiresAt <= Date.now()) && this.config.deploymentProfile !== 'development') {
        sendJson(res, 400, { error: 'invalid_request', error_description: 'Restart OAuth approval from the app.' })
        return true
      }
      const clientId = consent?.clientId ?? form.get('client_id') ?? ''
      const redirectUri = consent?.redirectUri ?? form.get('redirect_uri') ?? ''
      const stateParam = consent?.stateParam ?? form.get('state') ?? ''
      const codeChallenge = consent?.codeChallenge ?? form.get('code_challenge') ?? ''
      const scope = consent?.scope ?? oauthScope(form.get('scope') ?? DEFAULT_SCOPE)
      const password = form.get('password') ?? ''

      if (!this.config.oauthAdminPassword || !timingSafeStrEqual(password, this.config.oauthAdminPassword)) {
        sendJson(res, 403, { error: 'access_denied', error_description: 'Invalid owner password.' })
        return true
      }
      if (scope === null || !S256_CHALLENGE.test(codeChallenge) || stateParam.length > 1024) {
        sendJson(res, 400, { error: scope === null ? 'invalid_scope' : 'invalid_request' })
        return true
      }

      if (consent) this.consents.delete(consentId)
      await this.issueCode(res, { clientId, redirectUri, stateParam, codeChallenge, scope })
      return true
    }

    if (req.method === 'POST' && url.pathname === '/oauth/token') {
      const params = await readOAuthParams(req)
      if (!params) {
        sendTokenError(res, 'invalid_request')
        return true
      }
      const grantType = params.get('grant_type') ?? ''

      if (grantType === 'authorization_code') {
        const code = params.get('code') ?? ''
        const redirectUri = params.get('redirect_uri') ?? ''
        const codeVerifier = params.get('code_verifier') ?? ''

        let authorizedClientId: string | undefined
        const issued = await this.mutateState<TokenResponse>((s) => {
          const client = authenticateClient(s, params, req.headers.authorization)
          if (!client) return { result: { error: 'invalid_client' } }
          const codeHash = sha256Base64Url(code)
          const rec = s.codes[codeHash]
          if (!rec || rec.expiresAt <= Date.now() || rec.clientId !== client.clientId || rec.redirectUri !== redirectUri ||
              !client.redirectUris.includes(redirectUri) || !this.allowsRedirect(redirectUri) ||
              !PKCE_VERIFIER.test(codeVerifier) || !timingSafeStrEqual(sha256Base64Url(codeVerifier), rec.codeChallenge)) {
            return { result: { error: 'invalid_grant' } }
          }
          const effectiveScope = intersectClientScope(client, rec.scope)
          if (!effectiveScope) return { result: { error: 'invalid_scope' } }
          if (Object.keys(s.tokens).length >= GRANT_LIMIT) {
            return { result: { error: 'temporarily_unavailable' } }
          }

          const accessToken = crypto.randomBytes(32).toString('base64url')
          const refreshToken = crypto.randomBytes(32).toString('base64url')
          const accessHash = sha256Base64Url(accessToken)
          const refreshHash = sha256Base64Url(refreshToken)
          const now = Date.now()
          delete s.codes[codeHash]
          s.tokens[accessHash] = {
            refreshHash,
            clientId: rec.clientId,
            credentialGeneration: client.credentialGeneration,
            scope: effectiveScope,
            accessExpiresAt: now + this.config.oauthAccessTtlSec * 1000,
            refreshExpiresAt: now + this.config.oauthRefreshTtlSec * 1000,
          }
          s.refreshIndex[refreshHash] = accessHash
          authorizedClientId = rec.clientId
          return {
            changed: true,
            result: {
              access_token: accessToken,
              token_type: 'Bearer',
              expires_in: this.config.oauthAccessTtlSec,
              refresh_token: refreshToken,
              scope: effectiveScope,
            },
          }
        })

        if ('error' in issued) {
          sendTokenError(res, issued.error)
        } else {
          if (authorizedClientId && this.onOAuthAuthorized) {
            await Promise.resolve(this.onOAuthAuthorized(authorizedClientId)).catch(() => {})
          }
          sendJson(res, 200, issued)
        }
        return true
      }

      if (grantType === 'refresh_token') {
        const refreshToken = params.get('refresh_token') ?? ''
        const refreshed = await this.mutateState<TokenResponse>((s) => {
          const client = authenticateClient(s, params, req.headers.authorization)
          if (!client) return { result: { error: 'invalid_client' } }
          const refreshHash = sha256Base64Url(refreshToken)
          const oldAccessHash = s.refreshIndex[refreshHash]
          const oldRec = s.tokens[oldAccessHash]
          if (!oldRec || oldRec.clientId !== client.clientId || Date.now() >= oldRec.refreshExpiresAt) {
            return { result: { error: 'invalid_grant' } }
          }
          const effectiveScope = intersectClientScope(client, oldRec.scope)
          if (!effectiveScope) return { result: { error: 'invalid_scope' } }
          delete s.tokens[oldAccessHash]
          const newAccess = crypto.randomBytes(32).toString('base64url')
          const newAccessHash = sha256Base64Url(newAccess)
          const now = Date.now()
          // Google Persistent Linking: the identical refresh token can be echoed from this authenticated request.
          s.tokens[newAccessHash] = {
            ...oldRec,
            scope: effectiveScope,
            accessExpiresAt: now + this.config.oauthAccessTtlSec * 1000,
            refreshExpiresAt: now + this.config.oauthRefreshTtlSec * 1000,
          }
          s.refreshIndex[refreshHash] = newAccessHash
          return {
            changed: true,
            result: {
              access_token: newAccess,
              token_type: 'Bearer',
              expires_in: this.config.oauthAccessTtlSec,
              refresh_token: refreshToken,
              scope: effectiveScope,
            },
          }
        })

        if ('error' in refreshed) {
          sendTokenError(res, refreshed.error)
        } else {
          sendJson(res, 200, refreshed)
        }
        return true
      }

      sendJson(res, 400, { error: 'unsupported_grant_type' })
      return true
    }

    if (req.method === 'POST' && url.pathname === '/oauth/revoke') {
      const params = await readOAuthParams(req)
      const token = params?.get('token')
      if (!params || !token) {
        sendTokenError(res, 'invalid_request')
        return true
      }
      const authenticated = await this.mutateState((s) => {
        const client = authenticateClient(s, params, req.headers.authorization)
        if (!client) return { result: false }
        const tokenHash = sha256Base64Url(token)
        const accessHash = s.tokens[tokenHash] ? tokenHash : s.refreshIndex[tokenHash]
        const rec = s.tokens[accessHash]
        // Return success for unknown tokens and tokens belonging to other clients.
        if (!rec || rec.clientId !== client.clientId) return { result: true }
        delete s.tokens[accessHash]
        delete s.refreshIndex[rec.refreshHash]
        return { result: true, changed: true }
      })
      if (!authenticated) {
        sendTokenError(res, 'invalid_client')
        return true
      }
      res.writeHead(200, { 'Cache-Control': 'no-store' })
      res.end()
      return true
    }

    return false
  }
}
