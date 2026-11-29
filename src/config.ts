import path from 'node:path'

export type AuthMode = 'oauth21' | 'bearer' | 'none'
export type ExecBackend = 'local' | 'podman'

export interface ServerConfig {
  host: string
  port: number
  publicBaseUrl: string
  dataDir: string
  allowedRepos: string[]
  githubToken: string
  githubApiBaseUrl: string
  authMode: AuthMode
  bearerToken: string
  oauthAdminPassword: string
  oauthAccessTtlSec: number
  oauthRefreshTtlSec: number
  syncWaitMs: number
  maxOutputBytes: number
  defaultReadLines: number
  maxJobTimeoutMs: number
  maxConcurrentJobs: number
  allowProtectedBranchPush: boolean
  execBackend: ExecBackend
  podmanImage: string
  podmanNetwork: string
}

function parseIntEnv(name: string, fallback: number, min = 1): number {
  const raw = process.env[name]
  if (!raw) return fallback
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) && n >= min ? n : fallback
}

function parseBoolEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name]?.trim().toLowerCase()
  if (!raw) return fallback
  return raw === '1' || raw === 'true' || raw === 'yes'
}

export function loadConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  const host = process.env.HOST ?? '127.0.0.1'
  const port = parseIntEnv('PORT', 3100, 1)
  const publicBaseUrl = (process.env.PUBLIC_BASE_URL ?? `http://${host}:${port}`).replace(/\/+$/, '')
  const dataDir = path.resolve(process.env.DATA_DIR ?? '/var/lib/remote-coding-mcp')
  const allowedRepos = (process.env.ALLOWED_REPOS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)

  const authModeRaw = (process.env.AUTH_MODE ?? 'oauth21').trim().toLowerCase()
  const authMode: AuthMode =
    authModeRaw === 'none' || authModeRaw === 'bearer' || authModeRaw === 'oauth21'
      ? authModeRaw
      : 'oauth21'

  const execBackendRaw = (process.env.EXEC_BACKEND ?? 'local').trim().toLowerCase()
  const execBackend: ExecBackend = execBackendRaw === 'podman' ? 'podman' : 'local'

  return {
    host,
    port,
    publicBaseUrl,
    dataDir,
    allowedRepos,
    githubToken: process.env.GITHUB_TOKEN ?? '',
    githubApiBaseUrl: (process.env.GITHUB_API_BASE_URL ?? 'https://api.github.com').replace(/\/+$/, ''),
    authMode,
    bearerToken: process.env.MCP_BEARER_TOKEN ?? '',
    oauthAdminPassword: process.env.OAUTH_ADMIN_PASSWORD ?? '',
    oauthAccessTtlSec: parseIntEnv('OAUTH_ACCESS_TTL_SEC', 3600, 60),
    oauthRefreshTtlSec: parseIntEnv('OAUTH_REFRESH_TTL_SEC', 30 * 24 * 3600, 300),
    syncWaitMs: parseIntEnv('SYNC_WAIT_MS', 3000, 50),
    maxOutputBytes: parseIntEnv('MAX_OUTPUT_BYTES', 32 * 1024, 512),
    defaultReadLines: parseIntEnv('DEFAULT_READ_LINES', 500, 10),
    maxJobTimeoutMs: parseIntEnv('MAX_JOB_TIMEOUT_MS', 30 * 60 * 1000, 1000),
    maxConcurrentJobs: parseIntEnv('MAX_CONCURRENT_JOBS', 2, 1),
    allowProtectedBranchPush: parseBoolEnv('ALLOW_PROTECTED_BRANCH_PUSH', false),
    execBackend,
    podmanImage: process.env.PODMAN_IMAGE ?? 'docker.io/library/node:22-bookworm',
    podmanNetwork: process.env.PODMAN_NETWORK ?? 'slirp4netns',
    ...overrides,
  }
}

export function isRepoAllowed(repo: string, allowedRepos: string[]): boolean {
  const normalized = repo.trim().toLowerCase()
  if (!normalized || !normalized.includes('/')) return false
  if (allowedRepos.length === 0) return false
  for (const pattern of allowedRepos) {
    const p = pattern.trim().toLowerCase()
    if (!p) continue
    if (p === '*' || p === normalized) return true
    if (p.endsWith('/*')) {
      const prefix = p.slice(0, -1)
      if (normalized.startsWith(prefix)) return true
    }
  }
  return false
}
