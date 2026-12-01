import crypto from 'node:crypto'
import path from 'node:path'
import { validManualRedirect } from '../auth/client-registry.js'
import type { RuntimeProviderId } from '../runtime/provider.js'
import { booleanFlag, parseFlags, stringFlag, unknownPositionals } from './args.js'
import {
  CLIENT_PRESETS,
  createClient,
  findClientSecret,
  listRegisteredClients,
  rotateRegisteredClient,
  type RegisteredClientInfo,
} from './client.js'
import { LAYOUT_FLAGS, layoutFromFlags } from './flags.js'
import { verifyPublicEndpoint, type PublicEndpointVerification } from './https-setup.js'
import type { Layout } from './layout.js'
import { resolveEnabledRuntimeProviders } from './runtime.js'
import { fetchHealth, isLoopbackHostname, loadServerEnv } from './serverenv.js'
import {
  CliError,
  Prompter,
  createOutput,
  type Output,
} from './util.js'

const VALID_RUNTIMES: readonly RuntimeProviderId[] = ['native', 'pi', 'codex', 'dsh']

export function connectHelp(): string {
  return [
    'Usage: rcm connect [options]',
    '',
    'Register or reuse the Gemini OAuth client and display Gemini App connection details.',
    'Defaults to Gemini App; idempotent when a Gemini client is already registered.',
    '',
    'Options:',
    '  --runtime <provider>  target a specific enabled runtime endpoint (native|pi|codex|dsh)',
    '  --rotate              rotate the selected Gemini secret in place (requires reconnecting)',
    '  --client-id ID        select a specific registered Gemini client',
    '  --redirect-uri URI    override the default Gemini OAuth callback URI',
    '  --out FILE            absolute path for the 0600 private credential file',
    '  --verify              run live public endpoint verification (/healthz, OAuth, /mcp 401)',
    '  --yes                 confirm credential rotation without prompting',
    '  --json                machine-readable output',
  ].join('\n')
}

export type ConnectGeminiStatus = 'created' | 'reused' | 'rotated' | 'existing-secret-missing'

export interface ConnectGeminiResult {
  status: ConnectGeminiStatus
  clientId: string
  clientName: string
  redirectUri: string
  mcpUrl: string
  runtime: RuntimeProviderId | null
  enabledRuntimes: RuntimeProviderId[]
  secretFile: string | null
  serviceHealthy: boolean
  endpointConfigured: boolean
  endpointVerification?: PublicEndpointVerification
}

