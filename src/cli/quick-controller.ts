import fs from 'node:fs/promises'
import { constants } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createManualClient, listManualClients, rotateManualClient, validManualRedirect } from '../auth/client-registry.js'
import type { ClientConnectionTelemetry } from '../auth/connection-telemetry.js'
import { assertWindowsPrivateFile, assertWindowsPrivatePaths, ensureWindowsPrivateDirectory } from '../platform/windows-acl.js'
import { resolveClientPreset, type ClientPreset, type ClientPresetId } from './client.js'
import { formatInstallHint } from './deps.js'
import { verifyPublicEndpoint, type PublicEndpointVerification } from './https-setup.js'
import { resolveLayout } from './layout.js'
import { startQuickGate, type QuickTunnel } from './quick-tunnel.js'
import { validateAllowedRepos } from './serverenv.js'
import {
  automaticTunnelOrder,
  availableTunnelProviders,
  fixedHttpsOrigin,
  parseTunnelProvider,
  stableProvider,
  startProvider,
  tunnelInstallHint,
  type ProviderOptions,
  type TunnelProviderId,
} from './tunnel-provider.js'
import { CliError, errorMessage, httpRequest, isRoot, which } from './util.js'

export type QuickSessionStage =
  | 'idle'
  | 'starting-gate'
  | 'starting-tunnel'
  | 'preflight'
  | 'ready'
  | 'reconnecting'
  | 'telemetry'
  | 'stopping'
  | 'stopped'
  | 'error'

export type QuickSessionEventType =
  | 'starting-gate'
  | 'starting-tunnel'
  | 'preflight'
  | 'ready'
  | 'reconnecting'
  | 'telemetry'
  | 'stopping'
  | 'stopped'
  | 'error'

export interface QuickSessionTelemetryMilestone {
  timestamp: string | null
  fresh: boolean
  historic: boolean
}

export interface QuickSessionTelemetryState {
  sessionStartedAt: string | null
  oauthAuthorized: QuickSessionTelemetryMilestone
  mcpInitialized: QuickSessionTelemetryMilestone
  toolsListed: QuickSessionTelemetryMilestone
  connected: boolean
  freshHandshakeComplete: boolean
  hasHistoricActivity: boolean
  lastSeenAt: string | null
  lastProvider: string | null
  lastClientName: string | null
  telemetryWarning: string | null
}

export interface QuickSessionStateSnapshot {
  operationId: number
  stage: QuickSessionStage
  active: boolean
  provider: TunnelProviderId | null
  requestedProvider: TunnelProviderId | null
  stable: boolean
  clientPreset: ClientPresetId | null
  clientLabel: string | null
  origin: string | null
  mcpUrl: string | null
  redirectUri: string | null
  clientId: string | null
  reusedBinding: boolean
  secretFile: string | null
  gatePort: number | null
  serverPort: number | null
  repos: readonly string[]
  fullAccess: boolean
  experimentalWindows: boolean
  rebind: boolean
  sessionStartedAt: string | null
  preflight: PublicEndpointVerification | null
  telemetry: QuickSessionTelemetryState
  reconnectingAttempt: number
  error: { message: string; hint?: string } | null
  updatedAt: string
}

export interface QuickSessionEvent {
  operationId: number
  type: QuickSessionEventType
  stage: QuickSessionStage
  timestamp: string
  level: 'info' | 'warn' | 'error'
  message: string
  provider?: TunnelProviderId
  verification?: PublicEndpointVerification
  telemetry?: QuickSessionTelemetryState
  hint?: string
}

export interface QuickSessionSecretReveal {
  operationId: number
  clientId: string
  secretFile: string
  reused: boolean
  stable: boolean
  readClientSecret: () => Promise<string>
}

export interface QuickGateHandle {
  port: number
  sessionId: string
  setTarget(value: number | null, options?: { discoveryOnly?: boolean }): void
  close(): Promise<void>
}

export interface QuickServerHandle {
  port: number
  telemetry: {
    getClientStatus(clientId: string): Promise<ClientConnectionTelemetry | null>
  }
  close(): Promise<void>
}

export interface QuickSessionHooks {
  startQuickGate?: (listenPort?: number) => Promise<QuickGateHandle>
  startProvider?: (opts: ProviderOptions) => Promise<QuickTunnel>
  startServer?: (config: ReturnType<typeof import('../config.js')['loadConfig']>) => Promise<QuickServerHandle>
  verifyPublicEndpoint?: (origin: string, opts?: { timeoutMs?: number }) => Promise<PublicEndpointVerification>
  checkGateSession?: (origin: string, expectedSessionId: string) => Promise<boolean>
  isRoot?: () => boolean
  which?: (cmd: string) => string | null
  preflightRetries?: number
  preflightDelayMs?: number
  reconnectDelaysMs?: readonly number[]
  telemetryPollMs?: number
  now?: () => number
}

export interface QuickSessionConfig {
  provider: TunnelProviderId | string
  clientPreset?: ClientPresetId | string
  repos: readonly string[] | string
  githubToken: string
  redirectUri?: string
  fullAccess?: boolean
  experimentalWindows?: boolean
  customOrigin?: string
  origin?: string
  domain?: string
  port?: number
  credentialsFile?: string
  sshKey?: string
  ngrokToken?: string
  rebind?: boolean
  requireRebindOrigin?: boolean
  publicProbeOnly?: boolean
  baseDir?: string
  platform?: NodeJS.Platform
  onEvent?: (event: QuickSessionEvent) => void
  onStateChange?: (state: QuickSessionStateSnapshot) => void
  onSecretReady?: (secret: QuickSessionSecretReveal) => void | Promise<void>
  sessionHooks?: QuickSessionHooks
}

export interface ValidatedQuickSessionConfig {
  provider: TunnelProviderId
  stable: boolean
  client: ClientPreset
  repos: readonly string[]
  githubToken: string
  redirectUri: string
  fullAccess: boolean
  experimentalWindows: boolean
  platform: NodeJS.Platform
  platformPolicy: { allowPublicMacos: boolean; allowWindowsOAuth: boolean }
  explicitOrigin?: string
  port: number
  credentialsFile?: string
  sshKey?: string
  ngrokToken?: string
  rebind: boolean
  requireRebindOrigin: boolean
  baseDir: string
}

