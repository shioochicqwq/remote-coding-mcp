import fs from 'node:fs'
import path from 'node:path'
import { readEnvFile, type Layout } from './layout.js'
import {
  CliError,
  describeHttpError,
  firstLine,
  httpRequest,
  readFileSyncOrNull,
  run,
  which,
} from './util.js'
import { findExecutable } from './probe.js'

export interface ServerEnv {
  source: 'env-file' | 'process' | 'defaults'
  envFile: string
  envFileExists: boolean
  envFileReadable: boolean
  values: Record<string, string>
  host: string
  port: number
  publicBaseUrl: string
  profile: string
  execBackend: string
  authMode: string
  allowedRepos: string
  dataDir: string
  workspaceDir: string
  clientsDir: string
}

export const ENV_FALLBACK_KEYS = [
  'DEPLOYMENT_PROFILE',
  'EXEC_BACKEND',
  'AUTH_MODE',
  'HOST',
  'PORT',
  'PUBLIC_BASE_URL',
  'OAUTH_CLIENT_REGISTRY',
  'ALLOWED_REPOS',
  'DATA_DIR',
  'WORKSPACE_DIR',
  'RUNTIME_PROVIDER',
  'RUNTIME_TOOL_MODE',
  'RUNTIME_INSTALL_PATH',
  'RUNTIME_PRESET',
  'ENABLED_RUNTIME_PROVIDERS',
  'PI_INSTALL_PATH',
  'CODEX_INSTALL_PATH',
  'DSH_INSTALL_PATH',
  'DSH_CLI_PATH',
  'DSH_PARETO_PATH',
  'DSH_NODE_PATH',
  'MODEL_BROKER_SOCKET',
] as const

export function dshBridgeEnv(values: Record<string, string>) {
  return {
    DSH_CLI_PATH: values.DSH_CLI_PATH,
    DSH_PARETO_PATH: values.DSH_PARETO_PATH,
    DSH_NODE_PATH: values.DSH_NODE_PATH,
  }
}

export function loadServerEnv(layout: Layout): ServerEnv {
  let envFileExists = false
  let envFileReadable = true
  let fileValues: Record<string, string> = {}
  try {
    envFileExists = fs.existsSync(layout.envFile)
    envFileReadable = true
    if (envFileExists) fileValues = readEnvFile(layout.envFile)
  } catch (error) {
    envFileExists = true
    envFileReadable = false
    if ((error as NodeJS.ErrnoException).code !== 'EACCES') throw error
  }
  let values = fileValues
  let source: ServerEnv['source'] = fileValues && Object.keys(fileValues).length > 0 ? 'env-file' : 'defaults'
  if (!envFileReadable || Object.keys(fileValues).length === 0) {
    const fromProcess: Record<string, string> = {}
    for (const key of ENV_FALLBACK_KEYS) {
      const value = process.env[key]
      if (value !== undefined && value !== '') fromProcess[key] = value
    }
    if (Object.keys(fromProcess).length > 0) {
      values = { ...fromProcess, ...fileValues }
      source = 'process'
    }
  }
  const host = values.HOST || '127.0.0.1'
  const port = parsePort(values.PORT) ?? 3101
  const publicBaseUrl = values.PUBLIC_BASE_URL || ''
  const dataDir = values.DATA_DIR || layout.dataDir
  const workspaceDir = values.WORKSPACE_DIR || layout.workspaceDir
  const clientsDir = values.OAUTH_CLIENT_REGISTRY || layout.clientsDir
  return {
    source,
    envFile: layout.envFile,
    envFileExists,
    envFileReadable,
    values,
    host,
    port,
    publicBaseUrl,
    profile: values.DEPLOYMENT_PROFILE || '',
    execBackend: values.EXEC_BACKEND || '',
    authMode: values.AUTH_MODE || '',
    allowedRepos: values.ALLOWED_REPOS || '',
    dataDir,
    workspaceDir,
    clientsDir,
  }
}

export function parsePort(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === '') return null
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1 || value > 65535) return null
  return value
}

export function validatePort(raw: number | undefined, fallback = 3101): number {
  const value = raw ?? fallback
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new CliError(`--port must be an integer between 1 and 65535, got ${String(raw)}.`)
  }
  if (value < 1024) {
    throw new CliError(`--port ${value} is privileged and the service user cannot bind it.`, 'Use a port >= 1024 and publish it through a reverse proxy or tunnel.')
  }
  return value
}

