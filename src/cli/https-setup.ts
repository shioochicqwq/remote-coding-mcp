import { randomUUID } from 'node:crypto'
import dns from 'node:dns/promises'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { formatInstallHint } from './deps.js'
import type { RuntimeProviderId } from '../runtime/provider.js'
import type { Layout } from './layout.js'
import { lookupUser } from './probe.js'
import { normalizeDomain, renderCaddyConfig, renderCloudflaredConfig } from './proxy.js'
import { isLoopbackHostname, parseHealthBody, trustedRootExecutable, validatePublicUrl, type HealthInfo } from './serverenv.js'
import {
  CliError,
  describeHttpError,
  errorMessage,
  firstLine,
  httpRequest,
  isRoot,
  run,
  statOrNull,
  which,
  type CertificateInfo,
  type Output,
  type PromptChoice,
  type Prompter,
} from './util.js'

export type HttpsSetupMethod = 'caddy' | 'cloudflared' | 'existing' | 'manual'

export interface EndpointCheckItem {
  id: 'healthz' | 'oauth-protected-resource' | 'oauth-authorization-server' | 'mcp-unauthorized' | 'runtime-available'
  label: string
  ok: boolean
  status: 'pass' | 'fail' | 'unreachable'
  detail: string
  httpStatus?: number
  hint?: string
}

export interface PublicEndpointVerification {
  origin: string
  ok: boolean
  reachable: boolean
  tlsValid: boolean | null
  certificate?: CertificateInfo
  health: HealthInfo | null
  checks: EndpointCheckItem[]
  summary: string
  nextSteps: string[]
}

export interface VerifyPublicEndpointOptions {
  httpRequestFn?: typeof httpRequest
  timeoutMs?: number
  runtime?: RuntimeProviderId | null
}

const TLS_ERROR_PATTERN = /CERT|TLS|SSL|SELF_SIGNED|ALTNAME|DEPTH_ZERO|UNABLE_TO_VERIFY|ERR_TLS/i

/**
 * Probe a live public (or local test) Remote Coding MCP origin against:
 * 1. TLS + GET /healthz
 * 2. GET /.well-known/oauth-protected-resource
 * 3. GET /.well-known/oauth-authorization-server
 * 4. Unauthorized POST /mcp expecting HTTP 401 + WWW-Authenticate
 */
