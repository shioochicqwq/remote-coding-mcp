import crypto from 'node:crypto'
import path from 'node:path'
import { validManualRedirect } from '../auth/client-registry.js'
import { isHandshakeComplete, readConnectionTelemetryFile, type ClientConnectionTelemetry } from '../auth/connection-telemetry.js'
import type { RuntimeProviderId } from '../runtime/provider.js'
import { booleanFlag, parseFlags, stringFlag, unknownPositionals } from './args.js'
import {
  CLIENT_PRESETS,
  resolveClientPreset,
  type ClientPresetId,
  createClient,
  findClientSecret,
  listRegisteredClients,
  readClientSecretValue,
  rotateRegisteredClient,
  type RegisteredClientInfo,
} from './client.js'
import { LAYOUT_FLAGS, layoutFromFlags } from './flags.js'
import { renderEndpointVerification, verifyPublicEndpoint, type PublicEndpointVerification } from './https-setup.js'
import type { Layout } from './layout.js'
import { isInteractiveTerminal, type PromptReadable } from './prompts.js'
import { resolveEnabledRuntimeProviders } from './runtime.js'
import { fetchHealth, isLoopbackHostname, loadServerEnv, validatePublicUrl } from './serverenv.js'
import {
  CliError,
  Prompter,
  createOutput,
  httpRequest,
  type Output,
} from './util.js'

const VALID_RUNTIMES: readonly RuntimeProviderId[] = ['native', 'pi', 'codex', 'dsh']

export function connectHelp(): string {
  return [
    'Usage: rcm connect [options]',
    '',
    'Register or reuse an OAuth client and display connection details.',
    'Defaults to Gemini App; idempotent when a Gemini client is already registered.',
    '',
    'Options:',
    '  --client <preset>    gemini (default), chatgpt, claude, cursor, codex',
    '  --check              read-only endpoint check; never registers or rotates credentials',
    '  --runtime <provider>  target a specific enabled runtime endpoint (native|pi|codex|dsh)',
    '  --rotate              rotate the selected client secret in place (requires reconnecting)',
    '  --client-id ID        select a specific registered client',
    '  --redirect-uri URI    override the selected OAuth callback URI',
    '  --out FILE            absolute path for the 0600 private credential file',
    '  --verify              verify the configured origin and selected MCP route before waiting',
    '  --no-wait             skip live connection confirmation polling after printing details',
    '  --yes                 confirm credential rotation without prompting',
    '  --json                machine-readable output (never includes client_secret)',
  ].join('\n')
}

export type ConnectGeminiStatus = 'created' | 'reused' | 'rotated' | 'existing-secret-missing'

export interface ConnectGeminiResult {
  status: ConnectGeminiStatus
  clientPreset?: ClientPresetId
  clientId: string
  clientName: string
  redirectUri: string
  mcpUrl: string
  runtime: RuntimeProviderId | null
  enabledRuntimes: RuntimeProviderId[]
  secretFile: string | null
  /** In-memory secret for direct interactive TTY display only; NEVER logged or emitted in default JSON. */
  clientSecret: string | null
  serviceHealthy: boolean
  endpointConfigured: boolean
  endpointVerification?: PublicEndpointVerification
}

export interface ConnectGeminiOptions {
  layout: Layout
  output: Output
  runtime?: string
  clientPreset?: string
  rotate?: boolean
  clientId?: string
  redirectUri?: string
  outFile?: string
  verifyEndpoint?: boolean
  assumeYes?: boolean
  prompter?: Pick<Prompter, 'askYesNo'>
  verifyPublicEndpointFn?: typeof verifyPublicEndpoint
  fetchHealthFn?: typeof fetchHealth
}

export function isGeminiClient(client: Pick<RegisteredClientInfo, 'clientName' | 'redirectUri'>): boolean {
  return client.clientName.trim().toLowerCase() === 'gemini' || client.redirectUri === CLIENT_PRESETS.gemini.redirectUri
}

export function findExistingGeminiClient(clients: readonly RegisteredClientInfo[]): RegisteredClientInfo | null {
  const candidates = clients.filter(isGeminiClient)
  return candidates.length === 1 ? candidates[0]! : null
}