export interface QuickSessionOutcome {
  operationId: number
  reason: 'stopped' | 'origin-changed' | 'tunnel-exited' | 'error'
  stable: boolean
  origin: string | null
  clientId: string | null
  error?: Error
}

export interface QuickSessionHandle {
  readonly operationId: number
  readonly state: QuickSessionStateSnapshot
  readonly done: Promise<QuickSessionOutcome>
  stop: () => Promise<void>
  abort: () => Promise<void>
  revealSecret: () => Promise<string>
}

export interface QuickSessionControllerOptions {
  onEvent?: (event: QuickSessionEvent) => void
  onStateChange?: (state: QuickSessionStateSnapshot) => void
  onSecretReady?: (secret: QuickSessionSecretReveal) => void | Promise<void>
}

let globalOperationCounter = 0

export async function ensurePrivateDirectory(dir: string): Promise<void> {
  if (process.platform === 'win32') { ensureWindowsPrivateDirectory(dir); return }
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const info = await fs.lstat(dir)
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
    throw new CliError(`Quick Connect requires a private, user-owned directory: ${dir}`)
  }
}

export function quickBaseDirectory(platform: NodeJS.Platform = process.platform, home = os.homedir(), env: NodeJS.ProcessEnv = process.env): string {
  if (platform === 'win32') return path.win32.join(env.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local'), 'remote-coding-mcp', 'quick')
  if (platform === 'darwin') return path.posix.join(home, 'Library', 'Application Support', 'remote-coding-mcp', 'quick')
  return path.posix.join(home, '.local', 'share', 'remote-coding-mcp', 'quick')
}

export function quickPlatformPolicy(platform: NodeJS.Platform, fullAccess: boolean, experimentalWindows: boolean): { allowPublicMacos: boolean; allowWindowsOAuth: boolean } {
  if (!['linux', 'android', 'darwin', 'win32'].includes(platform)) throw new CliError('Quick Connect is not supported on this platform.')
  if (platform !== 'linux' && !fullAccess) throw new CliError('This platform requires explicit --full-access; no supported kernel sandbox is available.')
  if (platform === 'win32' && !experimentalWindows) throw new CliError('Native Windows Quick Connect requires --experimental-windows --full-access.', 'Use WSL2 for sandboxed mode.')
  if (experimentalWindows && platform !== 'win32') throw new CliError('--experimental-windows is only for native Windows.')
  // Running the public tunnel command with explicit full-access consent is the macOS opt-in.
  return { allowPublicMacos: platform === 'darwin', allowWindowsOAuth: platform === 'win32' }
}

export async function checkPrivateFile(filename: string): Promise<void> {
  if (process.platform === 'win32') { assertWindowsPrivateFile(filename); return }
  const info = await fs.lstat(filename)
  if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
    throw new CliError('Expected a private, user-owned regular file: ' + filename)
  }
}

export async function takeQuickLock(root: string): Promise<() => Promise<void>> {
  const filename = path.join(root, 'active.lock')
  try {
    const lock = await fs.open(filename, 'wx', 0o600)
    try { await lock.writeFile(String(process.pid) + '\n') } finally { await lock.close() }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new CliError('A Quick Connect session is active or was interrupted.', `Verify the previous process has stopped before removing ${filename}.`)
    }
    throw error
  }
  let released = false
  return async () => {
    if (released) return
    released = true
    await fs.unlink(filename).catch((err) => {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    })
  }
}

export async function issueQuickClient(registry: string, secretFile: string, redirect: string, label = 'Gemini'): Promise<string> {
  const existing = await listManualClients(registry)
  if (existing.length > 1) throw new CliError('Quick Connect registry is not a dedicated single-client registry.')
  if (!existing.length) return createManualClient(registry, label, redirect, secretFile)
  // Credential generation changes; previously issued access and refresh tokens cannot be reused.
  const id = existing[0].clientId
  await rotateManualClient(registry, id, redirect, secretFile)
  return id
}

interface QuickBinding {
  origin: string
  redirect: string
  file: string
  id: string
  policy?: string
}

