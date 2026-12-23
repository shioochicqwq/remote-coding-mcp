import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { assertWindowsPrivatePaths, ensureWindowsPrivateDirectory } from '../platform/windows-acl.js'
import {
  CLIENT_ID,
  clientAccess,
  type ClientAccess,
  createManualClient,
  listManualClients,
  revokeManualClient,
  rotateManualClient,
  setManualClientAccess,
  validManualRedirect,
} from '../auth/client-registry.js'
import { loadServerEnv } from './serverenv.js'
import { booleanFlag, parseFlags, stringFlag, unknownPositionals } from './args.js'
import { LAYOUT_FLAGS, layoutFromFlags } from './flags.js'
import { isSystemPath, type Layout } from './layout.js'
import {
  CliError,
  type Output,
  confirmAction,
  createOutput,
  currentUid,
  isRoot,
  octal,
  slugify,
  statOrNull,
} from './util.js'

export type ClientPresetId = 'gemini' | 'claude' | 'codex' | 'cursor' | 'chatgpt'
export type ClientExportFormat = 'json' | 'gemini' | 'claude' | 'codex' | 'cursor'
export type HarnessEndpointId = 'native' | 'pi' | 'codex' | 'dsh'

export interface ClientPreset {
  id: ClientPresetId
  label: string
  redirectUri: string
  note: string
}

export const CLIENT_PRESETS: Record<ClientPresetId, ClientPreset> = {
  gemini: {
    id: 'gemini',
    label: 'Gemini',
    redirectUri: 'https://gemini.google.com/oauth/callback',
    note: 'Default Gemini OAuth callback; pass an explicit redirect URI to override if your Gemini client displays a different one.',
  },
  claude: {
    id: 'claude',
    label: 'Claude',
    redirectUri: 'https://claude.ai/api/mcp/auth_callback',
    note: 'Default Claude web/desktop MCP OAuth callback; pass an explicit redirect URI to override for Claude Code loopback ports.',
  },
  codex: {
    id: 'codex',
    label: 'Codex CLI',
    redirectUri: 'http://127.0.0.1:1455/auth/callback',
    note: 'Default Codex CLI loopback callback (port 1455); pass an explicit redirect URI if your CLI binds a different port.',
  },
  cursor: {
    id: 'cursor',
    label: 'Cursor',
    redirectUri: 'http://127.0.0.1:8765/callback',
    note: 'Default Cursor local OAuth callback (port 8765); pass an explicit redirect URI if Cursor reports a different port.',
  },
  chatgpt: {
    id: 'chatgpt',
    label: 'ChatGPT',
    redirectUri: 'https://chatgpt.com/connector_platform_oauth_redirect',
    note: 'Default ChatGPT connector OAuth callback; pass an explicit redirect URI to override.',
  },
}

const VALID_HARNESSES: readonly HarnessEndpointId[] = ['native', 'pi', 'codex', 'dsh']
const VALID_EXPORT_FORMATS: readonly ClientExportFormat[] = ['json', 'gemini', 'claude', 'codex', 'cursor']

export function resolveClientPreset(raw: string): ClientPreset {
  const key = raw.trim().toLowerCase() as ClientPresetId
  const preset = Object.hasOwn(CLIENT_PRESETS, key) ? CLIENT_PRESETS[key] : undefined
  if (!preset) {
    throw new CliError(
      `Unknown client preset "${raw}".`,
      `Supported presets: ${Object.keys(CLIENT_PRESETS).join(', ')}.`,
    )
  }
  return preset
}

/** Prefer the registry configured for the running service; fall back to <etc>/clients. */
function registryDir(layout: Layout): string {
  try {
    const configured = loadServerEnv(layout).clientsDir
    if (configured) return configured
  } catch {
    // A missing or unreadable env file falls back to the layout default below.
  }
  return layout.clientsDir
}

export interface CreateClientResult {
  clientId: string
  clientName: string
  redirectUri: string
  secretFile: string
  secret: string
}