function parseRuntimeOption(raw: string | undefined): RuntimeProviderId | null {
  if (raw === undefined) return null
  const normalized = raw.trim().toLowerCase()
  if (VALID_RUNTIMES.includes(normalized as RuntimeProviderId)) {
    return normalized as RuntimeProviderId
  }
  throw new CliError(
    `Unknown runtime "${raw}".`,
    `Supported runtimes: ${VALID_RUNTIMES.join(', ')}.`,
  )
}

function newSecretPath(layout: Layout, preferred?: string, preset = 'gemini'): string {
  return preferred ?? path.join(layout.clientSecretsDir, `${preset}-${crypto.randomBytes(12).toString('hex')}.json`)
}

/**
 * Shared Gemini connection business logic used by `rcm connect`, `rcm setup [5/5]`, and `rcm config`.
 * - Validates `--runtime` against actually enabled runtimes.
 * - Reuses an existing Gemini OAuth client idempotently (never creates duplicates by default).
 * - Never pretends to export a missing/unrecoverable secret; offers confirmed rotation instead.
 */
export async function connectGemini(options: ConnectGeminiOptions): Promise<ConnectGeminiResult> {
  const { layout, output } = options
  const preset = resolveClientPreset(options.clientPreset ?? 'gemini')
  const env = loadServerEnv(layout)
  const enabledRuntimes = resolveEnabledRuntimeProviders(env.values)
  const requestedRuntime = parseRuntimeOption(options.runtime)

  if (requestedRuntime && !enabledRuntimes.includes(requestedRuntime)) {
    throw new CliError(
      `Runtime "${requestedRuntime}" is not enabled in the current configuration (enabled: ${enabledRuntimes.join(', ')}).`,
      `Enable it first with "rcm runtime enable ${requestedRuntime}" (or "rcm config" -> Coding runtimes), then re-run "rcm connect --runtime ${requestedRuntime}".`,
    )
  }

  if (options.outFile !== undefined && !path.isAbsolute(options.outFile)) {
    throw new CliError('--out must be an absolute path.')
  }
  const candidates = (await listRegisteredClients(layout)).filter(client => preset.id === 'gemini'
    ? isGeminiClient(client)
    : client.clientName.trim().toLowerCase() === preset.label.toLowerCase() || client.redirectUri === preset.redirectUri)
  if (!options.clientId && candidates.length > 1) {
    throw new CliError(`Multiple ${preset.label} OAuth clients are registered.`, 'Pass the intended --client-id from "rcm client list".')
  }
  const existing = options.clientId ? candidates.find(client => client.clientId === options.clientId) : candidates[0]
  if (!existing && (options.clientId || options.rotate)) {
    throw new CliError(`No matching ${preset.label} OAuth client to reuse or rotate.`, `Run "rcm client list", or "rcm connect --client ${preset.id}" to register a fresh client.`)
  }
  const redirectUri = options.redirectUri ?? existing?.redirectUri ?? preset.redirectUri
  if (!validManualRedirect(redirectUri)) {
    throw new CliError('Invalid redirect URI.', 'Use an exact HTTPS or explicit-port HTTP loopback callback.')
  }
  if (existing && redirectUri !== existing.redirectUri && !options.rotate) {
    throw new CliError('Changing the registered redirect URI requires --rotate.', 'Use the exact callback displayed by the client.')
  }

  const endpointConfigured = Boolean(env.publicBaseUrl)
  const base = validatePublicUrl(env.publicBaseUrl || `http://127.0.0.1:${env.port}`)
  const mcpUrl = requestedRuntime ? `${base}/mcp/${requestedRuntime}` : `${base}/mcp`

  const healthCheck = await (options.fetchHealthFn ?? fetchHealth)(env.port, 2_000)
  const serviceHealthy = healthCheck.status === 200 && healthCheck.health?.ok === true && healthCheck.health?.service === 'remote-coding-mcp'

  let endpointVerification: PublicEndpointVerification | undefined
  if (options.verifyEndpoint && endpointConfigured) {
    endpointVerification = await (options.verifyPublicEndpointFn ?? verifyPublicEndpoint)(base, { runtime: requestedRuntime })
  }

  let status: ConnectGeminiStatus
  let clientId: string
  let clientName: string
  let secretFile: string | null
  let clientSecret: string | null = null

  if (existing) {
    clientId = existing.clientId
    clientName = existing.clientName
    if (options.rotate) {
      const confirmed = options.assumeYes || (await options.prompter?.askYesNo(
        `Rotate credentials for ${clientId}? Existing OAuth sessions will expire immediately; workspaces stay attached to this ID.`,
        false,
      ))
      if (!confirmed) throw new CliError('Credential rotation was not confirmed.', 'Use --rotate --yes only if you are ready to reconnect.')
      secretFile = newSecretPath(layout, options.outFile, preset.id)
      await rotateRegisteredClient(layout, clientId, redirectUri, secretFile)
      clientSecret = readClientSecretValue(secretFile, clientId)
      status = 'rotated'
    } else {
      secretFile = await findClientSecret(layout, clientId, options.outFile ? [options.outFile] : [])
      clientSecret = secretFile ? readClientSecretValue(secretFile, clientId) : null
      status = secretFile ? 'reused' : 'existing-secret-missing'
    }
  } else {
    const created = await createClient({
      layout, name: preset.label, redirectUri,
      outFile: newSecretPath(layout, options.outFile, preset.id), output,
    })
    status = 'created'
    clientId = created.clientId
    clientName = created.clientName
    secretFile = created.secretFile
    clientSecret = created.secret
  }

  return {
    status,
    clientPreset: preset.id,
    clientId,
    clientName,
    redirectUri,
    mcpUrl,
    runtime: requestedRuntime,
    enabledRuntimes,
    secretFile,
    clientSecret,
    serviceHealthy,
    endpointConfigured,
    ...(endpointVerification ? { endpointVerification } : {}),
  }
}