export async function verifyPublicEndpoint(
  rawOrigin: string,
  options: VerifyPublicEndpointOptions = {},
): Promise<PublicEndpointVerification> {
  let origin = rawOrigin.trim().replace(/\/+$/, '')
  const request = options.httpRequestFn ?? httpRequest
  // Discovery is origin-bound. A redirect is a configuration failure, not a successful probe.
  const req: typeof httpRequest = (url, opts) => request(url, { ...opts, redirects: 0 })
  const mcpPath = options.runtime ? `/mcp/${options.runtime}` : '/mcp'
  const timeoutMs = options.timeoutMs ?? 8_000

  let parsedUrl: URL
  try {
    origin = validatePublicUrl(origin)
    parsedUrl = new URL(origin)
  } catch {
    const failedCheck: EndpointCheckItem = {
      id: 'healthz',
      label: 'Health check (/healthz)',
      ok: false,
      status: 'fail',
      detail: 'Invalid endpoint origin.',
      hint: 'Set PUBLIC_BASE_URL to a canonical HTTPS origin such as https://mcp.example.com.',
    }
    return {
      origin,
      ok: false,
      reachable: false,
      tlsValid: false,
      health: null,
      checks: [failedCheck],
      summary: 'Invalid endpoint origin.',
      nextSteps: ['Run "rcm config" to update your network endpoint.', 'Run "rcm doctor" to re-verify.'],
    }
  }

  const isHttps = parsedUrl.protocol === 'https:'
  const checks: EndpointCheckItem[] = []
  let certificate: CertificateInfo | undefined
  let health: HealthInfo | null = null
  let tlsValid: boolean | null = isHttps ? true : null

  // 1. TLS + /healthz
  try {
    const res = await req(`${origin}/healthz`, { timeoutMs, maxBytes: 64 * 1024 })
    if (res.certificate) certificate = res.certificate
    if (res.status !== 200) {
      checks.push({
        id: 'healthz',
        label: 'Health check (/healthz)',
        ok: false,
        status: 'fail',
        httpStatus: res.status,
        detail: `GET /healthz returned HTTP ${res.status} (expected 200)`,
        hint: 'Verify your reverse proxy forwards /healthz to the loopback server without blocking or rewriting it.',
      })
    } else {
      const parsed = parseHealthBody(res.body)
      if (!parsed || !parsed.ok || parsed.service !== 'remote-coding-mcp') {
        checks.push({
          id: 'healthz',
          label: 'Health check (/healthz)',
          ok: false,
          status: 'fail',
          httpStatus: res.status,
          detail: 'GET /healthz returned 200 but did not identify remote-coding-mcp',
          hint: 'Confirm your domain points to the Remote Coding MCP upstream rather than another service.',
        })
      } else if (certificate && certificate.daysLeft < 0) {
        tlsValid = false
        health = parsed
        checks.push({
          id: 'healthz',
          label: 'Health check (/healthz)',
          ok: false,
          status: 'fail',
          httpStatus: res.status,
          detail: `TLS certificate expired on ${certificate.validTo}`,
          hint: 'Renew your TLS certificate and reload your reverse proxy.',
        })
      } else {
        health = parsed
        const certNote = certificate ? `, TLS valid for ${certificate.daysLeft}d` : ''
        checks.push({
          id: 'healthz',
          label: 'Health check (/healthz)',
          ok: true,
          status: 'pass',
          httpStatus: res.status,
          detail: `OK (version ${parsed.version && /^[0-9A-Za-z.+-]{1,80}$/.test(parsed.version) ? parsed.version : 'unknown'}${certNote})`,
        })
      }
    }
  } catch (error) {
    const described = describeHttpError(error)
    const isTlsErr = TLS_ERROR_PATTERN.test(described)
    if (isTlsErr) tlsValid = false
    checks.push({
      id: 'healthz',
      label: 'Health check (/healthz)',
      ok: false,
      status: isTlsErr ? 'fail' : 'unreachable',
      detail: isTlsErr ? `TLS validation failed (${described})` : `Unreachable (${described})`,
      hint: isTlsErr
        ? 'Check your TLS certificate and DNS record for this domain.'
        : 'Confirm DNS propagation, firewall ports (80/443), and that your reverse proxy or tunnel is running.',
    })
  }

  // 2. OAuth Protected Resource metadata (/.well-known/oauth-protected-resource)
  try {
    const res = await req(`${origin}/.well-known/oauth-protected-resource`, {
      timeoutMs,
      maxBytes: 256 * 1024,
    })
    if (res.status !== 200) {
      checks.push({
        id: 'oauth-protected-resource',
        label: 'OAuth protected resource metadata',
        ok: false,
        status: 'fail',
        httpStatus: res.status,
        detail: `GET /.well-known/oauth-protected-resource returned HTTP ${res.status} (expected 200)`,
        hint: 'Ensure /.well-known/* is forwarded directly to Remote Coding MCP without auth or redirects.',
      })
    } else {
      let valid = false
      let detail = 'Valid OAuth protected resource metadata'
      try {
        const parsed = JSON.parse(res.body) as Record<string, unknown>
        if (parsed.resource === `${origin}/mcp` && Array.isArray(parsed.authorization_servers) &&
            parsed.authorization_servers.length === 1 && parsed.authorization_servers[0] === origin) {
          valid = true
          detail = `OK (resource ${origin}/mcp)`
        } else {
          detail = 'OAuth resource or authorization server does not match this public origin'
        }
      } catch {
        detail = 'Response body is not valid JSON'
      }
      checks.push({
        id: 'oauth-protected-resource',
        label: 'OAuth protected resource metadata',
        ok: valid,
        status: valid ? 'pass' : 'fail',
        httpStatus: res.status,
        detail,
        ...(valid ? {} : { hint: 'Check that your proxy is not serving an HTML error or challenge page for /.well-known/oauth-protected-resource.' }),
      })
    }
  } catch (error) {
    const described = describeHttpError(error)
    const isTlsErr = TLS_ERROR_PATTERN.test(described)
    if (isTlsErr) tlsValid = false
    checks.push({
      id: 'oauth-protected-resource',
      label: 'OAuth protected resource metadata',
      ok: false,
      status: isTlsErr ? 'fail' : 'unreachable',
      detail: isTlsErr ? `TLS validation failed (${described})` : `Unreachable (${described})`,
      hint: 'Verify DNS, TLS, and proxy routing for /.well-known/oauth-protected-resource.',
    })
  }

  // 3. OAuth Authorization Server metadata (/.well-known/oauth-authorization-server)
  try {
    const res = await req(`${origin}/.well-known/oauth-authorization-server`, {
      timeoutMs,
      maxBytes: 256 * 1024,
    })
    if (res.status !== 200) {
      checks.push({
        id: 'oauth-authorization-server',
        label: 'OAuth authorization server metadata',
        ok: false,
        status: 'fail',
        httpStatus: res.status,
        detail: `GET /.well-known/oauth-authorization-server returned HTTP ${res.status} (expected 200)`,
        hint: 'Ensure /.well-known/oauth-authorization-server is forwarded to Remote Coding MCP.',
      })
    } else {
      let valid = false
      let detail = 'Valid OAuth authorization server metadata'
      try {
        const parsed = JSON.parse(res.body) as Record<string, unknown>
        if (parsed.issuer === origin && parsed.authorization_endpoint === `${origin}/oauth/authorize` &&
            parsed.token_endpoint === `${origin}/oauth/token`) {
          valid = true
          detail = `OK (issuer ${origin})`
        } else {
          detail = 'OAuth issuer or endpoints do not match this public origin'
        }
      } catch {
        detail = 'Response body is not valid JSON'
      }
      checks.push({
        id: 'oauth-authorization-server',
        label: 'OAuth authorization server metadata',
        ok: valid,
        status: valid ? 'pass' : 'fail',
        httpStatus: res.status,
        detail,
        ...(valid ? {} : { hint: 'Ensure no proxy or WAF intercepts /.well-known/oauth-authorization-server.' }),
      })
    }
  } catch (error) {
    const described = describeHttpError(error)
    const isTlsErr = TLS_ERROR_PATTERN.test(described)
    if (isTlsErr) tlsValid = false
    checks.push({
      id: 'oauth-authorization-server',
      label: 'OAuth authorization server metadata',
      ok: false,
      status: isTlsErr ? 'fail' : 'unreachable',
      detail: isTlsErr ? `TLS validation failed (${described})` : `Unreachable (${described})`,
      hint: 'Verify DNS, TLS, and proxy routing for /.well-known/oauth-authorization-server.',
    })
  }

  // An unauthenticated challenge alone cannot distinguish a disabled static harness.
  // The live health response must also advertise the selected provider.
  if (options.runtime) {
    const providers = health?.raw.enabled_runtime_providers
    const available = Array.isArray(providers) && providers.includes(options.runtime)
    checks.push({
      id: 'runtime-available', label: 'Selected runtime', ok: available,
      status: available ? 'pass' : 'fail',
      detail: available ? `Live service advertises ${options.runtime}` : `Live service does not advertise ${options.runtime}`,
      ...(available ? {} : { hint: 'Enable the runtime and restart the service; verify the proxy points to the correct instance.' }),
    })
  }
  // 4. Unauthorized POST to the actual selected MCP path -> expect 401 + WWW-Authenticate
  try {
    const res = await req(`${origin}${mcpPath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      timeoutMs,
      maxBytes: 64 * 1024,
    })
    const wwwAuth = String(res.headers['www-authenticate'] ?? '')
    const metadata = /^Bearer\s+resource_metadata="([^"]+)"\s*$/i.exec(wwwAuth)?.[1]
    if (res.status === 401 && metadata === `${origin}/.well-known/oauth-protected-resource`) {
      checks.push({
        id: 'mcp-unauthorized',
        label: `MCP auth challenge (POST ${mcpPath})`,
        ok: true,
        status: 'pass',
        httpStatus: res.status,
        detail: 'OK (HTTP 401 with WWW-Authenticate Bearer challenge)',
      })
    } else if (res.status === 401) {
      checks.push({
        id: 'mcp-unauthorized',
        label: `MCP auth challenge (POST ${mcpPath})`,
        ok: false,
        status: 'fail',
        httpStatus: res.status,
        detail: 'HTTP 401 challenge is missing Bearer resource metadata for this public origin',
        hint: 'Ensure your reverse proxy preserves the WWW-Authenticate response header from Remote Coding MCP.',
      })
    } else {
      checks.push({
        id: 'mcp-unauthorized',
        label: `MCP auth challenge (POST ${mcpPath})`,
        ok: false,
        status: 'fail',
        httpStatus: res.status,
        detail: `POST ${mcpPath} returned HTTP ${res.status} (expected 401)`,
        hint: 'Do not place Cloudflare Access, a browser/JS challenge, or basic auth in front of /mcp* or /oauth/*.',
      })
    }
  } catch (error) {
    const described = describeHttpError(error)
    const isTlsErr = TLS_ERROR_PATTERN.test(described)
    if (isTlsErr) tlsValid = false
    checks.push({
      id: 'mcp-unauthorized',
      label: `MCP auth challenge (POST ${mcpPath})`,
      ok: false,
      status: isTlsErr ? 'fail' : 'unreachable',
      detail: isTlsErr ? `TLS validation failed (${described})` : `Unreachable (${described})`,
      hint: `Verify DNS, TLS, and proxy routing for POST ${mcpPath}.`,
    })
  }

  const ok = checks.every((c) => c.ok)
  const reachable = checks.some((c) => c.status !== 'unreachable')
  const failed = checks.filter((c) => !c.ok)

  const summary = ok
    ? `Public endpoint verified (${origin})`
    : !reachable
      ? `Endpoint ${origin} is not reachable yet (${failed[0]?.detail ?? 'connection failed'})`
      : `Endpoint ${origin} failed ${failed.length} of ${checks.length} checks`

  const nextSteps: string[] = []
  if (!ok) {
    nextSteps.push('Your configuration has been preserved — no reinstall is needed.')
    nextSteps.push('Once DNS/TLS/proxy routing is ready, re-check with: rcm doctor')
    nextSteps.push('To change your endpoint or proxy settings later, run: rcm config')
    nextSteps.push('When ready to connect Gemini, run: rcm connect')
  }

  return {
    origin,
    ok,
    reachable,
    tlsValid,
    ...(certificate ? { certificate } : {}),
    health,
    checks,
    summary,
    nextSteps,
  }
}

export function renderEndpointVerification(verification: PublicEndpointVerification, output: Output, indent = '  '): void {
  for (const check of verification.checks) {
    const icon = check.ok ? '✓' : check.status === 'unreachable' ? '!' : '✗'
    output.line(`${indent}${icon} ${check.label}: ${check.detail}`)
    if (!check.ok && check.hint) {
      output.line(`${indent}  ${check.hint}`)
    }
  }
  if (!verification.ok && verification.nextSteps.length > 0) {
    output.line('')
    for (const step of verification.nextSteps) {
      output.line(`${indent}${step}`)
    }
  }
}

// ---------------------------------------------------------------------------
// Caddy safe import directory detection (never overwrites main Caddyfile)
// ---------------------------------------------------------------------------

/**
 * Inspect a main Caddyfile for a safe `import <dir>/*` or `import <dir>/*.caddy` directive.
 * Returns the resolved directory path only for a readable, trusted main file and an existing import directory.
 * The separate apply step must still validate the target and destination directory.
 */
export function detectCaddyImportDir(caddyfilePath = '/etc/caddy/Caddyfile'): string | null {
  const main = path.resolve(caddyfilePath)
  const baseDir = path.dirname(main)
  let raw: string
  try {
    assertTrustedDirectory(baseDir)
    const stat = targetStat(main)
    if (!stat?.isFile() || !trustedOwner(stat) || (stat.mode & 0o022) !== 0) return null
    const fd = fs.openSync(main, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    try {
      if (!sameFile(stat, fs.fstatSync(fd))) return null
      raw = readProxyConfig(fd, stat).toString('utf8')
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return null
  }
  for (const rawLine of raw.split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const match = /^import\s+(\S+)$/.exec(line)
    if (!match) continue
    const pattern = match[1]!
    // Accept patterns like /etc/caddy/sites-enabled/*, /etc/caddy/conf.d/*.caddy, sites-enabled/*
    const dirMatch = /^(.*)\/\*(?:\.caddy)?$/.exec(pattern)
    if (!dirMatch || !dirMatch[1]) continue
    const candidate = path.resolve(baseDir, dirMatch[1])
    const stat = statOrNull(candidate)
    if (stat && stat.isDirectory()) {
      return candidate
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// Shared interactive HTTPS configuration step (used by rcm setup [4/5] & rcm config)
// ---------------------------------------------------------------------------

interface HttpsSelection {
  readonly method: HttpsSetupMethod
  readonly publicUrl: string
  readonly domain: string | null
  readonly notes: readonly string[]
}

type HttpsAction =
  | { kind: 'caddy-auto'; target: string; caddyfile: string; caddy: string; systemctl: string | null; runuser: string | null; runFn: typeof run; text: string }
  | { kind: 'caddy-manual'; caddyfile: string; text: string }
  | { kind: 'cloudflared'; target: string; text: string; domain: string }
  | { kind: 'instructions'; lines: readonly string[] }

export interface ConfigureHttpsPlan extends HttpsSelection {
  readonly action: HttpsAction
}

export type ConfigureHttpsStepResult = HttpsSelection & (
  | { status: 'applied'; applied: true; snippetPath: string }
  | { status: 'manual'; applied: false; snippetPath: string | null }
  | { status: 'failed'; applied: false; snippetPath: null; error: string }
)

export interface DnsCheckResult {
  domain: string
  resolved: boolean
  addresses: string[]
  error?: string
}

/** Non-fatal DNS lookup check used by domain-first HTTPS setup. */
export async function checkDnsResolution(
  domain: string,
  options: {
    dnsLookupFn?: (hostname: string) => Promise<Array<{ address: string }>>
    timeoutMs?: number
  } = {},
): Promise<DnsCheckResult> {
  const timeoutMs = options.timeoutMs ?? 4_000
  const lookupFn = options.dnsLookupFn ?? ((host: string) => dns.lookup(host, { all: true }))
  try {
    const records = await Promise.race([
      lookupFn(domain),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('DNS lookup timed out')), timeoutMs)),
    ])
    const addresses = [...new Set(records.map((r) => r.address).filter(Boolean))]
    return { domain, resolved: addresses.length > 0, addresses }
  } catch (err) {
    return {
      domain,
      resolved: false,
      addresses: [],
      error: errorMessage(err),
    }
  }
}

export interface ConfigureHttpsStepOptions {
  layout: Layout
  port: number
  prompter: Pick<Prompter, 'ask' | 'askYesNo' | 'choose'>
  output: Output
  existingPublicUrl?: string
  isDarwin?: boolean
  allowPublicMacos?: boolean
  caddyfilePath?: string
  runFn?: typeof run
  whichFn?: (cmd: string) => string | null
  dnsLookupFn?: (hostname: string) => Promise<Array<{ address: string }>>
}

function existingHost(publicUrl?: string): string | undefined {
  if (!publicUrl) return undefined
  try {
    const url = new URL(publicUrl)
    if (isLoopbackHostname(url.hostname)) return undefined
    return url.hostname
  } catch {
    return undefined
  }
}

const CADDY_SNIPPET = 'remote-coding-mcp.caddy'
const CADDY_HEADER = '# Generated by "rcm proxy init caddy" for '
const CLOUDFLARED_HEADER = '# Generated by "rcm proxy init cloudflared" for '
const MAX_PROXY_CONFIG_BYTES = 1024 * 1024
const CADDY_SYSTEM_PATHS = ['/usr/bin/caddy', '/usr/sbin/caddy', '/usr/local/bin/caddy']
const SYSTEMCTL_SYSTEM_PATHS = ['/usr/bin/systemctl', '/bin/systemctl']
const RUNUSER_SYSTEM_PATHS = ['/usr/sbin/runuser', '/sbin/runuser']
const CADDY_USER = 'caddy'

function readProxyConfig(fd: number, stat: fs.Stats): Buffer {
  if (stat.size > MAX_PROXY_CONFIG_BYTES) throw new CliError('Proxy configuration exceeds 1 MiB.')
  const text = Buffer.alloc(stat.size)
  let offset = 0
  while (offset < text.length) {
    const n = fs.readSync(fd, text, offset, text.length - offset, offset)
    if (!n) break
    offset += n
  }
  if (offset !== text.length || !sameFile(stat, fs.fstatSync(fd))) throw new CliError('Proxy configuration changed while being read.')
  return text
}

function targetStat(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function trustedOwner(stat: fs.Stats): boolean {
  return typeof process.getuid !== 'function' || stat.uid === 0 || stat.uid === process.getuid()
}

/** Do not perform privileged path operations below linked or externally writable directories. */
function assertTrustedDirectory(dir: string): void {
  let current = dir
  while (true) {
    const stat = fs.lstatSync(current)
    // A root-owned sticky directory such as /tmp protects entries owned by root/current user.
    const stickyRoot = current !== dir && stat.uid === 0 && (stat.mode & 0o1000) !== 0
    if (!stat.isDirectory() || !trustedOwner(stat) || ((stat.mode & 0o022) !== 0 && !stickyRoot)) {
      throw new CliError(`Unsafe proxy configuration directory: ${current}`)
    }
    const parent = path.dirname(current)
    if (parent === current) return
    current = parent
  }
}

function sameFile(before: fs.Stats | null, after: fs.Stats | null): boolean {
  if (!before || !after) return before === after
  return before.dev === after.dev && before.ino === after.ino && before.mode === after.mode &&
    before.uid === after.uid && before.gid === after.gid && before.nlink === after.nlink &&
    before.size === after.size && before.mtimeMs === after.mtimeMs
}

function readManagedSnippet(target: string, header: string): { stat: fs.Stats; content: Buffer } | null {
  const stat = targetStat(target)
  if (!stat) return null
  if (!stat.isFile() || stat.nlink !== 1 || !trustedOwner(stat) || (stat.mode & 0o022) !== 0) {
    throw new CliError(`Refusing to replace unsafe proxy config at ${target}; expected a trusted regular file with no links.`)
  }
  const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    if (!sameFile(stat, fs.fstatSync(fd))) throw new CliError(`Proxy config changed while reading ${target}.`)
    const content = readProxyConfig(fd, stat)
    if (!content.subarray(0, header.length).equals(Buffer.from(header))) {
      throw new CliError(`Refusing to replace a file not managed by rcm: ${target}`)
    }
    return { stat, content }
  } finally {
    fs.closeSync(fd)
  }
}

function replaceSnippet(target: string, content: string | Buffer, expected: fs.Stats | null, metadata = expected): fs.Stats {
  // Caddy's wildcard imports skip dotfiles; the temporary file must not be imported.
  const staged = path.join(path.dirname(target), `.${path.basename(target)}.rcm-${randomUUID()}.tmp`)
  const fd = fs.openSync(staged, 'wx', 0o600)
  let installed = false
  try {
    let stat: fs.Stats
    try {
      fs.writeFileSync(fd, content)
      if (process.platform !== 'win32') {
        if (metadata) {
          const current = fs.fstatSync(fd)
          if (current.uid !== metadata.uid || current.gid !== metadata.gid) fs.fchownSync(fd, metadata.uid, metadata.gid)
        }
        fs.fchmodSync(fd, metadata ? metadata.mode & 0o7777 : 0o644)
      }
      fs.fsyncSync(fd)
      stat = fs.fstatSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    if (!sameFile(expected, targetStat(target))) throw new CliError(`Proxy config changed before replacing ${target}.`)
    fs.renameSync(staged, target)
    installed = true
    return stat
  } finally {
    if (!installed) fs.unlinkSync(staged)
  }
}

function printSnippet(output: Output, label: string, text: string): void {
  output.line(`  ${label} (not written to disk):`)
  output.line('')
  output.line(text.trimEnd())
  output.line('')
}

function caddyCommandEnvironment(): NodeJS.ProcessEnv {
  if (isRoot()) return { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', HOME: os.userInfo().homedir }
  const env: NodeJS.ProcessEnv = {}
  for (const key of ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'SystemRoot']) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  return env
}

async function applyCaddy(
  action: Extract<HttpsAction, { kind: 'caddy-auto' }>,
  selection: HttpsSelection,
  output: Output,
  activateOrigin?: (publicUrl: string) => Promise<void>,
): Promise<ConfigureHttpsStepResult> {
  const { target, caddyfile, caddy, systemctl, runuser, runFn, text } = action
  const fail = (error: string): ConfigureHttpsStepResult => ({ ...selection, status: 'failed', applied: false, snippetPath: null, error })
  const runCommand = async (command: string, args: readonly string[], label: string): Promise<void> => {
    let result
    try {
      result = await runFn(command, args, { timeoutMs: 15_000, env: caddyCommandEnvironment() })
    } catch (error) {
      throw new CliError(`${label} failed: ${errorMessage(error)}`)
    }
    if (result.timedOut || result.code !== 0) {
      throw new CliError(`${label} failed: ${result.timedOut ? 'timed out' : firstLine(result.stderr) || firstLine(result.stdout) || `exit ${result.code}`}`)
    }
  }
  // Interpreting a Caddyfile can import and run Caddy actions, so never parse it as root.
  const validate = () => runuser
    ? runCommand(runuser, ['-u', CADDY_USER, '--', caddy, 'validate', '--config', caddyfile], 'caddy validate')
    : runCommand(caddy, ['validate', '--config', caddyfile], 'caddy validate')
  const reload = () => {
    if (systemctl) return runCommand(systemctl, ['reload', 'caddy'], 'Caddy reload')
    if (runuser) throw new CliError('Caddy reload needs systemctl when running as root.')
    return runCommand(caddy, ['reload', '--config', caddyfile], 'Caddy reload')
  }

  let prior: ReturnType<typeof readManagedSnippet>
  let installed: fs.Stats
  try {
    const importDir = path.dirname(target)
    if (path.basename(target) !== CADDY_SNIPPET || target === caddyfile || detectCaddyImportDir(caddyfile) !== importDir) {
      throw new CliError(`Caddy import target is no longer safe or active: ${target}`)
    }
    assertTrustedDirectory(importDir)
    prior = readManagedSnippet(target, CADDY_HEADER)
    installed = replaceSnippet(target, text, prior?.stat ?? null)
  } catch (error) {
    return fail(`Could not write ${target}: ${errorMessage(error)}`)
  }

  let reloadAttempted = false
  try {
    await validate()
    reloadAttempted = true
    await reload()
    // If the backend cannot activate the new origin, revert the proxy edit too.
    await activateOrigin?.(selection.publicUrl)
  } catch (error) {
    const failure = errorMessage(error)
    try {
      assertTrustedDirectory(path.dirname(target))
      if (prior) replaceSnippet(target, prior.content, installed, prior.stat)
      else {
        if (!sameFile(installed, targetStat(target))) throw new CliError(`Proxy config changed before removing ${target}.`)
        fs.unlinkSync(target)
      }
    } catch (rollbackError) {
      return fail(`${failure}. Could not roll back ${target}: ${errorMessage(rollbackError)}. Inspect it manually before reloading Caddy.`)
    }
    if (!reloadAttempted) return fail(`${failure}. Reverted the Caddy snippet on disk; Caddy was not reloaded.`)
    try {
      await reload()
      return fail(`${failure}. Reverted the Caddy snippet on disk and Caddy reported a successful reload of the previous configuration.`)
    } catch (rollbackError) {
      return fail(`${failure}. Reverted the Caddy snippet on disk, but restoring the running configuration could not be confirmed: ${errorMessage(rollbackError)}.`)
    }
  }

  output.line(`  ✓ Wrote ${target}, validated, and reloaded Caddy`)
  return { ...selection, status: 'applied', applied: true, snippetPath: target }
}

/** Execute the confirmed plan. Collection alone never writes a config or runs proxy commands. */
export async function applyConfigureHttpsStep(
  plan: ConfigureHttpsPlan,
  { output, activateOrigin }: { output: Output; activateOrigin?: (publicUrl: string) => Promise<void> },
): Promise<ConfigureHttpsStepResult> {
  const { action, ...selection } = plan
  if (action.kind === 'caddy-auto') return applyCaddy(action, selection, output, activateOrigin)
  try {
    await activateOrigin?.(selection.publicUrl)
  } catch (error) {
    return { ...selection, status: 'failed', applied: false, snippetPath: null, error: errorMessage(error) }
  }

  let snippetPath: string | null = null
  if (action.kind === 'caddy-manual') {
    // Writing a standalone file could activate an existing direct or wildcard import.
    printSnippet(output, 'Manual Caddy snippet', action.text)
    output.line(`  Include the site block above in your Caddy configuration (${action.caddyfile}).`)
    output.line(`  Validate with caddy validate --config ${action.caddyfile}, then reload Caddy.`)
  } else if (action.kind === 'cloudflared') {
    try {
      assertTrustedDirectory(path.dirname(action.target))
      const prior = readManagedSnippet(action.target, CLOUDFLARED_HEADER)
      if (!prior?.content.equals(Buffer.from(action.text))) replaceSnippet(action.target, action.text, prior?.stat ?? null)
      snippetPath = action.target
      output.line(`  ✓ Generated Cloudflare Tunnel config template at ${snippetPath}`)
    } catch (error) {
      output.line(`  ! Could not write the Cloudflare Tunnel template (${errorMessage(error)}).`)
      printSnippet(output, 'Cloudflare Tunnel config template', action.text)
    }
    output.line('  Complete these Cloudflare steps in your account to finish tunnel routing:')
    output.line('    1. cloudflared tunnel login')
    output.line('    2. cloudflared tunnel create remote-coding-mcp')
    output.line(`    3. cloudflared tunnel route dns remote-coding-mcp ${action.domain}`)
    output.line(`    4. Replace <tunnel-id> in ${snippetPath ?? 'the template above'}, install to /etc/cloudflared/config.yml, and start cloudflared`)
    output.line('  IMPORTANT: Do NOT enable Cloudflare Access, JS Challenge, or Managed Challenge on /mcp* or /oauth/*.')
  } else {
    for (const line of action.lines) output.line(line)
  }
  return { ...selection, status: 'manual', applied: false, snippetPath }
}

/** Collect an HTTPS plan; defer all writes and proxy commands until the caller confirms. */
export async function runConfigureHttpsStep(options: ConfigureHttpsStepOptions): Promise<ConfigureHttpsPlan> {
  const { layout, port, prompter, output } = options
  const isDarwin = options.isDarwin ?? process.platform === 'darwin'
  const whichFn = options.whichFn ?? which
  // Injected commands are only used with an injected runner, never for real privileged execution.
  const privileged = isRoot() && (options.runFn === undefined || options.runFn === run)
  const findCaddy = () => privileged ? trustedRootExecutable(CADDY_SYSTEM_PATHS) : whichFn('caddy')
  const findSystemctl = () => privileged ? trustedRootExecutable(SYSTEMCTL_SYSTEM_PATHS) : whichFn('systemctl')
  // Root must not parse a Caddyfile with Caddy itself: imports can run actions. Validate as the
  // package-managed unprivileged service account instead, and reload only through systemd.
  const findRunuser = () => privileged ? trustedRootExecutable(RUNUSER_SYSTEM_PATHS) : null
  const caddyServiceAccount = () => {
    const found = lookupUser(CADDY_USER)
    return found && found.uid !== 0 ? found : null
  }
  const caddyfile = path.resolve(options.caddyfilePath ?? '/etc/caddy/Caddyfile')
  const askOrigin = async (question: string, suggestion?: string, loopbackOnly = false): Promise<string> => {
    while (true) {
      const rawUrl = await prompter.ask(question, suggestion)
      try {
        const origin = validatePublicUrl(rawUrl)
        if (loopbackOnly && !isLoopbackHostname(new URL(origin).hostname)) throw new CliError('macOS LaunchAgent requires a loopback origin.')
        return origin
      } catch (error) {
        output.warn(errorMessage(error))
        if (error instanceof CliError && error.hint) output.line(`  ${error.hint}`)
      }
    }
  }

  let existingOrigin: string | undefined
  try {
    if (options.existingPublicUrl) existingOrigin = validatePublicUrl(options.existingPublicUrl)
  } catch {
    // An invalid previous value is not a suitable default for the prompt.
  }
  if (process.platform === 'android') {
    const publicUrl = await askOrigin('HTTPS origin (configure your own reverse proxy or tunnel)', existingOrigin ?? `http://127.0.0.1:${port}`)
    return {
      method: 'existing', publicUrl, domain: null, notes: ['Termux uses a manually managed HTTPS proxy or tunnel.'],
      action: { kind: 'instructions', lines: [`Forward to http://127.0.0.1:${port}; do not expose the HTTP listener directly.`] },
    }
  }
  if (isDarwin && options.allowPublicMacos) {
    const publicUrl = await askOrigin('Fixed HTTPS origin (configure your own TLS proxy/tunnel)', existingOrigin ?? `http://127.0.0.1:${port}`)
    return {
      method: 'existing', publicUrl, domain: null,
      notes: ['macOS uses a manually managed fixed origin. Full access is not a sandbox.'],
      action: { kind: 'instructions', lines: [`Forward to http://127.0.0.1:${port}; never expose the HTTP listener directly.`] },
    }
  }
  if (isDarwin) {
    const defaultOrigin = existingOrigin && isLoopbackHostname(new URL(existingOrigin).hostname)
      ? existingOrigin
      : `http://127.0.0.1:${port}`
    const publicUrl = await askOrigin('Local loopback origin', defaultOrigin, true)
    output.line(`  ✓ Selected endpoint origin: ${publicUrl}`)
    return {
      method: 'existing', publicUrl, domain: null, notes: ['macOS LaunchAgent uses a loopback origin.'],
      action: { kind: 'instructions', lines: [] },
    }
  }

  // Domain-first HTTPS setup: ask for the public domain first, check DNS, detect existing proxies.
  let domain: string
  let publicUrl: string
  while (true) {
    const raw = await prompter.ask('Public domain or origin (e.g. mcp.example.com)', existingOrigin)
    try {
      const trimmed = raw.trim() || existingOrigin || ''
      // Allow operator to paste a full https:// origin or a bare domain
      if (/^https?:\/\//i.test(trimmed)) {
        publicUrl = validatePublicUrl(trimmed)
        domain = new URL(publicUrl).hostname
      } else {
        domain = normalizeDomain(trimmed)
        if (domain.length > 253 || !domain.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
          throw new CliError('Use a bare DNS hostname such as mcp.example.com.')
        }
        publicUrl = validatePublicUrl(`https://${domain}`)
      }
      break
    } catch (error) {
      output.warn(errorMessage(error))
    }
  }

  const endpoint = new URL(publicUrl)
  if (isLoopbackHostname(domain)) {
    output.line(`  ✓ Selected local endpoint origin: ${publicUrl}`)
    return {
      method: 'existing', publicUrl, domain: null, notes: [],
      action: { kind: 'instructions', lines: [] },
    }
  }

  // Auto-check DNS resolution (non-fatal if not propagated yet).
  const dnsCheck = await checkDnsResolution(domain, { dnsLookupFn: options.dnsLookupFn })
  if (dnsCheck.resolved) {
    output.line(`  ✓ DNS record found (${dnsCheck.addresses.slice(0, 2).join(', ')})`)
  } else {
    output.line(`  ! No DNS record found for ${domain} yet (${dnsCheck.error ?? 'not resolved'})`)
  }

  // Detect existing reverse proxies and recommend the best fit
  const caddy = findCaddy()
  const cloudflared = whichFn('cloudflared')
  const existingCloudflaredConfig = ['/etc/cloudflared/config.yml', path.join(os.homedir(), '.cloudflared', 'config.yml')].find((file) => statOrNull(file))
  const caddyImportDir = caddy ? detectCaddyImportDir(caddyfile) : null

  if (caddy) {
    output.line(`  ✓ Existing Caddy installation detected (${caddy}${caddyImportDir ? `, import dir: ${caddyImportDir}` : ''})`)
  }
  if (cloudflared) {
    output.line(`  ✓ Existing Cloudflare Tunnel (cloudflared) detected (${cloudflared})`)
  }

  // A generated Cloudflare Tunnel route serves the normal HTTPS port, not a custom one.
  const recommendedMethod: HttpsSetupMethod = endpoint.port ? 'existing' : caddy ? 'caddy' : cloudflared ? 'cloudflared' : 'caddy'
  const choices: PromptChoice<HttpsSetupMethod>[] = [
    {
      value: 'caddy',
      label: caddy ? 'Use existing Caddy (recommended)' : 'Configure HTTPS with Caddy',
      detail: caddy ? `detected at ${caddy}` : 'automatic TLS reverse proxy',
    },
    {
      value: 'cloudflared',
      label: cloudflared && !caddy ? 'Use Cloudflare Tunnel (recommended)' : 'Use Cloudflare Tunnel',
      detail: cloudflared ? `detected at ${cloudflared}` : 'no public ports required',
    },
    { value: 'existing', label: 'Use another existing reverse proxy', detail: 'nginx / Traefik / load balancer' },
    { value: 'manual', label: 'Configure manually later', detail: 'save URL and set up proxy later' },
  ]
  const method = await prompter.choose<HttpsSetupMethod>(
    'How should HTTPS be served for this domain?',
    endpoint.port ? choices.filter((choice) => choice.value !== 'cloudflared') : choices,
    recommendedMethod,
  )

  if (method === 'caddy' || method === 'cloudflared') {
    let action: HttpsAction
    let notes: string[]
    if (method === 'caddy') {
      const text = renderCaddyConfig(endpoint.host, port)
      if (!caddy) output.line(`  ! No ${privileged ? 'trusted system' : 'PATH'} Caddy executable found. ${formatInstallHint('caddy')}`)
      const target = caddyImportDir ? path.join(caddyImportDir, CADDY_SNIPPET) : null
      const runuser = findRunuser()
      const systemctl = findSystemctl()
      // A privileged automatic apply needs the package-managed service identity; otherwise the
      // only safe option is to hand the operator a snippet to install and validate themselves.
      const autoApplyUnavailable = privileged && (!runuser || !systemctl || !caddyServiceAccount())
      if (autoApplyUnavailable) {
        output.line(
          '  ! Automatic Caddy apply needs the "caddy" service account, runuser and systemctl; ' +
            'nothing was written. Follow the manual steps below with your own Caddy installation.',
        )
      }
      if (caddy && target && !autoApplyUnavailable && await prompter.askYesNo(`Use existing Caddy? (Write ${target}, validate, and reload when applied)`, true)) {
        action = { kind: 'caddy-auto', target, caddyfile, caddy, systemctl, runuser, runFn: options.runFn ?? run, text }
        notes = []
      } else {
        action = { kind: 'caddy-manual', caddyfile, text }
        notes = ['Include the generated Caddy snippet, run "caddy validate", then reload Caddy.']
      }
    } else {
      output.line(cloudflared ? `  ✓ cloudflared detected at ${cloudflared}` : `  ! cloudflared is not installed on PATH. ${formatInstallHint('cloudflared')}`)
      if (existingCloudflaredConfig) output.line(`  ✓ Existing cloudflared config detected at ${existingCloudflaredConfig} (left untouched)`)
      action = {
        kind: 'cloudflared', domain, text: renderCloudflaredConfig(domain, port),
        target: path.join(layout.etc, 'cloudflared-remote-coding-mcp.yml'),
      }
      notes = [
        'Complete Cloudflare Tunnel login, tunnel creation, and DNS routing, then run "rcm doctor".',
        'Do NOT enable Cloudflare Access or JS/Managed Challenge on /mcp* or /oauth/*.',
      ]
    }
    output.line(`  ✓ Selected endpoint origin: ${publicUrl}`)
    return { method, publicUrl, domain, notes, action }
  }

  const upstream = `http://127.0.0.1:${port}`
  output.line(`  ✓ Selected endpoint origin: ${publicUrl}`)
  return {
    method,
    publicUrl,
    domain: existingHost(publicUrl) ?? domain,
    notes: [method === 'existing'
      ? `Forward ${publicUrl} to ${upstream} with streaming enabled and no JS challenge.`
      : `Configure HTTPS reverse proxy to ${upstream}, then run "rcm doctor".`],
    action: {
      kind: 'instructions',
      lines: method === 'existing' ? [
        `  Configure your reverse proxy to forward ${publicUrl} -> ${upstream}:`,
        '    - Forward /healthz, /.well-known/*, /oauth/*, and /mcp* directly',
        '    - Disable response buffering for streaming MCP responses (e.g. flush_interval -1 / proxy_buffering off)',
        '    - Do NOT place a browser login or JS/bot challenge in front of /mcp* or /oauth/*',
      ] : [
        '  Next steps when you are ready to set up HTTPS:',
        '    - Generate a reverse proxy config: rcm proxy init caddy | cloudflared | tailscale',
        '    - Update or verify anytime:        rcm config / rcm doctor',
      ],
    },
  }
}