export interface RegisteredClientInfo {
  clientId: string
  clientName: string
  redirectUri: string
  createdAt: number
  access: ClientAccess
}

export function clientRegistryDir(layout: Layout): string {
  return registryDir(layout)
}

export async function listRegisteredClients(layout: Layout): Promise<RegisteredClientInfo[]> {
  const dir = registryDir(layout)
  const registry = statOrNull(dir)
  if (!registry || !registry.isDirectory()) {
    throw new CliError(`OAuth client registry ${dir} does not exist.`, 'Run "sudo rcm setup" to create it, or create a client first.')
  }
  try {
    const clients = await listManualClients(dir)
    return clients.map((client) => ({
      clientId: client.clientId,
      clientName: client.clientName,
      redirectUri: client.redirectUris[0] ?? '',
      createdAt: client.createdAt,
      access: clientAccess(client),
    }))
  } catch (error) {
    throw new CliError(
      `Listing OAuth clients failed: ${error instanceof Error ? error.message : String(error)}`,
      'Check the registry mode (2750 root:remote-coding-mcp) and ownership.',
    )
  }
}

export async function revokeRegisteredClient(layout: Layout, clientId: string): Promise<void> {
  if (!CLIENT_ID.test(clientId)) throw new CliError(`Invalid OAuth client ID "${clientId}".`)
  const dir = registryDir(layout)
  if (!isRoot() && (isSystemPath(layout.etc) || isSystemPath(dir))) {
    throw new CliError(`Revoking clients in ${dir} requires root.`, 'Re-run with sudo.')
  }
  try {
    await revokeManualClient(dir, clientId)
  } catch (error) {
    throw new CliError(`Revoking ${clientId} failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export async function findClientSecret(
  layout: Layout,
  clientId: string,
  preferredFiles: readonly string[] = [],
): Promise<string | null> {
  const registered = (await listManualClients(registryDir(layout))).find(client => client.clientId === clientId)
  if (!registered) return null
  const candidates: string[] = []
  const seen = new Set<string>()
  const addCandidate = (target: string) => {
    const resolved = path.resolve(target)
    if (!seen.has(resolved)) {
      seen.add(resolved)
      candidates.push(resolved)
    }
  }
  for (const file of preferredFiles) addCandidate(file)
  try {
    for (const entry of fs.readdirSync(layout.clientSecretsDir)) {
      if (entry.endsWith('.json')) addCandidate(path.join(layout.clientSecretsDir, entry))
    }
  } catch {
    // clientSecretsDir may not exist or be unreadable
  }
  for (const candidate of candidates) {
    try {
      if (process.platform === 'win32') assertWindowsPrivatePaths([candidate])
      const fd = fs.openSync(candidate, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
      try {
        const st = fs.fstatSync(fd)
        if (!st.isFile() || (process.platform === 'win32' ? st.nlink !== 1 : st.uid !== currentUid() || (st.mode & 0o777) !== 0o600) || st.size > 16_384) continue
        const buffer = Buffer.alloc(16_385)
        const bytes = fs.readSync(fd, buffer)
        if (bytes > 16_384) continue
        const parsed = JSON.parse(buffer.toString('utf8', 0, bytes)) as { client_id?: unknown; client_secret?: unknown }
        if (parsed.client_id === clientId && typeof parsed.client_secret === 'string' &&
            crypto.createHash('sha256').update(parsed.client_secret).digest('base64url') === registered.clientSecretHash) {
          return candidate
        }
      } finally {
        fs.closeSync(fd)
      }
    } catch {
      // skip unreadable, malformed or superseded files
    }
  }
  return null
}

/** Safely read `client_secret` from an owner-only 0600 credential JSON file (never logs it). */
export function readClientSecretValue(secretFile: string, expectedClientId?: string): string | null {
  try {
    if (process.platform === 'win32') assertWindowsPrivatePaths([secretFile])
    const fd = fs.openSync(secretFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    try {
      const st = fs.fstatSync(fd)
      if (!st.isFile() || (process.platform === 'win32' ? st.nlink !== 1 : st.uid !== currentUid() || (st.mode & 0o777) !== 0o600) || st.size > 16_384) return null
      const buffer = Buffer.alloc(16_385)
      const bytes = fs.readSync(fd, buffer)
      if (bytes > 16_384) return null
      const parsed = JSON.parse(buffer.toString('utf8', 0, bytes)) as { client_id?: unknown; client_secret?: unknown }
      if (expectedClientId && parsed.client_id !== expectedClientId) return null
      return typeof parsed.client_secret === 'string' && parsed.client_secret.length > 0 ? parsed.client_secret : null
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return null
  }
}

export function validateClientName(name: string): string {
  const trimmed = name.trim()
  if (trimmed.length === 0 || trimmed.length > 128) {
    throw new CliError('The client name must contain 1-128 characters.')
  }
  if (/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(trimmed)) {
    throw new CliError('The client name must not contain control or bidirectional-override characters.')
  }
  return trimmed
}

function privateOutputDirectory(layout: Layout, target: string): void {
  const directory = path.dirname(target)
  if (process.platform === 'win32') { ensureWindowsPrivateDirectory(directory); return }
  if (!statOrNull(directory)) {
    if (!isRoot() && (isSystemPath(directory) || isSystemPath(layout.etc))) {
      throw new CliError(`Cannot create ${directory} without root.`, 'Re-run with sudo.')
    }
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  }
  const stat = fs.statSync(directory)
  if (!stat.isDirectory()) throw new CliError(`${directory} is not a directory.`)
  if (stat.uid !== currentUid()) {
    throw new CliError(`${directory} is not owned by you; the credential output directory must be private and yours.`)
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new CliError(`${directory} has mode ${octal(stat.mode)}; the credential output directory must be private (0700).`)
  }
}

export async function createClient(options: {
  layout: Layout
  name: string
  redirectUri: string
  outFile?: string
  access?: ClientAccess
  output: Output
}): Promise<CreateClientResult> {
  const { layout } = options
  const name = validateClientName(options.name)
  if (!validManualRedirect(options.redirectUri)) {
    throw new CliError(
      'The redirect URI must be an exact HTTPS callback or an explicit-port HTTP loopback callback, without userinfo, fragment or OAuth callback parameters.',
    )
  }
  const registryStat = statOrNull(registryDir(layout))
  if (!registryStat || !registryStat.isDirectory()) {
    throw new CliError(`OAuth client registry ${registryDir(layout)} does not exist.`, 'Run "sudo rcm setup" to create it.')
  }
  if (!isRoot() && (isSystemPath(layout.etc) || isSystemPath(registryDir(layout)))) {
    throw new CliError(`Managing ${registryDir(layout)} requires root.`, 'Re-run with sudo.')
  }
  if (options.outFile !== undefined && !path.isAbsolute(options.outFile)) {
    throw new CliError('--out must be an absolute path.')
  }
  const outputFile = options.outFile
    ? path.resolve(options.outFile)
    : path.join(layout.clientSecretsDir, `${slugify(name)}.json`)
  if (fs.existsSync(outputFile)) {
    throw new CliError(`Refusing to overwrite the existing credential file ${outputFile}.`, 'Choose another --out path; secrets are never overwritten.')
  }
  privateOutputDirectory(layout, outputFile)
  try {
    await createManualClient(registryDir(layout), name, options.redirectUri, outputFile, options.access)
  } catch (error) {
    throw new CliError(
      `Creating the OAuth client failed: ${error instanceof Error ? error.message : String(error)}`,
      'Check the registry ownership/mode (2750 root:remote-coding-mcp) and that the output directory is private and owned by you.',
    )
  }
  const record = JSON.parse(fs.readFileSync(outputFile, 'utf8')) as {
    client_id?: unknown
    client_secret?: unknown
    name?: unknown
    redirect_uri?: unknown
  }
  if (typeof record.client_id !== 'string' || typeof record.client_secret !== 'string') {
    throw new CliError(`The credential file ${outputFile} is malformed; revoke any partially created client.`)
  }
  if (process.platform !== 'win32') fs.chmodSync(outputFile, 0o600)
  return {
    clientId: record.client_id,
    clientName: typeof record.name === 'string' ? record.name : name,
    redirectUri: typeof record.redirect_uri === 'string' ? record.redirect_uri : options.redirectUri,
    secretFile: outputFile,
    secret: record.client_secret,
  }
}

export async function rotateRegisteredClient(
  layout: Layout, clientId: string, redirectUri: string, outFile: string,
): Promise<void> {
  const dir = registryDir(layout)
  if (!isRoot() && (isSystemPath(layout.etc) || isSystemPath(dir))) {
    throw new CliError(`Managing ${dir} requires root.`, 'Re-run with sudo.')
  }
  if (!path.isAbsolute(outFile)) throw new CliError('--out must be an absolute path.')
  privateOutputDirectory(layout, outFile)
  try {
    await rotateManualClient(dir, clientId, redirectUri, outFile)
  } catch (error) {
    throw new CliError(`Rotating OAuth credentials failed: ${error instanceof Error ? error.message : String(error)}`,
      'Check the registry and provide a new file in a private directory owned by you.')
  }
}

export function enabledHarnessProvidersFromValues(values: Record<string, string>): HarnessEndpointId[] {
  const enabled = new Set<HarnessEndpointId>(['native'])
  const active = (values.RUNTIME_PROVIDER ?? '').trim().toLowerCase()
  if (active === 'pi' || active === 'codex' || active === 'dsh') enabled.add(active)
  if (values.PI_INSTALL_PATH?.trim()) enabled.add('pi')
  if (values.CODEX_INSTALL_PATH?.trim()) enabled.add('codex')
  if (values.DSH_INSTALL_PATH?.trim()) enabled.add('dsh')
  if (values.ENABLED_RUNTIME_PROVIDERS?.trim()) {
    for (const raw of values.ENABLED_RUNTIME_PROVIDERS.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) {
      if (raw === 'native' || raw === 'pi' || raw === 'codex' || raw === 'dsh') enabled.add(raw)
    }
  }
  return VALID_HARNESSES.filter((h) => enabled.has(h))
}

export function enabledHarnessEndpoints(layout: Layout): {
  baseUrl: string | null
  mcpUrl: string | null
  dedicated: { harness: HarnessEndpointId; url: string }[]
} {
  try {
    const env = loadServerEnv(layout)
    if (!env.publicBaseUrl) return { baseUrl: null, mcpUrl: null, dedicated: [] }
    const base = env.publicBaseUrl.replace(/\/+$/, '')
    const providers = enabledHarnessProvidersFromValues(env.values)
    return {
      baseUrl: base,
      mcpUrl: `${base}/mcp`,
      dedicated: providers.map((harness) => ({ harness, url: `${base}/mcp/${harness}` })),
    }
  } catch {
    return { baseUrl: null, mcpUrl: null, dedicated: [] }
  }
}

export function clientHelp(): string {
  const presetList = Object.keys(CLIENT_PRESETS).join('|')
  return [
    'Usage:',
    `  rcm client create <name> [redirect-uri] [--preset ${presetList}] [--access read-only|development] [--out FILE] [--json]`,
    `  rcm client export <id-or-name> [--format ${VALID_EXPORT_FORMATS.join('|')}] [--harness ${VALID_HARNESSES.join('|')}] [--secret-file FILE]`,
    '  rcm client list [--json]',
    '  rcm client access <client-id> <read-only|development> [--json]',
    '  rcm client revoke <client-id> [--yes] [--json]',
    '',
    'Presets (supply default redirect URI; an explicit redirect-uri overrides it):',
    ...Object.values(CLIENT_PRESETS).map((p) => `  ${p.id.padEnd(8)} ${p.redirectUri}`),
    '',
    'The client secret is written once to a private 0600 file and printed once by create;',
    'list never prints secrets. Revocation takes effect without a service restart.',
    '',
    `Default registry: /etc/remote-coding-mcp/clients (override with --etc / RCM_ETC)`,
  ].join('\n')
}

export async function runClient(argv: readonly string[]): Promise<number> {
  const [subcommand, ...rest] = argv
  if (!subcommand || subcommand === '--help' || subcommand === 'help') {
    console.log(clientHelp())
    return subcommand ? 0 : 1
  }
  if (subcommand === 'create') return runClientCreate(rest)
  if (subcommand === 'export') return runClientExport(rest)
  if (subcommand === 'list') return runClientList(rest)
  if (subcommand === 'revoke') return runClientRevoke(rest)
  if (subcommand === 'access') return runClientAccess(rest)
  throw new CliError(`Unknown client subcommand "${subcommand}".`, 'Use: rcm client create|export|list|access|revoke')
}

async function runClientCreate(argv: readonly string[]): Promise<number> {
  const parsed = parseFlags(argv, {
    ...LAYOUT_FLAGS,
    preset: 'string',
    access: 'string',
    out: 'string',
    json: 'boolean',
    help: 'boolean',
  })
  if (booleanFlag(parsed.flags, 'help')) {
    console.log(clientHelp())
    return 0
  }
  const output = createOutput(booleanFlag(parsed.flags, 'json'))
  const presetName = stringFlag(parsed.flags, 'preset')
  const preset = presetName !== undefined ? resolveClientPreset(presetName) : null

  if (parsed.positional.length < 1 || parsed.positional.length > 2) {
    throw new CliError(
      'Usage: rcm client create <name> [redirect-uri] [--preset gemini|claude|codex|cursor|chatgpt] [--out FILE]',
    )
  }
  const [name, explicitRedirect] = parsed.positional
  const redirectUri = explicitRedirect ?? preset?.redirectUri
  if (!redirectUri) {
    throw new CliError(
      'Usage: rcm client create <name> <redirect-uri> [--out FILE]',
      `Or pass --preset (${Object.keys(CLIENT_PRESETS).join(', ')}) to use a built-in callback URI.`,
    )
  }

  const layout = layoutFromFlags(parsed.flags)
  const result = await createClient({
    layout,
    name,
    redirectUri,
    access: parseClientAccess(stringFlag(parsed.flags, 'access') ?? 'development'),
    outFile: stringFlag(parsed.flags, 'out'),
    output,
  })
  const endpoints = enabledHarnessEndpoints(layout)
  if (parsed.flags.json) {
    output.jsonOut({
      client_id: result.clientId,
      client_name: result.clientName,
      redirect_uri: result.redirectUri,
      secret_file: result.secretFile,
      client_secret: result.secret,
      ...(preset ? { preset: preset.id } : {}),
      ...(endpoints.mcpUrl ? { mcp_url: endpoints.mcpUrl } : {}),
      ...(endpoints.dedicated.length > 0
        ? {
            endpoints: Object.fromEntries(endpoints.dedicated.map((e) => [e.harness, e.url])),
          }
        : {}),
    })
    return 0
  }
  output.line(`Created OAuth client "${result.clientName}" (${result.clientId})`)
  output.line(`  client_id:     ${result.clientId}`)
  output.line(`  client_secret: ${result.secret}`)
  output.line(`  redirect_uri:  ${result.redirectUri}`)
  output.line(`  secret_file:   ${result.secretFile} (mode 0600)`)
  if (preset) {
    output.line(`  preset:        ${preset.id} (${preset.note})`)
  }
  output.line('')
  output.line('The secret is shown once and is not recoverable. Paste the client ID and secret into')
  output.line('your MCP client\'s manual/advanced OAuth settings (confidential client + PKCE).')
  if (endpoints.mcpUrl) {
    output.line(`MCP endpoint:  ${endpoints.mcpUrl}`)
    if (endpoints.dedicated.length > 0) {
      output.line('Enabled harness endpoints:')
      for (const entry of endpoints.dedicated) {
        output.line(`  ${entry.harness.padEnd(8)} ${entry.url}`)
      }
    }
  }
  output.line(`Export config: rcm client export ${result.clientId} --secret-file ${result.secretFile}`)
  output.line('Revoke with "rcm client revoke <client-id>" if the credential leaks.')
  return 0
}

export interface ClientExportInput {
  clientId: string
  clientName: string
  redirectUri: string
  clientSecret: string
  endpoint: string
  format: ClientExportFormat
}

export function renderClientExport(input: ClientExportInput): string {
  const serverKey = slugify(input.clientName) || 'remote-coding-mcp'
  if (input.format === 'json') {
    return `${JSON.stringify(
      {
        name: input.clientName,
        endpoint: input.endpoint,
        oauth: {
          client_id: input.clientId,
          client_secret: input.clientSecret,
          redirect_uri: input.redirectUri,
          auth_method: 'client_secret_basic',
          pkce: 'S256',
        },
      },
      null,
      2,
    )}\n`
  }
  if (input.format === 'gemini') {
    return `${JSON.stringify(
      {
        mcpServers: {
          [serverKey]: {
            httpUrl: input.endpoint,
            oauth: {
              clientId: input.clientId,
              clientSecret: input.clientSecret,
              redirectUri: input.redirectUri,
            },
          },
        },
      },
      null,
      2,
    )}\n`
  }
  if (input.format === 'claude') {
    return `${JSON.stringify(
      {
        mcpServers: {
          [serverKey]: {
            type: 'http',
            url: input.endpoint,
            oauth: {
              clientId: input.clientId,
              clientSecret: input.clientSecret,
              redirectUri: input.redirectUri,
            },
          },
        },
      },
      null,
      2,
    )}\n`
  }
  if (input.format === 'cursor') {
    return `${JSON.stringify(
      {
        mcpServers: {
          [serverKey]: {
            url: input.endpoint,
            auth: {
              CLIENT_ID: input.clientId,
              CLIENT_SECRET: input.clientSecret,
              REDIRECT_URI: input.redirectUri,
            },
          },
        },
      },
      null,
      2,
    )}\n`
  }
  // codex: TOML snippet for ~/.codex/config.toml
  const tomlEscape = (value: string) => value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  return [
    `[mcp_servers.${serverKey}]`,
    `url = "${tomlEscape(input.endpoint)}"`,
    `oauth_client_id = "${tomlEscape(input.clientId)}"`,
    `oauth_client_secret = "${tomlEscape(input.clientSecret)}"`,
    `oauth_redirect_uri = "${tomlEscape(input.redirectUri)}"`,
    '',
  ].join('\n')
}

function readSecretFromFile(secretFile: string, expectedClientId: string): string {
  const resolved = path.resolve(secretFile)
  let raw: string
  try {
    raw = fs.readFileSync(resolved, 'utf8')
  } catch (error) {
    throw new CliError(`Could not read --secret-file ${resolved}: ${error instanceof Error ? error.message : String(error)}`)
  }
  let parsed: { client_id?: unknown; client_secret?: unknown }
  try {
    parsed = JSON.parse(raw) as { client_id?: unknown; client_secret?: unknown }
  } catch {
    throw new CliError(`--secret-file ${resolved} is not valid JSON.`)
  }
  if (typeof parsed.client_secret !== 'string' || !parsed.client_secret.trim()) {
    throw new CliError(`--secret-file ${resolved} does not contain a non-empty "client_secret".`)
  }
  if (typeof parsed.client_id === 'string' && parsed.client_id !== expectedClientId) {
    throw new CliError(
      `--secret-file ${resolved} belongs to client "${parsed.client_id}", not "${expectedClientId}".`,
      'Pass the secret file matching the exported client.',
    )
  }
  return parsed.client_secret
}

async function runClientExport(argv: readonly string[]): Promise<number> {
  const parsed = parseFlags(argv, {
    ...LAYOUT_FLAGS,
    format: 'string',
    harness: 'string',
    'secret-file': 'string',
    help: 'boolean',
  })
  if (booleanFlag(parsed.flags, 'help')) {
    console.log(clientHelp())
    return 0
  }
  if (parsed.positional.length !== 1) {
    throw new CliError(
      'Usage: rcm client export <id-or-name> [--format json|gemini|claude|codex|cursor] [--harness native|pi|codex|dsh] [--secret-file FILE]',
    )
  }
  const [target] = parsed.positional
  const formatRaw = (stringFlag(parsed.flags, 'format') ?? 'json').trim().toLowerCase()
  if (!VALID_EXPORT_FORMATS.includes(formatRaw as ClientExportFormat)) {
    throw new CliError(
      `Unknown export format "${formatRaw}".`,
      `Supported formats: ${VALID_EXPORT_FORMATS.join(', ')}.`,
    )
  }
  const format = formatRaw as ClientExportFormat

  const harnessRaw = stringFlag(parsed.flags, 'harness')?.trim().toLowerCase()
  if (harnessRaw !== undefined && !VALID_HARNESSES.includes(harnessRaw as HarnessEndpointId)) {
    throw new CliError(
      `Unknown harness "${harnessRaw}".`,
      `Supported harnesses: ${VALID_HARNESSES.join(', ')}.`,
    )
  }
  const harness = harnessRaw as HarnessEndpointId | undefined

  const layout = layoutFromFlags(parsed.flags)
  const clients = await listRegisteredClients(layout)
  const normalized = clients.map((c) => ({
    clientId: c.clientId,
    clientName: c.clientName,
    redirectUri: c.redirectUri,
  }))

  let matched = normalized.find((c) => c.clientId === target)
  if (!matched) {
    const byName = normalized.filter((c) => c.clientName.toLowerCase() === target.toLowerCase())
    if (byName.length > 1) {
      throw new CliError(
        `Multiple OAuth clients match name "${target}": ${byName.map((c) => c.clientId).join(', ')}.`,
        'Pass the exact client ID instead.',
      )
    }
    matched = byName[0]
  }
  if (!matched) {
    throw new CliError(`OAuth client "${target}" not found in ${registryDir(layout)}.`, 'Run "rcm client list" to see registered clients.')
  }

  const secretFile = stringFlag(parsed.flags, 'secret-file')
  const clientSecret = secretFile ? readSecretFromFile(secretFile, matched.clientId) : '<YOUR_CLIENT_SECRET>'
  const endpoints = enabledHarnessEndpoints(layout)
  const base = endpoints.baseUrl ?? '<PUBLIC_BASE_URL>'
  const endpoint = harness ? `${base}/mcp/${harness}` : `${base}/mcp`

  const rendered = renderClientExport({
    clientId: matched.clientId,
    clientName: matched.clientName,
    redirectUri: matched.redirectUri,
    clientSecret,
    endpoint,
    format,
  })
  process.stdout.write(rendered)
  if (!secretFile) {
    console.error(
      `note: client_secret is a placeholder (<YOUR_CLIENT_SECRET>). Pass --secret-file <path> to fill the real secret.`,
    )
  }
  if (!endpoints.baseUrl) {
    console.error('note: PUBLIC_BASE_URL is not configured; replace <PUBLIC_BASE_URL> with your public origin.')
  }
  return 0
}

async function runClientList(argv: readonly string[]): Promise<number> {
  const parsed = parseFlags(argv, { ...LAYOUT_FLAGS, json: 'boolean', help: 'boolean' })
  if (booleanFlag(parsed.flags, 'help')) {
    console.log(clientHelp())
    return 0
  }
  if (parsed.positional.length > 0) unknownPositionals('client list', parsed.positional)
  const output = createOutput(booleanFlag(parsed.flags, 'json'))
  const layout = layoutFromFlags(parsed.flags)
  const clients = await listRegisteredClients(layout)
  const rows = clients.map((client) => ({
    client_id: client.clientId,
    name: client.clientName,
    redirect_uri: client.redirectUri,
    access: client.access,
  }))
  if (parsed.flags.json) {
    output.jsonOut(rows)
    return 0
  }
  if (rows.length === 0) {
    output.line(`No OAuth clients registered in ${registryDir(layout)}.`)
    output.line('Create one with: rcm client create "<name>" "<redirect-uri>"')
    return 0
  }
  const idWidth = Math.max(4, ...rows.map((row) => row.client_id.length))
  const nameWidth = Math.max(4, ...rows.map((row) => row.name.length))
  output.line(`${'ID'.padEnd(idWidth)}  ${'NAME'.padEnd(nameWidth)}  ${'ACCESS'.padEnd(12)}  REDIRECT URI`)
  for (const row of rows) {
    output.line(`${row.client_id.padEnd(idWidth)}  ${row.name.padEnd(nameWidth)}  ${row.access.padEnd(12)}  ${row.redirect_uri}`)
  }
  output.line('')
  output.line('Secrets are stored only as hashes and are never printed by list.')
  return 0
}

function parseClientAccess(value: string): ClientAccess {
  if (value !== 'read-only' && value !== 'development') throw new CliError('Access must be read-only or development.')
  return value
}

export async function setRegisteredClientAccess(layout: Layout, id: string, access: ClientAccess): Promise<void> {
  if (!isRoot() && (isSystemPath(layout.etc) || isSystemPath(registryDir(layout)))) {
    throw new CliError('Changing a system client requires root.', 'Re-run with sudo.')
  }
  await setManualClientAccess(registryDir(layout), id, access)
}

async function runClientAccess(argv: readonly string[]): Promise<number> {
  const parsed = parseFlags(argv, { ...LAYOUT_FLAGS, json: 'boolean', help: 'boolean' })
  if (booleanFlag(parsed.flags, 'help')) { console.log(clientHelp()); return 0 }
  if (parsed.positional.length !== 2) throw new CliError('Usage: rcm client access <client-id> <read-only|development>')
  const [id, value] = parsed.positional
  const access = parseClientAccess(value)
  const layout = layoutFromFlags(parsed.flags)
  await setRegisteredClientAccess(layout, id, access)
  const output = createOutput(booleanFlag(parsed.flags, 'json'))
  if (parsed.flags.json) output.jsonOut({ client_id: id, access })
  else output.line(`OAuth client ${id}: ${access}. No service restart is required.`)
  return 0
}

async function runClientRevoke(argv: readonly string[]): Promise<number> {
  const parsed = parseFlags(argv, { ...LAYOUT_FLAGS, json: 'boolean', yes: 'boolean', help: 'boolean' })
  if (booleanFlag(parsed.flags, 'help')) {
    console.log(clientHelp())
    return 0
  }
  const output = createOutput(booleanFlag(parsed.flags, 'json'))
  if (parsed.positional.length !== 1) throw new CliError('Usage: rcm client revoke <client-id> [--yes]')
  const [clientId] = parsed.positional
  if (!CLIENT_ID.test(clientId)) throw new CliError(`Invalid OAuth client ID "${clientId}".`)
  const layout = layoutFromFlags(parsed.flags)
  if (!isRoot() && isSystemPath(layout.etc)) {
    throw new CliError(`Revoking clients in ${registryDir(layout)} requires root.`, 'Re-run with sudo.')
  }
  const confirmed = await confirmAction(`Revoke OAuth client ${clientId}? Existing grants may need re-approval.`, booleanFlag(parsed.flags, 'yes'))
  if (!confirmed) {
    output.line('Aborted.')
    return 0
  }
  await revokeRegisteredClient(layout, clientId)
  if (parsed.flags.json) {
    output.jsonOut({ revoked: clientId })
    return 0
  }
  output.line(`Revoked OAuth client ${clientId}. No service restart is required.`)
  return 0
}