export function renderConnectSummary(
  result: ConnectGeminiResult,
  output: Output,
  options: { interactive?: boolean } = {},
): void {
  const label = CLIENT_PRESETS[result.clientPreset ?? 'gemini'].label
  const clientFlag = result.clientPreset && result.clientPreset !== 'gemini' ? ` --client ${result.clientPreset}` : ''
  const showSecretDirectly = (options.interactive ?? isInteractiveTerminal()) && !output.json && Boolean(result.clientSecret)

  if (result.status === 'created') {
    output.line(`✓ Registered ${label} OAuth client (${result.clientId})`)
  } else if (result.status === 'rotated') {
    output.line(`✓ Rotated the secret for ${label} OAuth client (${result.clientId}); reconnect with the new secret.`)
  } else if (result.status === 'reused') {
    output.line(`✓ Reusing existing ${label} OAuth client (${result.clientId})`)
  } else {
    output.line(`! Existing Gemini OAuth client found (${result.clientId}), but its private secret file is missing`)
  }

  output.line('')
  if (showSecretDirectly && result.clientSecret) {
    output.line(`MCP URL:       ${result.mcpUrl}`)
    output.line(`Client ID:     ${result.clientId}`)
    output.line(`Client Secret: ${result.clientSecret}`)
    output.line('')
    output.line(`Enter these details in ${label} to connect.`)
    if (result.secretFile) {
      output.line(`  (Saved in ${result.secretFile}, mode 0600)`)
    }
    if (result.runtime) {
      output.line(`  Runtime target: ${result.runtime} (enabled: ${result.enabledRuntimes.join(', ')})`)
    }
  } else {
    output.line(`${label}${label === 'Gemini' ? ' App' : ''} connection details:`)
    output.line(`  MCP URL:          ${result.mcpUrl}`)
    if (result.runtime) {
      output.line(`  Runtime target:   ${result.runtime} (enabled: ${result.enabledRuntimes.join(', ')})`)
    }
    output.line(`  Client ID:        ${result.clientId}`)
    output.line(`  Redirect URI:     ${result.redirectUri}`)
    output.line(`  Service status:   ${result.serviceHealthy ? 'running (local health OK)' : 'not responding locally'}`)

    if (result.status === 'existing-secret-missing') {
      output.line('  Client secret:    not recoverable (the server only stores a SHA-256 hash)')
      output.line('')
      output.line(`To issue fresh credentials, rotate the ${label} client:`)
      output.line(`  rcm connect${clientFlag} --rotate`)
    } else {
      if (result.secretFile) {
        output.line(`  Secret file:      ${result.secretFile} (mode 0600)`)
      }
      output.line('')
      output.line(`Connect in ${label}${label === 'Gemini' ? ' App' : ''}:`)
      output.line(label === 'Gemini'
        ? '  1. Open Gemini App -> Apps / Connected MCP servers -> Add custom MCP server'
        : '  1. Open your client settings and add a remote MCP server with OAuth')
      output.line(`  2. Enter MCP URL: ${result.mcpUrl}`)
      output.line(`  3. Enter OAuth Client ID and Client Secret from ${result.secretFile ?? 'your private 0600 file'}`)
      output.line('  4. Complete the browser OAuth approval flow')
    }
  }

  if (!result.endpointConfigured) {
    output.line('')
    output.warn('PUBLIC_BASE_URL is not configured yet. Run "rcm config" -> Network endpoint before connecting from a remote client.')
  } else if (!result.serviceHealthy) {
    output.line('')
    output.warn('The local service is not responding. Start the configured service (rcm start or rcm serve on Termux) and check rcm doctor.')
  }

  if (isLoopbackHostname(new URL(result.mcpUrl).hostname)) {
    output.warn('Loopback URL: cloud-hosted clients need a reachable HTTPS origin, not this local address.')
  }
  if (result.endpointVerification) {
    output.line('')
    output.line(
      result.endpointVerification.ok
        ? `✓ Endpoint preflight passed (not an authenticated MCP session): ${result.endpointVerification.origin}`
        : `! Public endpoint check incomplete: ${result.endpointVerification.summary}`,
    )
    renderEndpointVerification(result.endpointVerification, output)
  }
}

