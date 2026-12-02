/**
 * Secret-free server-side connection telemetry for Gemini / MCP handshake verification.
 *
 * Tracks three real protocol milestones per OAuth client (and globally):
 *   1. `oauth_authorized_at` — OAuth authorization_code token exchange completed
 *   2. `mcp_initialized_at`  — MCP `initialize` request succeeded
 *   3. `tools_listed_at`     — MCP `tools/list` request succeeded
 *
 * Persisted atomically to `<DATA_DIR>/state/connection-telemetry.json` (mode 0600).
 * Never stores client secrets, access tokens, refresh tokens, auth codes, or PKCE verifiers.
 */
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { withFileMutationQueue } from '../runtime/pareto-edit.js'
import { CLIENT_ID } from './client-registry.js'

const MAX_CLIENTS = 128
const MAX_TELEMETRY_BYTES = 512 * 1024
const VALID_PROVIDERS = new Set(['native', 'pi', 'dsh', 'codex'])

export interface ClientConnectionTelemetry {
  client_id: string
  oauth_authorized_at: string | null
  mcp_initialized_at: string | null
  tools_listed_at: string | null
  last_seen_at: string | null
  last_provider: string | null
  last_client_name: string | null
}

export interface GlobalConnectionTelemetry {
  oauth_authorized_at: string | null
  mcp_initialized_at: string | null
  tools_listed_at: string | null
  last_client_id: string | null
  last_seen_at: string | null
}

export interface ConnectionTelemetrySnapshot {
  version: 1
  updated_at: string | null
  global: GlobalConnectionTelemetry
  clients: Record<string, ClientConnectionTelemetry>
}

export function telemetryFilePath(dataDir: string): string {
  return path.join(dataDir, 'state', 'connection-telemetry.json')
}

export function emptyTelemetrySnapshot(): ConnectionTelemetrySnapshot {
  return {
    version: 1,
    updated_at: null,
    global: {
      oauth_authorized_at: null,
      mcp_initialized_at: null,
      tools_listed_at: null,
      last_client_id: null,
      last_seen_at: null,
    },
    clients: Object.create(null) as Record<string, ClientConnectionTelemetry>,
  }
}

export function isHandshakeComplete(
  record: Pick<ClientConnectionTelemetry, 'oauth_authorized_at' | 'mcp_initialized_at' | 'tools_listed_at'> | null | undefined,
): boolean {
  if (!record) return false
  return Boolean(record.oauth_authorized_at && record.mcp_initialized_at && record.tools_listed_at)
}

function sanitizeClientId(raw: string | undefined): string | null {
  if (!raw || !CLIENT_ID.test(raw)) return null
  return raw
}

function sanitizeClientName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '')
    .trim()
    .slice(0, 64)
  return cleaned || null
}

function sanitizeProvider(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  return VALID_PROVIDERS.has(raw) ? raw : null
}

function sanitizeIso(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

function parseSnapshot(raw: string): ConnectionTelemetrySnapshot {
  const empty = emptyTelemetrySnapshot()
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return empty
    empty.updated_at = sanitizeIso(parsed.updated_at)
    if (parsed.global && typeof parsed.global === 'object' && !Array.isArray(parsed.global)) {
      const g = parsed.global as Record<string, unknown>
      empty.global = {
        oauth_authorized_at: sanitizeIso(g.oauth_authorized_at),
        mcp_initialized_at: sanitizeIso(g.mcp_initialized_at),
        tools_listed_at: sanitizeIso(g.tools_listed_at),
        last_client_id: sanitizeClientId(typeof g.last_client_id === 'string' ? g.last_client_id : undefined),
        last_seen_at: sanitizeIso(g.last_seen_at),
      }
    }
    if (parsed.clients && typeof parsed.clients === 'object' && !Array.isArray(parsed.clients)) {
      for (const [key, value] of Object.entries(parsed.clients as Record<string, unknown>)) {
        const clientId = sanitizeClientId(key)
        if (!clientId || !value || typeof value !== 'object' || Array.isArray(value)) continue
        const rec = value as Record<string, unknown>
        empty.clients[clientId] = {
          client_id: clientId,
          oauth_authorized_at: sanitizeIso(rec.oauth_authorized_at),
          mcp_initialized_at: sanitizeIso(rec.mcp_initialized_at),
          tools_listed_at: sanitizeIso(rec.tools_listed_at),
          last_seen_at: sanitizeIso(rec.last_seen_at),
          last_provider: sanitizeProvider(rec.last_provider),
          last_client_name: sanitizeClientName(rec.last_client_name),
        }
      }
    }
    return empty
  } catch {
    return empty
  }
}

export async function readConnectionTelemetryFile(dataDir: string): Promise<ConnectionTelemetrySnapshot> {
  const filePath = telemetryFilePath(dataDir)
  try {
    const stat = await fs.stat(filePath)
    if (!stat.isFile() || stat.size > MAX_TELEMETRY_BYTES) return emptyTelemetrySnapshot()
    const raw = await fs.readFile(filePath, 'utf8')
    return parseSnapshot(raw)
  } catch {
    return emptyTelemetrySnapshot()
  }
}

