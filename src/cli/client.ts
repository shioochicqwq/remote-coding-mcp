import fs from 'node:fs'
import path from 'node:path'
import { CLIENT_ID, validManualRedirect } from '../auth/client-registry.js'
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
  firstLine,
  isRoot,
  octal,
  run,
  slugify,
  statOrNull,
} from './util.js'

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

function privateOutputDirectory(layout: Layout, target: string, output: Output): void {
  const directory = path.dirname(target)
  const stat = statOrNull(directory)
  if (!stat) {
    if (!isRoot() && (isSystemPath(directory) || isSystemPath(layout.etc))) {
      throw new CliError(`Cannot create ${directory} without root.`, 'Re-run with sudo.')
    }
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    fs.chmodSync(directory, 0o700)
    return
  }
  if (!stat.isDirectory()) throw new CliError(`${directory} is not a directory.`)
  if (stat.uid !== currentUid() && !isRoot()) {
    throw new CliError(`${directory} is not owned by you; the credential output directory must be private and yours.`)
  }
  if ((stat.mode & 0o077) !== 0) {
    if (isRoot()) {
      fs.chmodSync(directory, 0o700)
      output.note(`Tightened ${directory} to mode 0700 so the client secret stays private.`)
    } else {
      throw new CliError(`${directory} has mode ${octal(stat.mode)}; the credential output directory must be private (0700).`)
    }
  }
}