// ---------------------------------------------------------------------------
// Step 6: Real-time Gemini connection confirmation (polls telemetry)
// ---------------------------------------------------------------------------

export interface ConnectionMilestones {
  oauthAuthorized: boolean
  mcpInitialized: boolean
  toolsListed: boolean
  complete: boolean
  source: 'http' | 'file' | 'none'
}

export async function fetchLocalConnectionStatus(
  port: number,
  clientId: string,
  options: {
    dataDir: string
    httpRequestFn?: typeof httpRequest
    readTelemetryFn?: typeof readConnectionTelemetryFile
    timeoutMs?: number
    notBefore?: number
  },
): Promise<ConnectionMilestones> {
  const req = options.httpRequestFn ?? httpRequest
  const readTelemetry = options.readTelemetryFn ?? readConnectionTelemetryFile
  const timeoutMs = options.timeoutMs ?? 2_000

  const observed = (value: string | null | undefined): boolean =>
    Boolean(value && (options.notBefore === undefined || Date.parse(value) >= options.notBefore))
  try {
    const res = await req(
      `http://127.0.0.1:${port}/internal/connection-status?client_id=${encodeURIComponent(clientId)}`,
      { timeoutMs, maxBytes: 128 * 1024 },
    )
    if (res.status === 200) {
      const parsed = JSON.parse(res.body) as {
        client?: ClientConnectionTelemetry | null
        handshake_complete?: boolean
      }
      const rec = parsed.client ?? null
      const oauthAuthorized = observed(rec?.oauth_authorized_at)
      const mcpInitialized = observed(rec?.mcp_initialized_at)
      const toolsListed = observed(rec?.tools_listed_at)
      return {
        oauthAuthorized,
        mcpInitialized,
        toolsListed,
        complete: options.notBefore === undefined ? Boolean(parsed.handshake_complete) || isHandshakeComplete(rec) : oauthAuthorized && mcpInitialized && toolsListed,
        source: 'http',
      }
    }
  } catch {
    // Fall back to telemetry file below.
  }

  try {
    const snapshot = await readTelemetry(options.dataDir)
    const rec = snapshot.clients[clientId] ?? null
    const oauthAuthorized = observed(rec?.oauth_authorized_at)
    const mcpInitialized = observed(rec?.mcp_initialized_at)
    const toolsListed = observed(rec?.tools_listed_at)
    return {
      oauthAuthorized,
      mcpInitialized,
      toolsListed,
      complete: oauthAuthorized && mcpInitialized && toolsListed,
      source: 'file',
    }
  } catch {
    return {
      oauthAuthorized: false,
      mcpInitialized: false,
      toolsListed: false,
      complete: false,
      source: 'none',
    }
  }
}