/**
 * Full access is an explicit, opt-in deployment: EXEC_BACKEND=local plus
 * ALLOW_UNSANDBOXED_EXEC=1. The server refuses it without the second key.
 */
export function isFullAccess(env: Pick<ServerEnv, 'execBackend' | 'values'>): boolean {
  return env.execBackend === 'local' && env.values.ALLOW_UNSANDBOXED_EXEC === '1'
}

export function isLoopbackHostname(hostname: string): boolean {
  const normalised = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  return normalised === '127.0.0.1' || normalised === 'localhost' || normalised === '::1'
}

/** PUBLIC_BASE_URL must be a canonical origin, mirroring src/config.ts startup checks. */
export function validatePublicUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) throw new CliError('--public-url is required.', 'Example: --public-url https://mcp.example.com')
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    throw new CliError(`--public-url "${raw}" is not a valid URL.`, 'Example: --public-url https://mcp.example.com')
  }
  if (url.origin !== trimmed) {
    throw new CliError(`--public-url must be a bare origin without a path or trailing slash, got "${raw}".`)
  }
  if (url.protocol === 'https:') return trimmed
  if (url.protocol === 'http:' && isLoopbackHostname(url.hostname)) return trimmed
  throw new CliError(`--public-url must use https, got "${raw}".`, 'Only loopback HTTP is accepted for local testing.')
}

const REPOSITORY_NAME = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/

export function repoList(raw: string): string[] {
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
}

/**
 * Isolated mode accepts exact owner/repo names or the single wildcard "*".
 * "owner/*" is rejected by the server's startup check, so setup refuses it early.
 */
export function validateAllowedRepos(raw: string): string[] {
  const repos = repoList(raw)
  if (repos.length === 0) {
    throw new CliError('--repos is required for the isolated profile.', 'Pass exact owner/repo names (comma separated) or the single wildcard "*".')
  }
  if (repos.length === 1 && repos[0] === '*') return repos
  for (const repo of repos) {
    if (repo === '*') {
      throw new CliError('"*" must be the only entry in --repos.', 'List exact repositories instead, or pass --repos "*".')
    }
    if (!REPOSITORY_NAME.test(repo) || repo.endsWith('/.') || repo.endsWith('/..')) {
      throw new CliError(`Invalid repository policy entry "${repo}".`, 'Isolated mode requires exact owner/repo names; "owner/*" patterns are rejected at startup.')
    }
  }
  return repos
}

export interface GithubToken {
  token: string | null
  source: 'github-token-file-flag' | 'env-file' | 'environment' | 'gh' | null
  file: string | null
}

/** Resolve a GitHub credential without ever echoing it. */
export async function resolveGithubToken(layout: Layout, explicitFile?: string): Promise<GithubToken> {
  if (explicitFile) {
    const resolved = path.resolve(explicitFile)
    const raw = readFileSyncOrNull(resolved)
    if (raw === null) throw new CliError(`Cannot read --github-token-file ${resolved}.`)
    const token = raw.trim()
    if (!token) throw new CliError(`--github-token-file ${resolved} is empty.`)
    if (/\s/.test(token)) throw new CliError(`--github-token-file ${resolved} contains whitespace; use a single-line token.`)
    return { token, source: 'github-token-file-flag', file: resolved }
  }
  const stored = readFileSyncOrNull(layout.githubTokenFile)
  if (stored !== null) {
    const token = stored.trim()
    if (token) return { token, source: 'env-file', file: layout.githubTokenFile }
  }
  const fromEnvironment = process.env.GITHUB_TOKEN?.trim()
  if (fromEnvironment) return { token: fromEnvironment, source: 'environment', file: null }
  const gh = findExecutable(['gh', '/usr/bin/gh', '/usr/local/bin/gh'])
  if (gh) {
    const result = await run(gh, ['auth', 'token'], { timeoutMs: 10_000, env: { ...process.env, GH_PROMPT_DISABLED: '1' } })
    const token = result.stdout.trim()
    if (result.code === 0 && token && !/\s/.test(token)) return { token, source: 'gh', file: null }
  }
  return { token: null, source: null, file: null }
}

export interface HealthInfo {
  ok: boolean
  service: string | null
  version: string | null
  profile: string | null
  execBackend: string | null
  authMode: string | null
  raw: Record<string, unknown>
}