export async function createClient(options: {
  layout: Layout
  name: string
  redirectUri: string
  outFile?: string
  output: Output
}): Promise<CreateClientResult> {
  const { layout, output } = options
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
  privateOutputDirectory(layout, outputFile, output)
  const entry = path.join(layout.root, 'dist', 'src', 'index.js')
  if (!fs.existsSync(entry)) {
    throw new CliError(`Build output not found at ${entry}.`, 'Run "npm run build" in a source checkout or reinstall the release.')
  }
  const childEnv: NodeJS.ProcessEnv = { ...process.env }
  for (const key of ['GITHUB_TOKEN', 'GH_TOKEN', 'OAUTH_ADMIN_PASSWORD', 'MCP_BEARER_TOKEN', 'CREDENTIALS_DIRECTORY']) {
    delete childEnv[key]
  }
  const result = await run(
    process.execPath,
    [entry, 'oauth-client', 'create', registryDir(layout), name, options.redirectUri, outputFile],
    { timeoutMs: 30_000, env: childEnv },
  )
  if (result.code !== 0) {
    throw new CliError(
      `Creating the OAuth client failed: ${firstLine(result.stderr) || firstLine(result.stdout) || `exit ${result.code}`}`,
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
  fs.chmodSync(outputFile, 0o600)
  return {
    clientId: record.client_id,
    clientName: typeof record.name === 'string' ? record.name : name,
    redirectUri: typeof record.redirect_uri === 'string' ? record.redirect_uri : options.redirectUri,
    secretFile: outputFile,
    secret: record.client_secret,
  }
}

function mcpUrl(layout: Layout): string | null {
  try {
    const env = loadServerEnv(layout)
    return env.publicBaseUrl ? `${env.publicBaseUrl.replace(/\/+$/, '')}/mcp` : null
  } catch {
    return null
  }
}

export function clientHelp(): string {
  return [
    'Usage:',
    '  rcm client create <name> <redirect-uri> [--out FILE] [--json]',
    '  rcm client list [--json]',
    '  rcm client revoke <client-id> [--yes] [--json]',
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
  if (subcommand === 'list') return runClientList(rest)
  if (subcommand === 'revoke') return runClientRevoke(rest)
  throw new CliError(`Unknown client subcommand "${subcommand}".`, 'Use: rcm client create|list|revoke')
}

async function runClientCreate(argv: readonly string[]): Promise<number> {
  const parsed = parseFlags(argv, { ...LAYOUT_FLAGS, out: 'string', json: 'boolean', help: 'boolean' })
  if (booleanFlag(parsed.flags, 'help')) {
    console.log(clientHelp())
    return 0
  }
  const output = createOutput(booleanFlag(parsed.flags, 'json'))
  if (parsed.positional.length !== 2) {
    throw new CliError('Usage: rcm client create <name> <redirect-uri> [--out FILE]')
  }
  const [name, redirectUri] = parsed.positional
  const layout = layoutFromFlags(parsed.flags)
  const result = await createClient({
    layout,
    name,
    redirectUri,
    outFile: stringFlag(parsed.flags, 'out'),
    output,
  })
  const url = mcpUrl(layout)
  if (parsed.flags.json) {
    output.jsonOut({
      client_id: result.clientId,
      client_name: result.clientName,
      redirect_uri: result.redirectUri,
      secret_file: result.secretFile,
      client_secret: result.secret,
    })
    return 0
  }
  output.line(`Created OAuth client "${result.clientName}" (${result.clientId})`)
  output.line(`  client_id:     ${result.clientId}`)
  output.line(`  client_secret: ${result.secret}`)
  output.line(`  redirect_uri:  ${result.redirectUri}`)
  output.line(`  secret_file:   ${result.secretFile} (mode 0600)`)
  output.line('')
  output.line('The secret is shown once and is not recoverable. Paste the client ID and secret into')
  output.line('your MCP client\'s manual/advanced OAuth settings (confidential client + PKCE).')
  if (url) output.line(`MCP endpoint: ${url}`)
  output.line('Revoke with "rcm client revoke <client-id>" if the credential leaks.')
  return 0
}

interface ListedClient {
  client_id?: unknown
  name?: unknown
  redirect_uri?: unknown
}

async function delegatedList(layout: Layout): Promise<ListedClient[]> {
  const registry = statOrNull(registryDir(layout))
  if (!registry || !registry.isDirectory()) {
    throw new CliError(`OAuth client registry ${registryDir(layout)} does not exist.`, 'Run "sudo rcm setup" to create it, or create a client first.')
  }
  const entry = path.join(layout.root, 'dist', 'src', 'index.js')
  if (!fs.existsSync(entry)) throw new CliError(`Build output not found at ${entry}.`, 'Run "npm run build" or reinstall the release.')
  const childEnv: NodeJS.ProcessEnv = { ...process.env }
  for (const key of ['GITHUB_TOKEN', 'GH_TOKEN', 'OAUTH_ADMIN_PASSWORD', 'MCP_BEARER_TOKEN', 'CREDENTIALS_DIRECTORY']) {
    delete childEnv[key]
  }
  const result = await run(process.execPath, [entry, 'oauth-client', 'list', registryDir(layout)], { timeoutMs: 20_000, env: childEnv })
  if (result.code !== 0) {
    throw new CliError(
      `Listing OAuth clients failed: ${firstLine(result.stderr) || `exit ${result.code}`}`,
      'Check the registry mode (2750 root:remote-coding-mcp) and ownership.',
    )
  }
  try {
    const parsed = JSON.parse(result.stdout) as unknown
    if (!Array.isArray(parsed)) throw new Error('not an array')
    return parsed as ListedClient[]
  } catch {
    throw new CliError('The registry listing was not valid JSON; the registry may be corrupt.')
  }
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
  const clients = await delegatedList(layout)
  const rows = clients.map((client) => ({
    client_id: typeof client.client_id === 'string' ? client.client_id : '',
    name: typeof client.name === 'string' ? client.name : '',
    redirect_uri: typeof client.redirect_uri === 'string' ? client.redirect_uri : '',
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
  output.line(`${'ID'.padEnd(idWidth)}  ${'NAME'.padEnd(nameWidth)}  REDIRECT URI`)
  for (const row of rows) {
    output.line(`${row.client_id.padEnd(idWidth)}  ${row.name.padEnd(nameWidth)}  ${row.redirect_uri}`)
  }
  output.line('')
  output.line('Secrets are stored only as hashes and are never printed by list.')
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
  const entry = path.join(layout.root, 'dist', 'src', 'index.js')
  if (!fs.existsSync(entry)) throw new CliError(`Build output not found at ${entry}.`, 'Run "npm run build" or reinstall the release.')
  const childEnv: NodeJS.ProcessEnv = { ...process.env }
  for (const key of ['GITHUB_TOKEN', 'GH_TOKEN', 'OAUTH_ADMIN_PASSWORD', 'MCP_BEARER_TOKEN', 'CREDENTIALS_DIRECTORY']) {
    delete childEnv[key]
  }
  const result = await run(process.execPath, [entry, 'oauth-client', 'revoke', registryDir(layout), clientId], { timeoutMs: 20_000, env: childEnv })
  if (result.code !== 0) {
    throw new CliError(`Revoking ${clientId} failed: ${firstLine(result.stderr) || `exit ${result.code}`}`)
  }
  if (parsed.flags.json) {
    output.jsonOut({ revoked: clientId })
    return 0
  }
  output.line(`Revoked OAuth client ${clientId}. No service restart is required.`)
  return 0
}