export interface WaitForGeminiConnectionOptions {
  port: number
  clientId: string
  dataDir: string
  output: Output
  pollIntervalMs?: number
  timeoutMs?: number
  input?: PromptReadable
  interactive?: boolean
  fetchStatusFn?: typeof fetchLocalConnectionStatus
  clientLabel?: string
  notBefore?: number
  historical?: boolean
}

export interface WaitForGeminiConnectionResult {
  connected: boolean
  skipped: boolean
  timedOut: boolean
  milestones: ConnectionMilestones
}

/**
 * Keep the CLI running after printing Gemini credentials, polling real server telemetry
 * (`oauth_authorized_at`, `mcp_initialized_at`, `tools_listed_at`) and rendering live progress.
 * Allows skipping with `s`, `q`, or Ctrl+C without erroring.
 */
export async function waitForGeminiConnection(
  options: WaitForGeminiConnectionOptions,
): Promise<WaitForGeminiConnectionResult> {
  const { port, clientId, dataDir, output } = options
  const pollIntervalMs = Math.max(25, options.pollIntervalMs ?? 1_500)
  const timeoutMs = options.timeoutMs ?? 10 * 60 * 1_000
  const fetchStatus = options.fetchStatusFn ?? fetchLocalConnectionStatus
  const interactive = options.interactive ?? isInteractiveTerminal({ input: options.input })
  const input = options.input ?? (process.stdin as PromptReadable)

  output.line('')
  const label = options.clientLabel ?? 'Gemini'
  output.line(`Waiting for ${label} to connect...${interactive ? " (press 's', 'q', or Ctrl+C to skip)" : ''}`)
  output.line('')

  let shownOAuth = false
  let shownInit = false
  let shownTools = false
  let skipped = false
  let latest: ConnectionMilestones = {
    oauthAuthorized: false,
    mcpInitialized: false,
    toolsListed: false,
    complete: false,
    source: 'none',
  }

  let wakeSleep: (() => void) | null = null
  const wasRaw = Boolean(input.isRaw)
  const onData = (chunk: Buffer | string) => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    if (text.includes('\u0003') || /[sqSQ]/.test(text)) {
      skipped = true
      wakeSleep?.()
    }
  }

  if (interactive) {
    input.resume()
    input.setRawMode?.(true)
    input.on('data', onData)
  }

  const deadline = Date.now() + timeoutMs
  try {
    while (!skipped) {
      latest = await fetchStatus(port, clientId, { dataDir, notBefore: options.notBefore })
      if (latest.oauthAuthorized && !shownOAuth) {
        shownOAuth = true
        output.line('✓ OAuth authorization completed')
      }
      if (latest.mcpInitialized && !shownInit) {
        shownInit = true
        output.line('✓ MCP session established')
      }
      if (latest.toolsListed && !shownTools) {
        shownTools = true
        output.line('✓ Coding tools available')
      }
      if (latest.complete) {
        output.line('')
        output.line(options.historical ? "A completed handshake is recorded; this does not prove the client is currently online." : "You're connected!")
        return { connected: true, skipped: false, timedOut: false, milestones: latest }
      }
      if (Date.now() >= deadline) {
        output.line('')
        output.line(`Timed out waiting for ${label} to connect.`)
        output.line('You can check or complete the connection anytime with: rcm connect')
        return { connected: false, skipped: false, timedOut: true, milestones: latest }
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          wakeSleep = null
          resolve()
        }, Math.min(pollIntervalMs, Math.max(10, deadline - Date.now())))
        wakeSleep = () => {
          clearTimeout(timer)
          wakeSleep = null
          resolve()
        }
      })
    }

    output.line('')
    output.line(`Skipped waiting for ${label} connection.`)
    output.line('You can check or complete the connection anytime with: rcm connect')
    return { connected: false, skipped: true, timedOut: false, milestones: latest }
  } finally {
    if (interactive) {
      input.removeListener('data', onData)
      input.setRawMode?.(wasRaw)
      input.pause()
    }
  }
}