export async function readQuickBinding(root: string, staged = false): Promise<QuickBinding | undefined> {
  const filename = path.join(root, staged ? 'binding.pending.json' : 'binding.json')
  try {
    await checkPrivateFile(filename)
    const stat = await fs.stat(filename)
    if (stat.size > 16384) throw new CliError('Quick Connect binding is invalid.')
    const raw = JSON.parse(await fs.readFile(filename, 'utf8')) as Partial<QuickBinding> | null
    if (!raw || typeof raw.origin !== 'string' || typeof raw.redirect !== 'string' || !validManualRedirect(raw.redirect) ||
        typeof raw.file !== 'string' || !/^client-[a-f0-9]{24}\.json$/.test(raw.file) ||
        typeof raw.id !== 'string' || !/^rcm_[a-f0-9]{24}$/.test(raw.id) || fixedHttpsOrigin(raw.origin) !== raw.origin ||
        (raw.policy !== undefined && !/^[a-f0-9]{64}$/.test(raw.policy))) throw new CliError('Quick Connect binding is invalid.')
    return raw as QuickBinding
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function bindingMatches(binding: QuickBinding, root: string, clients: Awaited<ReturnType<typeof listManualClients>>): Promise<boolean> {
  if (clients.length !== 1 || clients[0].clientId !== binding.id || clients[0].redirectUris[0] !== binding.redirect) return false
  const secret = await readSecretFromPrivateFile(path.join(root, binding.file), binding.id).catch(() => null)
  return secret !== null && createHash('sha256').update(secret).digest('base64url') === clients[0].clientSecretHash
}

export async function issueStableClient(root: string, registry: string, origin: string, redirect: string, rebind: boolean, label = 'Gemini', policy?: string) {
  const metadata = path.join(root, 'binding.json')
  const stage = path.join(root, 'binding.pending.json')
  let prior = await readQuickBinding(root)
  const clients = await listManualClients(registry)
  if (clients.length > 1) throw new CliError('Stable profile must have a dedicated single-client registry.')
  // Caller holds active.lock. Only recover a prepared generation if the OAuth
  // registry and private file prove that its credentials were actually committed.
  const staged = await readQuickBinding(root, true)
  if (staged) {
    if (await bindingMatches(staged, root, clients)) {
      await fs.rename(stage, metadata)
      if (prior && staged.file !== prior.file) await fs.unlink(path.join(root, prior.file)).catch(() => {})
      prior = staged
    } else if (!clients.length || (prior && await bindingMatches(prior, root, clients))) {
      if (staged.file !== prior?.file) await fs.unlink(path.join(root, staged.file)).catch(() => {})
      await fs.unlink(stage)
    } else {
      throw new CliError('Quick Connect has an incomplete credential change. Inspect the private profile before restarting.')
    }
  }
  if (prior && !rebind && (prior.origin !== origin || prior.redirect !== redirect)) {
    throw new CliError('The stable tunnel origin or callback changed; existing credentials were left untouched.', 'Run with --rebind only if you intend to reconnect your MCP client.')
  }
  if (prior && !rebind && prior.policy !== policy) {
    throw new CliError('The stable profile access policy changed or was not recorded. Existing credentials were left untouched.', 'Review the execution mode and allowed repositories, then explicitly rebind the OAuth client.')
  }
  if (prior && !rebind) {
    if (!(await bindingMatches(prior, root, clients))) throw new CliError('Stable credentials do not match the registry. Use --rebind to recover explicitly.')
    return { clientId: prior.id, secretFile: path.join(root, prior.file), reused: true }
  }
  if (!prior && clients.length && !rebind) throw new CliError('Stable binding metadata is missing. Use --rebind to recover explicitly.')
  const file = 'client-' + randomBytes(12).toString('hex') + '.json'
  const secretFile = path.join(root, file)
  const existingId = clients[0]?.clientId
  // New clients generate their ID in the registry. For a rotation, persist the
  // candidate binding first so an interrupted final rename can be recovered.
  if (existingId) await fs.writeFile(stage, JSON.stringify({ origin, redirect, file, id: existingId, policy }) + '\n', { mode: 0o600, flag: 'wx', flush: true })
  const clientId = await issueQuickClient(registry, secretFile, redirect, label)
  if (!existingId) await fs.writeFile(stage, JSON.stringify({ origin, redirect, file, id: clientId, policy }) + '\n', { mode: 0o600, flag: 'wx', flush: true })
  await fs.rename(stage, metadata)
  if (prior && prior.file !== file) await fs.unlink(path.join(root, prior.file)).catch(() => {})
  return { clientId, secretFile, reused: false }
}

export function resolveQuickProfileRoot(baseDir: string, clientId: ClientPresetId, provider: TunnelProviderId): string {
  let root = baseDir
  if (clientId !== 'gemini') {
    root = path.join(root, 'client-profiles', clientId)
  }
  if (provider !== 'auto' && provider !== 'cloudflare-quick') {
    root = path.join(root, 'providers', provider)
  }
  return root
}

export async function ensureQuickProfileDirectories(
  baseDir: string,
  clientId: ClientPresetId,
  provider: TunnelProviderId,
  platform: NodeJS.Platform = process.platform,
): Promise<string> {
  if (platform === 'win32') await ensurePrivateDirectory(path.dirname(baseDir))
  await ensurePrivateDirectory(baseDir)
  let root = baseDir
  if (clientId !== 'gemini') {
    const clients = path.join(root, 'client-profiles')
    await ensurePrivateDirectory(clients)
    root = path.join(clients, clientId)
    await ensurePrivateDirectory(root)
  }
  if (provider !== 'auto' && provider !== 'cloudflare-quick') {
    const providers = path.join(root, 'providers')
    await ensurePrivateDirectory(providers)
    root = path.join(providers, provider)
    await ensurePrivateDirectory(root)
  }
  return root
}

export function classifyTelemetryMilestone(
  value: string | null | undefined,
  sessionStartedMs: number,
): QuickSessionTelemetryMilestone {
  if (!value) return { timestamp: null, fresh: false, historic: false }
  const parsed = Date.parse(value)
  if (Number.isNaN(parsed)) return { timestamp: null, fresh: false, historic: false }
  const fresh = parsed >= sessionStartedMs
  return { timestamp: new Date(parsed).toISOString(), fresh, historic: !fresh }
}

export function evaluateQuickTelemetry(
  record: ClientConnectionTelemetry | null | undefined,
  sessionStartedMs: number,
  reusedBinding: boolean,
  telemetryWarning: string | null = null,
): QuickSessionTelemetryState {
  const oauthAuthorized = classifyTelemetryMilestone(record?.oauth_authorized_at, sessionStartedMs)
  const mcpInitialized = classifyTelemetryMilestone(record?.mcp_initialized_at, sessionStartedMs)
  const toolsListed = classifyTelemetryMilestone(record?.tools_listed_at, sessionStartedMs)
  const effectiveAuthorized = reusedBinding || oauthAuthorized.fresh
  const connected = effectiveAuthorized && mcpInitialized.fresh && toolsListed.fresh
  const freshHandshakeComplete = oauthAuthorized.fresh && mcpInitialized.fresh && toolsListed.fresh
  const hasHistoricActivity = oauthAuthorized.historic || mcpInitialized.historic || toolsListed.historic
  return {
    sessionStartedAt: new Date(sessionStartedMs).toISOString(),
    oauthAuthorized,
    mcpInitialized,
    toolsListed,
    connected,
    freshHandshakeComplete,
    hasHistoricActivity,
    lastSeenAt: record?.last_seen_at ?? null,
    lastProvider: record?.last_provider ?? null,
    lastClientName: record?.last_client_name ?? null,
    telemetryWarning,
  }
}

export function emptyQuickTelemetryState(): QuickSessionTelemetryState {
  return {
    sessionStartedAt: null,
    oauthAuthorized: { timestamp: null, fresh: false, historic: false },
    mcpInitialized: { timestamp: null, fresh: false, historic: false },
    toolsListed: { timestamp: null, fresh: false, historic: false },
    connected: false,
    freshHandshakeComplete: false,
    hasHistoricActivity: false,
    lastSeenAt: null,
    lastProvider: null,
    lastClientName: null,
    telemetryWarning: null,
  }
}

function emptyStateSnapshot(): QuickSessionStateSnapshot {
  return {
    operationId: 0,
    stage: 'idle',
    active: false,
    provider: null,
    requestedProvider: null,
    stable: false,
    clientPreset: null,
    clientLabel: null,
    origin: null,
    mcpUrl: null,
    redirectUri: null,
    clientId: null,
    reusedBinding: false,
    secretFile: null,
    gatePort: null,
    serverPort: null,
    repos: [],
    fullAccess: false,
    experimentalWindows: false,
    rebind: false,
    sessionStartedAt: null,
    preflight: null,
    telemetry: emptyQuickTelemetryState(),
    reconnectingAttempt: 0,
    error: null,
    updatedAt: new Date().toISOString(),
  }
}

function cloneSnapshot(snapshot: QuickSessionStateSnapshot): QuickSessionStateSnapshot {
  return {
    ...snapshot,
    repos: [...snapshot.repos],
    preflight: snapshot.preflight
      ? {
          ...snapshot.preflight,
          checks: snapshot.preflight.checks.map(check => ({ ...check })),
          nextSteps: [...snapshot.preflight.nextSteps],
        }
      : null,
    telemetry: {
      ...snapshot.telemetry,
      oauthAuthorized: { ...snapshot.telemetry.oauthAuthorized },
      mcpInitialized: { ...snapshot.telemetry.mcpInitialized },
      toolsListed: { ...snapshot.telemetry.toolsListed },
    },
    error: snapshot.error ? { ...snapshot.error } : null,
  }
}

function redactSecrets(text: string, secrets: readonly (string | undefined)[]): string {
  let result = text
  for (const secret of secrets) {
    if (secret && secret.length >= 4 && result.includes(secret)) {
      result = result.split(secret).join('[REDACTED]')
    }
  }
  return result
}

async function readSecretFromPrivateFile(secretFile: string, clientId: string): Promise<string> {
  if (process.platform === 'win32') assertWindowsPrivateFile(secretFile)
  const fd = await fs.open(secretFile, process.platform === 'win32' ? 'r' : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await fd.stat()
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16384 ||
        (process.platform !== 'win32' && (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0))) throw new CliError('Unsafe Quick Connect credential file.')
    const buffer = Buffer.alloc(16385)
    const { bytesRead } = await fd.read(buffer, 0, buffer.length, 0)
    if (bytesRead > 16384) throw new CliError('Quick Connect credential file is too large.')
    const parsed = JSON.parse(buffer.toString('utf8', 0, bytesRead)) as { client_id?: unknown; client_secret?: unknown }
    if (parsed.client_id !== clientId || typeof parsed.client_secret !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(parsed.client_secret)) {
      throw new CliError('Invalid Quick Connect credential file.')
    }
    return parsed.client_secret
  } finally { await fd.close() }
}

function observeSafely<T>(listener: ((value: T) => unknown) | undefined, value: T): void {
  try { void Promise.resolve(listener?.(value)).catch(() => {}) } catch { /* Observers do not own the session. */ }
}

export function validateQuickSessionConfig(config: QuickSessionConfig): ValidatedQuickSessionConfig {
  const isRootFn = config.sessionHooks?.isRoot ?? isRoot
  const whichFn = config.sessionHooks?.which ?? which
  if (isRootFn()) throw new CliError('Quick Connect must run as a regular user, never as root.')
  const platform = config.platform ?? process.platform
  const fullAccess = config.fullAccess === true
  const experimentalWindows = config.experimentalWindows === true
  const platformPolicy = quickPlatformPolicy(platform, fullAccess, experimentalWindows)
  if (!fullAccess && !whichFn('bwrap')) {
    throw new CliError('The default sandbox requires bubblewrap.', formatInstallHint('bwrap'))
  }
  const client = resolveClientPreset(config.clientPreset ?? 'gemini')
  const provider = parseTunnelProvider(config.provider)
  if (!availableTunnelProviders(platform).some(p => p.id === provider)) {
    throw new CliError('Provider not supported on this platform yet.', 'Choose a supported provider or a custom endpoint.')
  }
  const stable = stableProvider(provider)
  const rebind = Boolean(config.rebind)
  if (rebind && !stable) throw new CliError('--rebind is only used with stable tunnel profiles.')

  const rawDomain = config.domain?.trim()
  const domainOrigin = rawDomain
    ? (rawDomain.startsWith('https://') || rawDomain.startsWith('http://') ? rawDomain : `https://${rawDomain}`)
    : undefined
  const rawOrigin = config.customOrigin ?? config.origin ?? domainOrigin
  const explicitOrigin = rawOrigin ? fixedHttpsOrigin(rawOrigin) : undefined

  const port = config.port ?? 0
  if (!Number.isInteger(port) || (port !== 0 && (port < 1024 || port > 65535))) {
    throw new CliError('Gate port must be 1024–65535.')
  }
  if (provider === 'custom' && (!port || !explicitOrigin)) {
    throw new CliError('Custom endpoint needs --origin and --port.')
  }
  if (provider === 'cloudflare-named' && (!explicitOrigin || !config.credentialsFile || !path.isAbsolute(config.credentialsFile))) {
    throw new CliError('Named Tunnel requires --origin HTTPS_URL --credentials-file ABS_PATH.')
  }
  if (provider === 'tunnl-stable' && (!config.sshKey || !path.isAbsolute(config.sshKey))) {
    throw new CliError('Stable Tunnl.gg requires an absolute --ssh-key path linked to your account.')
  }
  if (provider === 'ngrok' && (!config.ngrokToken || /\s/.test(config.ngrokToken))) {
    throw new CliError('ngrok agent authtoken required.')
  }

  const rawRepos = typeof config.repos === 'string' ? config.repos : config.repos.join(',')
  const repos = validateAllowedRepos(rawRepos)
  if (!config.githubToken || /\s/.test(config.githubToken)) {
    throw new CliError('GitHub credential required.', 'Run gh auth login or pass --github-token-file.')
  }
  const redirectUri = config.redirectUri ?? client.redirectUri
  if (!validManualRedirect(redirectUri)) {
    throw new CliError('Invalid OAuth callback URI.')
  }

  return {
    provider,
    stable,
    client,
    repos,
    githubToken: config.githubToken,
    redirectUri,
    fullAccess,
    experimentalWindows,
    platform,
    platformPolicy,
    explicitOrigin,
    port,
    credentialsFile: config.credentialsFile,
    sshKey: config.sshKey,
    ngrokToken: config.ngrokToken,
    rebind,
    requireRebindOrigin: config.requireRebindOrigin === true,
    baseDir: config.baseDir ?? quickBaseDirectory(platform),
  }
}

export class QuickSessionController {
  private state: QuickSessionStateSnapshot = emptyStateSnapshot()
  private readonly eventListeners = new Set<(event: QuickSessionEvent) => void>()
  private readonly stateListeners = new Set<(state: QuickSessionStateSnapshot) => void>()
  private readonly defaultSecretCallback?: (secret: QuickSessionSecretReveal) => void | Promise<void>
  private activeAbort: AbortController | null = null
  private activeCleanup: Promise<void> | null = null
  private activeOperationId = 0
  private closeAdmission?: () => void

  constructor(options: QuickSessionControllerOptions = {}) {
    if (options.onEvent) this.eventListeners.add(options.onEvent)
    if (options.onStateChange) this.stateListeners.add(options.onStateChange)
    this.defaultSecretCallback = options.onSecretReady
  }

  get operationId(): number {
    return this.state.operationId
  }

  get running(): boolean {
    return this.activeAbort !== null
  }

  getState(): QuickSessionStateSnapshot {
    return cloneSnapshot(this.state)
  }

  subscribe(listener: (event: QuickSessionEvent) => void): () => void {
    this.eventListeners.add(listener)
    return () => { this.eventListeners.delete(listener) }
  }

  subscribeState(listener: (state: QuickSessionStateSnapshot) => void): () => void {
    this.stateListeners.add(listener)
    return () => { this.stateListeners.delete(listener) }
  }

  abort(): Promise<void> {
    if (this.activeAbort && !this.activeAbort.signal.aborted) {
      try { this.closeAdmission?.() } finally { this.activeAbort.abort() }
    }
    return this.activeCleanup ?? Promise.resolve()
  }

  stop(): Promise<void> {
    return this.abort()
  }

  async run(config: QuickSessionConfig): Promise<QuickSessionOutcome> {
    const previousOperation = this.operationId
    let handle: QuickSessionHandle
    try {
      handle = await this.start(config)
    } catch (error) {
      if (this.operationId !== previousOperation && this.state.stage === 'stopped' && this.state.error === null) {
        return {
          operationId: this.state.operationId,
          reason: 'stopped',
          stable: this.state.stable,
          origin: this.state.origin,
          clientId: this.state.clientId,
        }
      }
      throw error
    }
    return handle.done
  }

  async start(config: QuickSessionConfig): Promise<QuickSessionHandle> {
    if (this.activeAbort !== null) {
      throw new CliError('A Quick Connect session is already running in this controller.')
    }

    const validated = validateQuickSessionConfig(config)
    const hooks = config.sessionHooks ?? {}
    const nowFn = hooks.now ?? (() => Date.now())
    const opId = ++globalOperationCounter
    const abort = new AbortController()
    this.activeAbort = abort
    this.activeOperationId = opId

    const secretsToRedact: (string | undefined)[] = [
      validated.githubToken,
      validated.ngrokToken,
      process.env.OAUTH_ADMIN_PASSWORD,
    ]
    const sanitize = (text: string) => redactSecrets(text, secretsToRedact)

    const notifyEvent = (
      type: QuickSessionEventType,
      level: 'info' | 'warn' | 'error',
      message: string,
      extra: Partial<Pick<QuickSessionEvent, 'provider' | 'verification' | 'telemetry' | 'hint'>> = {},
    ) => {
      const event: QuickSessionEvent = {
        operationId: opId,
        type,
        stage: this.state.stage,
        timestamp: new Date(nowFn()).toISOString(),
        level,
        message: sanitize(message),
        ...extra,
        ...(extra.hint ? { hint: sanitize(extra.hint) } : {}),
      }
      observeSafely(config.onEvent, event)
      for (const listener of this.eventListeners) observeSafely(listener, event)
    }

    const updateState = (patch: Partial<QuickSessionStateSnapshot>) => {
      this.state = {
        ...this.state,
        ...patch,
        updatedAt: new Date(nowFn()).toISOString(),
      }
      const snapshot = cloneSnapshot(this.state)
      observeSafely(config.onStateChange, snapshot)
      for (const listener of this.stateListeners) observeSafely(listener, snapshot)
    }

    let resolveCleanup!: () => void
    const cleanupPromise = new Promise<void>(resolve => { resolveCleanup = resolve })
    this.activeCleanup = cleanupPromise

    const stopOwnedOperation = () => this.activeOperationId === opId ? this.abort() : Promise.resolve()
    let release: (() => Promise<void>) | undefined
    let tunnel: QuickTunnel | undefined
    let gate: QuickGateHandle | undefined
    let server: QuickServerHandle | undefined
    let sessionDir: string | undefined
    let cleanedUp = false

    const cleanupResources = async () => {
      if (cleanedUp) return
      cleanedUp = true
      let failure: unknown
      for (const action of [
        () => gate?.setTarget(null), () => gate?.close(), () => tunnel?.close(), () => server?.close(),
        () => sessionDir ? fs.rm(sessionDir, { recursive: true, force: true }) : undefined,
      ]) {
        try { await action() } catch (error) { failure ??= error }
      }
      if (failure) throw failure
      await release?.()
    }

    const finalizeOperation = () => {
      if (this.activeOperationId === opId) {
        this.closeAdmission = undefined
        this.activeAbort = null
        this.activeCleanup = null
      }
      resolveCleanup()
    }

    updateState({
      ...emptyStateSnapshot(),
      operationId: opId,
      stage: 'starting-gate',
      active: true,
      requestedProvider: validated.provider,
      provider: validated.provider === 'auto' ? null : validated.provider,
      stable: validated.stable,
      clientPreset: validated.client.id,
      clientLabel: validated.client.label,
      redirectUri: validated.redirectUri,
      repos: [...validated.repos],
      fullAccess: validated.fullAccess,
      experimentalWindows: validated.experimentalWindows,
      rebind: validated.rebind,
      error: null,
    })

    try {
      const root = await ensureQuickProfileDirectories(validated.baseDir, validated.client.id, validated.provider, validated.platform)
      const layout = resolveLayout({ prefix: path.join(root, 'app'), etc: path.join(root, 'etc'), varRoot: path.join(root, 'var') }, {})
      release = await takeQuickLock(root)
      if (abort.signal.aborted) throw new CliError('Quick Connect cancelled.')

      for (const dir of [layout.etc, layout.varRoot, layout.dataDir, layout.workspaceDir, layout.clientsDir]) {
        await ensurePrivateDirectory(dir)
      }
      // Never follow a stale credential/policy symlink on restart.
      try { await checkPrivateFile(path.join(root, 'repos.txt')) } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      }
      sessionDir = await fs.mkdtemp(path.join(root, 'session-'))
      if (process.platform === 'win32') assertWindowsPrivatePaths([sessionDir])
      let secretFile = path.join(sessionDir, 'client.json')

      const { loadConfig, assertSafeStartup } = await import('../config.js')
      const serverConfig = loadConfig({
        host: '127.0.0.1', port: 0, publicBaseUrl: 'https://pending.trycloudflare.com',
        deploymentProfile: 'isolated', authMode: 'oauth21',
        execBackend: validated.fullAccess ? 'local' : 'sandbox', allowUnsandboxedExec: validated.fullAccess,
        ...validated.platformPolicy,
        dataDir: layout.dataDir, workspaceDir: layout.workspaceDir,
        oauthClientRegistry: layout.clientsDir, oauthAdminPassword: '', oauthRedirectUri: '', bearerToken: '',
        allowedRepos: [...validated.repos], githubToken: validated.githubToken, githubApiBaseUrl: 'https://api.github.com',
        allowProtectedBranchPush: false, modelBrokerSocket: '', workerIdentity: undefined, agentDsh: undefined,
        runtimeProvider: 'native', runtimeToolMode: 'compatible', runtimeInstallPath: '',
        runtimeInstallPaths: {}, enabledRuntimeProviders: ['native'], workspaceSharing: 'explicit',
      })
      assertSafeStartup(serverConfig)

      notifyEvent('starting-gate', 'info', 'Starting local loopback gate...')
      const startGateFn = hooks.startQuickGate ?? startQuickGate
      gate = await startGateFn(validated.port)
      this.closeAdmission = () => gate?.setTarget(null)
      updateState({ gatePort: gate.port })
      if (abort.signal.aborted) throw new CliError('Quick Connect cancelled.')

      const startProviderFn = hooks.startProvider ?? startProvider
      const startTunnelFor = (id: TunnelProviderId) => startProviderFn({
        id,
        port: gate!.port,
        sessionDir: sessionDir!,
        signal: abort.signal,
        sshKey: validated.sshKey,
        ngrokToken: validated.ngrokToken,
        origin: validated.explicitOrigin,
        credentialsFile: validated.credentialsFile,
      })

      updateState({ stage: 'starting-tunnel' })
      let activeProvider: TunnelProviderId = validated.provider
      let origin = ''
      const candidates = validated.provider === 'auto' ? automaticTunnelOrder(validated.platform) : [validated.provider]
      for (const candidate of candidates) {
        if (abort.signal.aborted) throw new CliError('Quick Connect cancelled.')
        notifyEvent('starting-tunnel', 'info', `Starting ${candidate}...`, { provider: candidate })
        try {
          tunnel = await startTunnelFor(candidate)
          origin = await tunnel.origin
          activeProvider = candidate
          break
        } catch (error) {
          await tunnel?.close()
          tunnel = undefined
          if (validated.provider !== 'auto') throw error
          notifyEvent('starting-tunnel', 'warn', `${candidate} unavailable; trying next temporary provider.`, { provider: candidate })
        }
      }
      if (!tunnel || !origin) throw new CliError('No temporary tunnel could be allocated.', tunnelInstallHint('auto'))
      if (abort.signal.aborted) throw new CliError('Quick Connect cancelled.')
      if (validated.explicitOrigin && validated.explicitOrigin !== origin) {
        throw new CliError('Provider did not return the expected --origin; refusing to bind credentials.')
      }

      let tunnelExited = false
      const observe = (current: QuickTunnel) => {
        void current.exited.then(() => {
          if (tunnel === current) {
            tunnelExited = true
            gate?.setTarget(null)
          }
        })
      }
      observe(tunnel)

      const startServerFn = hooks.startServer ?? (async (cfg) => {
        const { startRemoteCodingServer } = await import('../server.js')
        return startRemoteCodingServer(cfg)
      })
      server = await startServerFn({ ...serverConfig, publicBaseUrl: origin })
      if (abort.signal.aborted) throw new CliError('Quick Connect cancelled.')
      if (tunnelExited) throw new CliError('Quick Tunnel exited during startup.')
      gate.setTarget(server.port, { discoveryOnly: true })

      updateState({
        stage: 'preflight',
        provider: activeProvider,
        origin,
        mcpUrl: `${origin}/mcp`,
        serverPort: server.port,
      })

      const probeRequest: typeof httpRequest = (url, opts) => httpRequest(url, { ...opts, publicHttpsOnly: config.publicProbeOnly === true, signal: abort.signal })
      const verifyFn = hooks.verifyPublicEndpoint ?? ((targetOrigin, opts) => verifyPublicEndpoint(targetOrigin, { ...opts, httpRequestFn: probeRequest }))
      const checkGateSessionFn = hooks.checkGateSession ?? (async (targetOrigin: string, expectedSessionId: string) => {
        const response = await probeRequest(targetOrigin + '/healthz', { timeoutMs: 2500, redirects: 0, maxBytes: 64 * 1024 }).catch(() => null)
        return response?.headers['x-rcm-quick-session'] === expectedSessionId
      })
      const check = async () => {
        const verification = await verifyFn(origin, { timeoutMs: 2500 })
        const ours = await checkGateSessionFn(origin, gate!.sessionId)
        return { verification, ours }
      }

      const preflightRetries = hooks.preflightRetries ?? 3
      const preflightDelayMs = hooks.preflightDelayMs ?? 1200
      let { verification, ours } = await check()
      for (let attempt = 0; attempt < preflightRetries && (!verification.ok || !ours) && !abort.signal.aborted; attempt++) {
        try { await delay(preflightDelayMs, undefined, { signal: abort.signal }) } catch { break }
        if (!abort.signal.aborted) ({ verification, ours } = await check())
      }
      if (abort.signal.aborted) throw new CliError('Quick Connect cancelled.')
      updateState({ preflight: verification })
      notifyEvent(
        'preflight',
        verification.ok && ours ? 'info' : 'error',
        verification.summary,
        { provider: activeProvider, verification },
      )
      if (tunnelExited) throw new CliError('Quick Tunnel exited during verification.')
      if (!verification.ok || !ours) {
        throw new CliError('Tunnel did not pass public OAuth preflight or points to another instance.')
      }

      const sessionStarted = nowFn()
      const policy = createHash('sha256').update(JSON.stringify([
        validated.fullAccess, [...new Set(validated.repos.map(repo => repo.toLowerCase()))].sort(),
        createHash('sha256').update(validated.githubToken).digest('hex'),
      ])).digest('hex')
      if (validated.stable && validated.rebind && validated.requireRebindOrigin && !validated.explicitOrigin) {
        const previous = await readQuickBinding(root)
        if (previous && previous.origin !== origin) throw new CliError('Confirm the exact new HTTPS origin before rebinding.')
      }
      if (abort.signal.aborted || tunnelExited) throw new CliError('Quick Connect stopped before client setup.')
      const binding = validated.stable
        ? await issueStableClient(root, layout.clientsDir, origin, validated.redirectUri, validated.rebind, validated.client.label, policy)
        : { clientId: await issueQuickClient(layout.clientsDir, secretFile, validated.redirectUri, validated.client.label), secretFile, reused: false }
      const { clientId } = binding
      secretFile = binding.secretFile
      // Repository history is a convenience default, not the authority for OAuth reuse.
      await fs.writeFile(path.join(root, 'repos.txt'), validated.repos.join(',') + '\n', { mode: 0o600 }).catch(() => {})

      // Register the issued client_secret for defense-in-depth redaction in any error/event strings.
      const issuedSecret = await readSecretFromPrivateFile(secretFile, clientId).catch(() => undefined)
      if (issuedSecret) secretsToRedact.push(issuedSecret)

      if (abort.signal.aborted) throw new CliError('Quick Connect cancelled.')
      if (tunnelExited) throw new CliError('Quick Tunnel exited during client setup.')
      gate.setTarget(server.port)

      updateState({
        stage: 'ready',
        clientId,
        reusedBinding: binding.reused,
        secretFile,
        sessionStartedAt: new Date(sessionStarted).toISOString(),
        telemetry: evaluateQuickTelemetry(null, sessionStarted, binding.reused),
        reconnectingAttempt: 0,
      })
      notifyEvent('ready', 'info', `Quick Connect ready at ${origin}/mcp`, { provider: activeProvider, verification })

      const revealSecret = async () => {
        const canReveal = () => this.activeOperationId === opId && this.state.stage === 'ready' && !abort.signal.aborted && !tunnelExited
        if (!canReveal()) throw new CliError('The Quick Connect credential is not available in this session.')
        const secret = await readSecretFromPrivateFile(secretFile, clientId)
        if (!canReveal()) throw new CliError('The Quick Connect credential is no longer available.')
        return secret
      }
      const secretPayload: QuickSessionSecretReveal = {
        operationId: opId,
        clientId,
        secretFile,
        reused: binding.reused,
        stable: validated.stable,
        readClientSecret: revealSecret,
      }

      const cancelled = new Promise<'cancelled'>(resolve => {
        abort.signal.addEventListener('abort', () => resolve('cancelled'), { once: true })
        if (abort.signal.aborted) resolve('cancelled')
      })

      const reconnectDelaysMs = hooks.reconnectDelaysMs ?? [1500, 3000, 6000]
      const telemetryPollMs = hooks.telemetryPollMs ?? 1500
      const activeServer = server

      const sessionDone = (async (): Promise<'cancelled' | 'origin-changed' | 'tunnel-exited'> => {
        while (!abort.signal.aborted) {
          const ended = await Promise.race([cancelled, tunnel!.exited.then(() => 'tunnel-exited' as const)])
          if (ended === 'cancelled' || !validated.stable) return ended
          gate!.setTarget(null)
          let recovered = false
          for (let index = 0; index < reconnectDelaysMs.length; index++) {
            const ms = reconnectDelaysMs[index]!
            if (abort.signal.aborted) return 'cancelled'
            updateState({ stage: 'reconnecting', reconnectingAttempt: index + 1 })
            notifyEvent('reconnecting', 'warn', `Stable tunnel disconnected; reconnecting (attempt ${index + 1}/${reconnectDelaysMs.length})...`, { provider: activeProvider })
            try { await delay(ms, undefined, { signal: abort.signal }) } catch { return 'cancelled' }
            try {
              tunnel = await startTunnelFor(activeProvider)
              tunnelExited = false
              observe(tunnel)
              const next = await tunnel.origin
              if (next !== origin) {
                await tunnel.close()
                notifyEvent('reconnecting', 'warn', 'Provider returned a different origin. Refusing to change the live OAuth issuer.', { provider: activeProvider })
                return 'origin-changed'
              }
              if (abort.signal.aborted || tunnelExited) throw new Error('Tunnel exited')
              gate!.setTarget(activeServer.port, { discoveryOnly: true })
              const result = await check()
              if (abort.signal.aborted || !result.verification.ok || !result.ours || tunnelExited) throw new Error('Reconnect verification failed')
              gate!.setTarget(activeServer.port)
              updateState({ stage: 'ready', reconnectingAttempt: 0, preflight: result.verification })
              notifyEvent('ready', 'info', 'Stable tunnel reconnected at the existing URL.', { provider: activeProvider, verification: result.verification })
              recovered = true
              break
            } catch {
              gate!.setTarget(null)
              await tunnel?.close()
            }
          }
          if (!recovered) return 'tunnel-exited'
        }
        return 'cancelled'
      })()

      const telemetryAbort = new AbortController()
      const watch = (async () => {
        let prevSerialized = JSON.stringify(this.state.telemetry)
        while (!telemetryAbort.signal.aborted) {
          const record = await activeServer.telemetry.getClientStatus(clientId)
          const nextTelemetry = evaluateQuickTelemetry(record, sessionStarted, binding.reused, null)
          const serialized = JSON.stringify(nextTelemetry)
          if (serialized !== prevSerialized) {
            prevSerialized = serialized
            updateState({ telemetry: nextTelemetry })
            notifyEvent(
              'telemetry',
              'info',
              nextTelemetry.connected
                ? 'Connected! Keep this session running.'
                : 'Connection telemetry updated.',
              { provider: activeProvider, telemetry: nextTelemetry },
            )
          }
          try { await delay(telemetryPollMs, undefined, { signal: telemetryAbort.signal }) } catch { return }
        }
      })().catch(() => {
        const warning = 'Could not read connection telemetry; the service is still running.'
        const nextTelemetry = { ...this.state.telemetry, telemetryWarning: warning }
        updateState({ telemetry: nextTelemetry })
        notifyEvent('telemetry', 'warn', warning, { provider: activeProvider, telemetry: nextTelemetry })
      })

      const done = (async (): Promise<QuickSessionOutcome> => {
        let ended: 'cancelled' | 'origin-changed' | 'tunnel-exited' = 'cancelled'
        try {
          try {
            ended = await sessionDone
          } finally {
            telemetryAbort.abort()
            await watch
            updateState({ stage: 'stopping' })
            notifyEvent('stopping', 'info', 'Stopping Quick Connect session...', { provider: activeProvider })
            await cleanupResources()
          }
          if (ended === 'origin-changed') {
            const err = new CliError('Stable origin changed. Restart with --rebind only after verifying the new URL.')
            updateState({ stage: 'error', active: false, error: { message: sanitize(err.message), hint: err.hint ? sanitize(err.hint) : undefined } })
            notifyEvent('error', 'error', err.message, { provider: activeProvider, hint: err.hint })
            return { operationId: opId, reason: 'origin-changed', stable: validated.stable, origin, clientId, error: err }
          }
          if (ended === 'tunnel-exited') {
            const err = new CliError(validated.stable
              ? 'Stable tunnel disconnected and reconnect attempts failed. Restart the same provider; credentials are retained.'
              : 'Temporary tunnel disconnected. Restart and reconnect using the new address.')
            updateState({ stage: 'error', active: false, error: { message: sanitize(err.message), hint: err.hint ? sanitize(err.hint) : undefined } })
            notifyEvent('error', 'error', err.message, { provider: activeProvider, hint: err.hint })
            return { operationId: opId, reason: 'tunnel-exited', stable: validated.stable, origin, clientId, error: err }
          }
          updateState({ stage: 'stopped', active: false, error: null })
          notifyEvent('stopped', 'info', 'Quick Connect session stopped.', { provider: activeProvider })
          return { operationId: opId, reason: 'stopped', stable: validated.stable, origin, clientId }
        } catch (error) {
          const message = 'Quick Connect cleanup encountered an error.'
          updateState({ stage: 'error', active: false, error: { message } })
          notifyEvent('error', 'error', message)
          return { operationId: opId, reason: 'error', stable: validated.stable, origin, clientId, error: new CliError(message) }
        } finally {
          finalizeOperation()
        }
      })()

      observeSafely(config.onSecretReady, secretPayload)
      observeSafely(this.defaultSecretCallback, secretPayload)
      return {
        operationId: opId,
        state: this.getState(),
        done,
        stop: stopOwnedOperation,
        abort: stopOwnedOperation,
        revealSecret,
      }
    } catch (error) {
      try {
        updateState({ stage: 'stopping' })
        const cleanupFailed = await cleanupResources().then(() => false, () => true)
        if (cleanupFailed) {
          const message = 'Quick Connect cleanup encountered an error.'
          updateState({ stage: 'error', active: false, error: { message } })
          notifyEvent('error', 'error', message)
        } else if (abort.signal.aborted) {
          updateState({ stage: 'stopped', active: false, error: null })
          notifyEvent('stopped', 'info', 'Quick Connect session cancelled.')
        } else {
          const message = sanitize(errorMessage(error))
          const hint = error instanceof CliError && error.hint ? sanitize(error.hint) : undefined
          updateState({ stage: 'error', active: false, error: { message, ...(hint ? { hint } : {}) } })
          notifyEvent('error', 'error', message, hint ? { hint } : {})
        }
      } finally {
        finalizeOperation()
      }
      throw error
    }
  }
}
