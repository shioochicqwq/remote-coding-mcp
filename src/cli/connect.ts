import fs from 'node:fs'
import path from 'node:path'
import { validManualRedirect } from '../auth/client-registry.js'
import type { RuntimeProviderId } from '../runtime/provider.js'
import { booleanFlag, parseFlags, stringFlag, unknownPositionals } from './args.js'
import {
  CLIENT_PRESETS,
  createClient,
  findClientSecret,
  listRegisteredClients,
  renderClientExport,
  revokeRegisteredClient,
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
  isRoot,
  writeManagedFile,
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
    '  --rotate              revoke the existing Gemini client and issue fresh credentials',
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
  configFile: string | null
  serviceHealthy: boolean
  endpointConfigured: boolean
  endpointVerification?: PublicEndpointVerification
}

export interface ConnectGeminiOptions {
  layout: Layout
  output: Output
  runtime?: string
  rotate?: boolean
  redirectUri?: string
  outFile?: string
  verifyEndpoint?: boolean
  assumeYes?: boolean
  prompter?: Pick<Prompter, 'askYesNo'>
  verifyPublicEndpointFn?: typeof verifyPublicEndpoint
  fetchHealthFn?: typeof fetchHealth
}

export function findExistingGeminiClient(clients: readonly RegisteredClientInfo[]): RegisteredClientInfo | null {
  const geminiRedirect = CLIENT_PRESETS.gemini.redirectUri
  const byRedirect = clients.find((c) => c.redirectUri === geminiRedirect)
  if (byRedirect) return byRedirect
  const byName = clients.find((c) => c.clientName.trim().toLowerCase() === 'gemini')
  return byName ?? null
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

async function writePrivateGeminiConfig(
  layout: Layout,
  params: {
    clientId: string
    clientName: string
    redirectUri: string
    clientSecret: string
    mcpUrl: string
  },
): Promise<string> {
  const configPath = path.join(layout.clientSecretsDir, 'gemini-mcp.json')
  const rendered = renderClientExport({
    clientId: params.clientId,
    clientName: params.clientName,
    redirectUri: params.redirectUri,
    clientSecret: params.clientSecret,
    endpoint: params.mcpUrl,
    format: 'gemini',
  })
  const owner = isRoot() ? { uid: 0, gid: 0 } : {}
  await writeManagedFile(configPath, rendered, { mode: 0o600, ...owner })
  return configPath
}

function nextSecretPathForRotation(layout: Layout, preferred?: string): string {
  const base = preferred ? path.resolve(preferred) : path.join(layout.clientSecretsDir, 'gemini.json')
  if (!fs.existsSync(base)) return base
  const ext = path.extname(base) || '.json'
  const stem = base.slice(0, base.length - ext.length)
  for (let i = 1; i <= 99; i += 1) {
    const candidate = `${stem}-${i}${ext}`
    if (!fs.existsSync(candidate)) return candidate
  }
  return `${stem}-${Date.now()}${ext}`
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

  const redirectUri = options.redirectUri ?? CLIENT_PRESETS.gemini.redirectUri
  if (!validManualRedirect(redirectUri)) {
    throw new CliError(
      `Invalid redirect URI "${redirectUri}".`,
      'Use an exact HTTPS callback or an explicit-port HTTP loopback callback without fragments or query parameters.',
    )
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

  const clients = await listRegisteredClients(layout)
  const existing = findExistingGeminiClient(clients)
  const defaultSecretPath = options.outFile
    ? path.resolve(options.outFile)
    : path.join(layout.clientSecretsDir, 'gemini.json')

  let status: ConnectGeminiStatus
  let clientId: string
  let clientName: string
  let resolvedRedirectUri: string
  let secretFile: string | null = null
  let configFile: string | null = null

  if (existing && !options.rotate) {
    const recovered = findClientSecret(layout, existing.clientId, [defaultSecretPath])
    if (recovered) {
      status = 'reused'
      clientId = existing.clientId
      clientName = existing.clientName
      resolvedRedirectUri = existing.redirectUri
      secretFile = recovered.secretFile
      try {
        configFile = await writePrivateGeminiConfig(layout, {
          clientId,
          clientName,
          redirectUri: resolvedRedirectUri,
          clientSecret: recovered.clientSecret,
          mcpUrl,
        })
      } catch {
        configFile = recovered.secretFile
      }
    } else {
      // Secret file is missing or unreadable: be honest, never pretend to export it.
      let shouldRotate = false
      if (options.assumeYes) {
        shouldRotate = true
      } else if (options.prompter) {
        output.warn(`Existing Gemini OAuth client "${existing.clientId}" is registered, but its private secret file is not recoverable (only a hash is stored on the server).`)
        shouldRotate = await options.prompter.askYesNo(
          'Revoke the old Gemini client and register a new one with fresh credentials?',
          false,
        )
      }

      if (shouldRotate) {
        await revokeRegisteredClient(layout, existing.clientId)
        const targetOut = nextSecretPathForRotation(layout, options.outFile)
        const created = await createClient({
          layout,
          name: CLIENT_PRESETS.gemini.label,
          redirectUri,
          outFile: targetOut,
          output,
        })
        status = 'rotated'
        clientId = created.clientId
        clientName = created.clientName
        resolvedRedirectUri = created.redirectUri
        secretFile = created.secretFile
        configFile = await writePrivateGeminiConfig(layout, {
          clientId,
          clientName,
          redirectUri: resolvedRedirectUri,
          clientSecret: created.secret,
          mcpUrl,
        })
      } else {
        status = 'existing-secret-missing'
        clientId = existing.clientId
        clientName = existing.clientName
        resolvedRedirectUri = existing.redirectUri
        secretFile = null
        configFile = null
      }
    }
  } else if (existing && options.rotate) {
    await revokeRegisteredClient(layout, existing.clientId)
    // Remove stale default secret file only if it belonged to the revoked client
    const oldMatch = findClientSecret(layout, existing.clientId, [defaultSecretPath])
    if (oldMatch) {
      try {
        fs.rmSync(oldMatch.secretFile, { force: true })
      } catch {
        // ignore if unable to delete; nextSecretPathForRotation will pick a fresh filename
      }
    }
    const targetOut = nextSecretPathForRotation(layout, options.outFile)
    const created = await createClient({
      layout,
      name: CLIENT_PRESETS.gemini.label,
      redirectUri,
      outFile: targetOut,
      output,
    })
    status = 'rotated'
    clientId = created.clientId
    clientName = created.clientName
    resolvedRedirectUri = created.redirectUri
    secretFile = created.secretFile
    configFile = await writePrivateGeminiConfig(layout, {
      clientId,
      clientName,
      redirectUri: resolvedRedirectUri,
      clientSecret: created.secret,
      mcpUrl,
    })
  } else {
    const targetOut = nextSecretPathForRotation(layout, options.outFile)
    const created = await createClient({
      layout,
      name: CLIENT_PRESETS.gemini.label,
      redirectUri,
      outFile: targetOut,
      output,
    })
    status = 'created'
    clientId = created.clientId
    clientName = created.clientName
    resolvedRedirectUri = created.redirectUri
    secretFile = created.secretFile
    configFile = await writePrivateGeminiConfig(layout, {
      clientId,
      clientName,
      redirectUri: resolvedRedirectUri,
      clientSecret: created.secret,
      mcpUrl,
    })
  }

  return {
    status,
    clientId,
    clientName,
    redirectUri: resolvedRedirectUri,
    mcpUrl,
    runtime: requestedRuntime,
    enabledRuntimes,
    secretFile,
    configFile,
    serviceHealthy,
    endpointConfigured,
    ...(endpointVerification ? { endpointVerification } : {}),
  }
}

export function renderConnectSummary(result: ConnectGeminiResult, output: Output): void {
  if (result.status === 'created') {
    output.line(`✓ Registered Gemini OAuth client (${result.clientId})`)
  } else if (result.status === 'rotated') {
    output.line(`✓ Rotated Gemini OAuth client (${result.clientId})`)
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
    if (result.configFile && result.configFile !== result.secretFile) {
      output.line(`  Private config:   ${result.configFile} (mode 0600)`)
    }
    output.line('')
    output.line('Connect in Gemini App:')
    output.line('  1. Open Gemini App -> Apps / Connected MCP servers -> Add custom MCP server')
    output.line(`  2. Enter MCP URL: ${result.mcpUrl}`)
    output.line(`  3. Enter OAuth Client ID and Client Secret from ${result.secretFile ?? result.configFile ?? 'your private 0600 file'}`)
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
  if (!json && !assumeYes && !rotate && process.stdin.isTTY) {
    prompter = new Prompter()
  }

  try {
    const result = await connectGemini({
      layout,
      output,
      runtime: stringFlag(parsed.flags, 'runtime'),
      rotate,
      redirectUri: stringFlag(parsed.flags, 'redirect-uri'),
      outFile: stringFlag(parsed.flags, 'out'),
      verifyEndpoint: booleanFlag(parsed.flags, 'verify'),
      assumeYes,
      prompter,
    })

    if (json) {
      output.jsonOut({
        ok: result.status !== 'existing-secret-missing',
        status: result.status,
        client_id: result.clientId,
        client_name: result.clientName,
        redirect_uri: result.redirectUri,
        mcp_url: result.mcpUrl,
        runtime: result.runtime,
        enabled_runtimes: result.enabledRuntimes,
        secret_file: result.secretFile,
        config_file: result.configFile,
        service_healthy: result.serviceHealthy,
        endpoint_configured: result.endpointConfigured,
        ...(result.endpointVerification ? { endpoint_verification: result.endpointVerification } : {}),
      })
      return result.status === 'existing-secret-missing' ? 1 : 0
    }

    renderConnectSummary(result, output)
    return 0
  } finally {
    prompter?.close()
  }
}