export async function runConnect(argv: readonly string[]): Promise<number> {
  const parsed = parseFlags(argv, {
    ...LAYOUT_FLAGS,
    runtime: 'string',
    client: 'string',
    check: 'boolean',
    rotate: 'boolean',
    'client-id': 'string',
    'redirect-uri': 'string',
    out: 'string',
    verify: 'boolean',
    'no-wait': 'boolean',
    yes: 'boolean',
    json: 'boolean',
    help: 'boolean',
  })
  if (booleanFlag(parsed.flags, 'help')) {
    console.log(connectHelp())
    return 0
  }
  if (parsed.positional.length > 0) unknownPositionals('connect', parsed.positional)

  const json = booleanFlag(parsed.flags, 'json')
  const output = createOutput(json)
  const layout = layoutFromFlags(parsed.flags)
  const rotate = booleanFlag(parsed.flags, 'rotate')
  const assumeYes = booleanFlag(parsed.flags, 'yes')

  if (booleanFlag(parsed.flags, 'check')) {
    if (rotate || parsed.flags['client-id'] || parsed.flags['redirect-uri'] || parsed.flags.out) {
      throw new CliError('--check is read-only; do not combine with credential registration or rotation flags.')
    }
    const env = loadServerEnv(layout)
    if (!env.publicBaseUrl) throw new CliError('PUBLIC_BASE_URL is not configured.', 'Run rcm setup or rcm config first.')
    const runtime = parseRuntimeOption(stringFlag(parsed.flags, 'runtime'))
    const verification = await verifyPublicEndpoint(env.publicBaseUrl, { runtime })
    if (json) output.jsonOut({ ok: verification.ok, endpoint_verification: verification, authenticated: false })
    else {
      output.line('Connection preflight (read-only; no OAuth credentials used)')
      renderEndpointVerification(verification, output)
      output.line(verification.ok ? 'Endpoint ready for OAuth; authenticated MCP handshake not tested.' : verification.summary)
    }
    return verification.ok ? 0 : 1
  }

  let prompter: Prompter | undefined
  if (!json && !assumeYes && rotate && process.stdin.isTTY) {
    prompter = new Prompter()
  }

  try {
    const startedAt = Date.now()
    const result = await connectGemini({
      layout,
      output,
      runtime: stringFlag(parsed.flags, 'runtime'),
      clientPreset: stringFlag(parsed.flags, 'client'),
      rotate,
      clientId: stringFlag(parsed.flags, 'client-id'),
      redirectUri: stringFlag(parsed.flags, 'redirect-uri'),
      outFile: stringFlag(parsed.flags, 'out'),
      verifyEndpoint: booleanFlag(parsed.flags, 'verify'),
      assumeYes,
      prompter,
    })

    const ok = result.status !== 'existing-secret-missing' && result.endpointVerification?.ok !== false &&
      (!booleanFlag(parsed.flags, 'verify') || result.endpointConfigured)
    if (json) {
      output.jsonOut({
        ok,
        status: result.status,
        client_id: result.clientId,
        client_preset: result.clientPreset,
        client_name: result.clientName,
        redirect_uri: result.redirectUri,
        mcp_url: result.mcpUrl,
        runtime: result.runtime,
        enabled_runtimes: result.enabledRuntimes,
        secret_file: result.secretFile,
        service_healthy: result.serviceHealthy,
        endpoint_configured: result.endpointConfigured,
        ...(result.endpointVerification ? { endpoint_verification: result.endpointVerification } : {}),
      })
    } else {
      renderConnectSummary(result, output)
      const noWait = booleanFlag(parsed.flags, 'no-wait')
      if (!noWait && isInteractiveTerminal() && result.serviceHealthy && result.endpointVerification?.ok !== false && result.status !== 'existing-secret-missing') {
        const env = loadServerEnv(layout)
        await waitForGeminiConnection({
          port: env.port,
          clientId: result.clientId,
          clientLabel: CLIENT_PRESETS[result.clientPreset ?? 'gemini'].label,
          notBefore: result.status === 'rotated' || result.status === 'created' ? startedAt : undefined,
          historical: result.status === 'reused',
          dataDir: env.dataDir,
          output,
        })
      }
    }
    return ok ? 0 : 1
  } finally {
    prompter?.close()
  }
}