export function parseHealthBody(body: string): HealthInfo | null {
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>
    const stringField = (key: string): string | null => (typeof parsed[key] === 'string' ? (parsed[key] as string) : null)
    return {
      ok: parsed.ok === true,
      service: stringField('service'),
      version: stringField('version'),
      profile: stringField('deployment_profile'),
      execBackend: stringField('exec_backend'),
      authMode: stringField('auth_mode'),
      raw: parsed,
    }
  } catch {
    return null
  }
}

export function localHealthUrl(port: number): string {
  return `http://127.0.0.1:${port}/healthz`
}

export interface HealthProbe {
  health: HealthInfo | null
  status: number | null
  error: string | null
  rawBody: string
}

export async function fetchHealth(port: number, timeoutMs = 2000): Promise<HealthProbe> {
  try {
    const response = await httpRequest(localHealthUrl(port), { timeoutMs, maxBytes: 64 * 1024 })
    return { health: parseHealthBody(response.body), status: response.status, error: null, rawBody: response.body }
  } catch (error) {
    return { health: null, status: null, error: describeHttpError(error), rawBody: '' }
  }
}

export interface HealthWaitResult {
  ok: boolean
  health: HealthInfo | null
  attempts: number
  lastError: string | null
}

export async function waitForHealth(
  port: number,
  options: { timeoutMs?: number; expectedVersion?: string } = {},
): Promise<HealthWaitResult> {
  const deadline = Date.now() + (options.timeoutMs ?? 30_000)
  let attempts = 0
  let lastError: string | null = null
  while (Date.now() < deadline) {
    attempts += 1
    const probe = await fetchHealth(port, 1500)
    if (probe.status === 200 && probe.health?.service === 'remote-coding-mcp') {
      if (!options.expectedVersion || probe.health.version === options.expectedVersion) {
        return { ok: true, health: probe.health, attempts, lastError: null }
      }
      lastError = `healthz reports version ${probe.health.version ?? 'unknown'}, expected ${options.expectedVersion}`
    } else {
      lastError = probe.error ?? `healthz returned ${probe.status ?? 'no response'}`
    }
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  return { ok: false, health: null, attempts, lastError }
}

export interface JournalTail {
  text: string
  error: string | null
}

export async function journalTail(unitName: string, lines = 30): Promise<JournalTail> {
  const journalctl = which('journalctl')
  if (!journalctl) return { text: '', error: 'journalctl is not available' }
  const result = await run(journalctl, ['-u', unitName, '-n', String(lines), '--no-pager', '-o', 'short-iso'], {
    timeoutMs: 10_000,
  })
  if (result.code !== 0 && !result.stdout.trim()) {
    return { text: '', error: firstLine(result.stderr) || `journalctl exited ${result.code}` }
  }
  return { text: result.stdout.trimEnd(), error: null }
}

export async function systemctlShow(unitName: string): Promise<{ ok: boolean; fields: Record<string, string>; error: string | null }> {
  const systemctl = which('systemctl')
  if (!systemctl) return { ok: false, fields: {}, error: 'systemctl is not available' }
  const properties = ['LoadState', 'ActiveState', 'SubState', 'UnitFileState', 'MainPID', 'FragmentPath', 'ExecMainStartTimestamp']
  const args = ['show', `${unitName}.service`, '--no-pager', ...properties.flatMap((property) => ['-p', property])]
  const result = await run(systemctl, args, { timeoutMs: 10_000 })
  if (result.code !== 0) return { ok: false, fields: {}, error: firstLine(result.stderr) || `systemctl exited ${result.code}` }
  const fields: Record<string, string> = {}
  for (const line of result.stdout.split('\n')) {
    const equals = line.indexOf('=')
    if (equals <= 0) continue
    fields[line.slice(0, equals)] = line.slice(equals + 1)
  }
  return { ok: true, fields, error: null }
}

export function isServiceRunning(fields: Record<string, string>): boolean {
  return fields.ActiveState === 'active' && fields.SubState === 'running'
}

export function envFileHints(env: ServerEnv, layout: Layout): string[] {
  const hints: string[] = []
  if (!env.envFileExists) hints.push(`Create ${layout.envFile} with "sudo rcm setup".`)
  else if (!env.envFileReadable) hints.push(`Cannot read ${layout.envFile}; re-run with sudo for full diagnostics.`)
  return hints
}