export class ConnectionTelemetryStore {
  readonly filePath: string

  constructor(private readonly dataDir: string) {
    this.filePath = telemetryFilePath(dataDir)
  }

  async read(): Promise<ConnectionTelemetrySnapshot> {
    return readConnectionTelemetryFile(this.dataDir)
  }

  async getClientStatus(clientId: string): Promise<ClientConnectionTelemetry | null> {
    const id = sanitizeClientId(clientId)
    if (!id) return null
    const snapshot = await this.read()
    return snapshot.clients[id] ?? null
  }

  private async mutate(fn: (snapshot: ConnectionTelemetrySnapshot, isoNow: string) => void, now?: Date): Promise<void> {
    const isoNow = (now ?? new Date()).toISOString()
    await withFileMutationQueue(this.filePath, async () => {
      const snapshot = await this.read()
      fn(snapshot, isoNow)
      snapshot.updated_at = isoNow
      // Enforce bounded client map by evicting oldest last_seen_at entries.
      const keys = Object.keys(snapshot.clients)
      if (keys.length > MAX_CLIENTS) {
        keys.sort((a, b) => {
          const ta = snapshot.clients[a]?.last_seen_at ?? ''
          const tb = snapshot.clients[b]?.last_seen_at ?? ''
          return ta.localeCompare(tb)
        })
        for (const drop of keys.slice(0, keys.length - MAX_CLIENTS)) {
          delete snapshot.clients[drop]
        }
      }
      const dir = path.dirname(this.filePath)
      await fs.mkdir(dir, { recursive: true, mode: 0o700 })
      const body = `${JSON.stringify(snapshot, null, 2)}\n`
      if (Buffer.byteLength(body, 'utf8') > MAX_TELEMETRY_BYTES) return
      const tmp = `${this.filePath}.${crypto.randomBytes(8).toString('hex')}.tmp`
      try {
        await fs.writeFile(tmp, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
        await fs.rename(tmp, this.filePath)
      } catch (err) {
        await fs.unlink(tmp).catch(() => {})
        throw err
      }
    })
  }

  private ensureClient(snapshot: ConnectionTelemetrySnapshot, clientId: string): ClientConnectionTelemetry {
    let rec = snapshot.clients[clientId]
    if (!rec) {
      rec = {
        client_id: clientId,
        oauth_authorized_at: null,
        mcp_initialized_at: null,
        tools_listed_at: null,
        last_seen_at: null,
        last_provider: null,
        last_client_name: null,
      }
      snapshot.clients[clientId] = rec
    }
    return rec
  }

  async recordOAuthAuthorized(clientId: string, now?: Date): Promise<void> {
    const safeId = sanitizeClientId(clientId)
    await this.mutate((snapshot, isoNow) => {
      snapshot.global.oauth_authorized_at = isoNow
      snapshot.global.last_seen_at = isoNow
      if (safeId) {
        snapshot.global.last_client_id = safeId
        const rec = this.ensureClient(snapshot, safeId)
        rec.oauth_authorized_at = isoNow
        rec.last_seen_at = isoNow
      }
    }, now)
  }

  async recordMcpInitialized(opts: {
    clientId?: string
    provider?: string
    clientName?: unknown
    now?: Date
  } = {}): Promise<void> {
    const safeId = sanitizeClientId(opts.clientId)
    const safeProvider = sanitizeProvider(opts.provider)
    const safeName = sanitizeClientName(opts.clientName)
    await this.mutate((snapshot, isoNow) => {
      snapshot.global.mcp_initialized_at = isoNow
      snapshot.global.last_seen_at = isoNow
      if (safeId) {
        snapshot.global.last_client_id = safeId
        const rec = this.ensureClient(snapshot, safeId)
        rec.mcp_initialized_at = isoNow
        rec.last_seen_at = isoNow
        if (safeProvider) rec.last_provider = safeProvider
        if (safeName) rec.last_client_name = safeName
      }
    }, opts.now)
  }

  async recordToolsListed(opts: {
    clientId?: string
    provider?: string
    now?: Date
  } = {}): Promise<void> {
    const safeId = sanitizeClientId(opts.clientId)
    const safeProvider = sanitizeProvider(opts.provider)
    await this.mutate((snapshot, isoNow) => {
      snapshot.global.tools_listed_at = isoNow
      snapshot.global.last_seen_at = isoNow
      if (safeId) {
        snapshot.global.last_client_id = safeId
        const rec = this.ensureClient(snapshot, safeId)
        rec.tools_listed_at = isoNow
        rec.last_seen_at = isoNow
        if (safeProvider) rec.last_provider = safeProvider
      }
    }, opts.now)
  }
}