export interface ConnectGeminiOptions {
  layout: Layout
  output: Output
  runtime?: string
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

function newSecretPath(layout: Layout, preferred?: string): string {
  return preferred ?? path.join(layout.clientSecretsDir, `gemini-${crypto.randomBytes(12).toString('hex')}.json`)
}

/**
 * Shared Gemini connection business logic used by `rcm connect`, `rcm setup [5/5]`, and `rcm config`.
 * - Validates `--runtime` against actually enabled runtimes.
 * - Reuses an existing Gemini OAuth client idempotently (never creates duplicates by default).
 * - Never pretends to export a missing/unrecoverable secret; offers confirmed rotation instead.
 */
export async function connectGemini(options: ConnectGeminiOptions): Promise<ConnectGeminiResult> {
  const { layout, output } = options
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
  const candidates = (await listRegisteredClients(layout)).filter(isGeminiClient)
  if (!options.clientId && candidates.length > 1) {
    throw new CliError('Multiple Gemini OAuth clients are registered.', 'Pass the intended --client-id from "rcm client list".')
  }
  const existing = options.clientId ? candidates.find(client => client.clientId === options.clientId) : candidates[0]
  if (!existing && (options.clientId || options.rotate)) {
    throw new CliError('No matching Gemini OAuth client to reuse or rotate.', 'Run "rcm client list", or "rcm connect" to register a fresh client.')
  }
  const redirectUri = options.redirectUri ?? existing?.redirectUri ?? CLIENT_PRESETS.gemini.redirectUri
  if (!validManualRedirect(redirectUri)) {
    throw new CliError('Invalid redirect URI.', 'Use an exact HTTPS or explicit-port HTTP loopback callback.')
  }
  if (existing && redirectUri !== existing.redirectUri && !options.rotate) {
    throw new CliError('Changing the registered redirect URI requires --rotate.', 'Use the exact callback displayed by the client.')
  }

  const endpointConfigured = Boolean(env.publicBaseUrl)
  const base = (env.publicBaseUrl || `http://127.0.0.1:${env.port}`).replace(/\/+$/, '')
  const mcpUrl = requestedRuntime ? `${base}/mcp/${requestedRuntime}` : `${base}/mcp`

  const healthCheck = await (options.fetchHealthFn ?? fetchHealth)(env.port, 2_000)
  const serviceHealthy = healthCheck.status === 200 && healthCheck.health?.service === 'remote-coding-mcp'

  let endpointVerification: PublicEndpointVerification | undefined
  if (options.verifyEndpoint && endpointConfigured) {
    let isLoopback = false
    try {
      isLoopback = isLoopbackHostname(new URL(base).hostname)
    } catch {
      isLoopback = false
    }
    if (!isLoopback) {
      endpointVerification = await (options.verifyPublicEndpointFn ?? verifyPublicEndpoint)(base)
    }
  }

  let status: ConnectGeminiStatus
  let clientId: string
  let clientName: string
  let secretFile: string | null

  if (existing) {
    clientId = existing.clientId
    clientName = existing.clientName
    if (options.rotate) {
      const confirmed = options.assumeYes || (await options.prompter?.askYesNo(
        `Rotate credentials for ${clientId}? Existing OAuth sessions will expire immediately; workspaces stay attached to this ID.`,
        false,
      ))
      if (!confirmed) throw new CliError('Credential rotation was not confirmed.', 'Use --rotate --yes only if you are ready to reconnect.')
      secretFile = newSecretPath(layout, options.outFile)
      await rotateRegisteredClient(layout, clientId, redirectUri, secretFile)
      status = 'rotated'
    } else {
      secretFile = await findClientSecret(layout, clientId, options.outFile ? [options.outFile] : [])
      status = secretFile ? 'reused' : 'existing-secret-missing'
    }
  } else {
    const created = await createClient({
      layout, name: CLIENT_PRESETS.gemini.label, redirectUri,
      outFile: newSecretPath(layout, options.outFile), output,
    })
    status = 'created'
    clientId = created.clientId
    clientName = created.clientName
    secretFile = created.secretFile
  }

  return {
    status,
    clientId,
    clientName,
    redirectUri,
    mcpUrl,
    runtime: requestedRuntime,
    enabledRuntimes,
    secretFile,
    serviceHealthy,
    endpointConfigured,
    ...(endpointVerification ? { endpointVerification } : {}),
  }
}

export function renderConnectSummary(result: ConnectGeminiResult, output: Output): void {
  if (result.status === 'created') {
    output.line(`✓ Registered Gemini OAuth client (${result.clientId})`)
  } else if (result.status === 'rotated') {
    output.line(`✓ Rotated the secret for Gemini OAuth client (${result.clientId}); reconnect with the new secret.`)
  } else if (result.status === 'reused') {
    output.line(`✓ Reusing existing Gemini OAuth client (${result.clientId})`)
  } else {
    output.line(`! Existing Gemini OAuth client found (${result.clientId}), but its private secret file is missing`)
  }

  output.line('')
  output.line('Gemini App connection details:')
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
    output.line('To issue fresh credentials, rotate the Gemini client:')
    output.line('  rcm connect --rotate')
  } else {
    if (result.secretFile) {
      output.line(`  Secret file:      ${result.secretFile} (mode 0600)`)
    }
    output.line('')
    output.line('Connect in Gemini App:')
    output.line('  1. Open Gemini App -> Apps / Connected MCP servers -> Add custom MCP server')
    output.line(`  2. Enter MCP URL: ${result.mcpUrl}`)
    output.line(`  3. Enter OAuth Client ID and Client Secret from ${result.secretFile ?? 'your private 0600 file'}`)
    output.line('  4. Complete the browser OAuth approval flow')
  }

  if (!result.endpointConfigured) {
    output.line('')
    output.warn('PUBLIC_BASE_URL is not configured yet. Run "rcm config" -> Network endpoint before connecting from Gemini App.')
  } else if (!result.serviceHealthy) {
    output.line('')
    output.warn('The local service is not responding. Start it with "sudo rcm start" and check "rcm doctor".')
  }

  if (result.endpointVerification) {
    output.line('')
    output.line(
      result.endpointVerification.ok
        ? `✓ Public endpoint verified: ${result.endpointVerification.origin}`
        : `! Public endpoint check incomplete: ${result.endpointVerification.summary}`,
    )
  }
}

export async function runConnect(argv: readonly string[]): Promise<number> {
  const parsed = parseFlags(argv, {
    ...LAYOUT_FLAGS,
    runtime: 'string',
    rotate: 'boolean',
    'client-id': 'string',
    'redirect-uri': 'string',
    out: 'string',
    verify: 'boolean',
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

  let prompter: Prompter | undefined
  if (!json && !assumeYes && rotate && process.stdin.isTTY) {
    prompter = new Prompter()
  }

  try {
    const result = await connectGemini({
      layout,
      output,
      runtime: stringFlag(parsed.flags, 'runtime'),
      rotate,
      clientId: stringFlag(parsed.flags, 'client-id'),
      redirectUri: stringFlag(parsed.flags, 'redirect-uri'),
      outFile: stringFlag(parsed.flags, 'out'),
      verifyEndpoint: booleanFlag(parsed.flags, 'verify'),
      assumeYes,
      prompter,
    })

    const ok = result.status !== 'existing-secret-missing' && result.endpointVerification?.ok !== false
    if (json) {
      output.jsonOut({
        ok,
        status: result.status,
        client_id: result.clientId,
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
    }
    return ok ? 0 : 1
  } finally {
    prompter?.close()
  }
}
