import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { formatInstallHint } from './deps.js'
import type { Layout } from './layout.js'
import { normalizeDomain, renderCaddyConfig, renderCloudflaredConfig } from './proxy.js'
import { isLoopbackHostname, parseHealthBody, validatePublicUrl, type HealthInfo } from './serverenv.js'
import {
  CliError,
  describeHttpError,
  firstLine,
  httpRequest,
  readFileSyncOrNull,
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
  id: 'healthz' | 'oauth-protected-resource' | 'oauth-authorization-server' | 'mcp-unauthorized'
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
  const origin = rawOrigin.trim().replace(/\/+$/, '')
  const req = options.httpRequestFn ?? httpRequest
  const timeoutMs = options.timeoutMs ?? 8_000

  let parsedUrl: URL
  try {
    parsedUrl = new URL(origin)
  } catch {
    const failedCheck: EndpointCheckItem = {
      id: 'healthz',
      label: 'Health check (/healthz)',
      ok: false,
      status: 'fail',
      detail: `Invalid origin URL "${rawOrigin}"`,
      hint: 'Set PUBLIC_BASE_URL to a canonical HTTPS origin such as https://mcp.example.com.',
    }
    return {
      origin,
      ok: false,
      reachable: false,
      tlsValid: false,
      health: null,
      checks: [failedCheck],
      summary: `Invalid endpoint origin "${rawOrigin}"`,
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
          detail: `OK (version ${parsed.version ?? 'unknown'}${certNote})`,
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
        if (typeof parsed.resource === 'string' && Array.isArray(parsed.authorization_servers) && parsed.authorization_servers.length > 0) {
          valid = true
          detail = `OK (resource ${parsed.resource})`
        } else {
          detail = 'Metadata JSON is missing "resource" or "authorization_servers"'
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
        if (typeof parsed.authorization_endpoint === 'string' && typeof parsed.token_endpoint === 'string') {
          valid = true
          detail = `OK (issuer ${typeof parsed.issuer === 'string' ? parsed.issuer : origin})`
        } else {
          detail = 'Metadata JSON is missing "authorization_endpoint" or "token_endpoint"'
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

  // 4. Unauthorized POST /mcp -> expect 401 + WWW-Authenticate
  try {
    const res = await req(`${origin}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      timeoutMs,
      maxBytes: 64 * 1024,
    })
    const wwwAuth = String(res.headers['www-authenticate'] ?? '')
    if (res.status === 401 && wwwAuth.toLowerCase().includes('bearer')) {
      checks.push({
        id: 'mcp-unauthorized',
        label: 'MCP auth challenge (POST /mcp)',
        ok: true,
        status: 'pass',
        httpStatus: res.status,
        detail: 'OK (HTTP 401 with WWW-Authenticate Bearer challenge)',
      })
    } else if (res.status === 401) {
      checks.push({
        id: 'mcp-unauthorized',
        label: 'MCP auth challenge (POST /mcp)',
        ok: false,
        status: 'fail',
        httpStatus: res.status,
        detail: 'POST /mcp returned HTTP 401 but WWW-Authenticate Bearer header is missing',
        hint: 'Ensure your reverse proxy preserves the WWW-Authenticate response header from Remote Coding MCP.',
      })
    } else {
      checks.push({
        id: 'mcp-unauthorized',
        label: 'MCP auth challenge (POST /mcp)',
        ok: false,
        status: 'fail',
        httpStatus: res.status,
        detail: `POST /mcp returned HTTP ${res.status} (expected 401)`,
        hint: 'Do not place Cloudflare Access, a browser/JS challenge, or basic auth in front of /mcp* or /oauth/*.',
      })
    }
  } catch (error) {
    const described = describeHttpError(error)
    const isTlsErr = TLS_ERROR_PATTERN.test(described)
    if (isTlsErr) tlsValid = false
    checks.push({
      id: 'mcp-unauthorized',
      label: 'MCP auth challenge (POST /mcp)',
      ok: false,
      status: isTlsErr ? 'fail' : 'unreachable',
      detail: isTlsErr ? `TLS validation failed (${described})` : `Unreachable (${described})`,
      hint: 'Verify DNS, TLS, and proxy routing for POST /mcp.',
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
 * Returns the resolved directory path only if the directive exists and the directory is present.
 * Never returns the main Caddyfile itself.
 */
export function detectCaddyImportDir(caddyfilePath = '/etc/caddy/Caddyfile'): string | null {
  const raw = readFileSyncOrNull(caddyfilePath)
  if (!raw) return null
  const baseDir = path.dirname(caddyfilePath)
  for (const rawLine of raw.split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const match = /^import\s+(\S+)$/.exec(line)
    if (!match) continue
    const pattern = match[1]!
    // Accept patterns like /etc/caddy/sites-enabled/*, /etc/caddy/conf.d/*.caddy, sites-enabled/*
    const dirMatch = /^(.*)\/\*(?:\.caddy)?$/.exec(pattern)
    if (!dirMatch || !dirMatch[1]) continue
    const candidate = path.isAbsolute(dirMatch[1]) ? dirMatch[1] : path.resolve(baseDir, dirMatch[1])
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

export interface ConfigureHttpsStepResult {
  method: HttpsSetupMethod
  publicUrl: string
  domain: string | null
  snippetPath: string | null
  applied: boolean
  notes: string[]
}

export interface ConfigureHttpsStepOptions {
  layout: Layout
  port: number
  prompter: Pick<Prompter, 'ask' | 'askYesNo' | 'choose'>
  output: Output
  existingPublicUrl?: string
  isDarwin?: boolean
  caddyfilePath?: string
  runFn?: typeof run
  whichFn?: (cmd: string) => string | null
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

function writeSnippetSafely(targetPath: string, content: string): boolean {
  try {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true })
    fs.writeFileSync(targetPath, content, { mode: 0o644 })
    return true
  } catch {
    return false
  }
}

export async function runConfigureHttpsStep(options: ConfigureHttpsStepOptions): Promise<ConfigureHttpsStepResult> {
  const { layout, port, prompter, output } = options
  const isDarwin = options.isDarwin ?? process.platform === 'darwin'
  const runFn = options.runFn ?? run
  const whichFn = options.whichFn ?? ((cmd: string) => which(cmd))
  const caddyfilePath = options.caddyfilePath ?? '/etc/caddy/Caddyfile'

  if (isDarwin) {
    const suggested = `http://127.0.0.1:${port}`
    let resolved: string | null = null
    while (!resolved) {
      const rawUrl = await prompter.ask('Local loopback origin', suggested)
      try {
        resolved = validatePublicUrl(rawUrl)
      } catch (error) {
        output.warn(error instanceof CliError ? error.message : String(error))
        if (error instanceof CliError && error.hint) output.line(`  ${error.hint}`)
      }
    }
    output.line(`  ✓ Endpoint origin: ${resolved}`)
    return {
      method: 'existing',
      publicUrl: resolved,
      domain: null,
      snippetPath: null,
      applied: false,
      notes: ['macOS LaunchAgent uses a loopback origin.'],
    }
  }

  const caddyBin = whichFn('caddy')
  const cloudflaredBin = whichFn('cloudflared')

  const choices: PromptChoice<HttpsSetupMethod>[] = [
    {
      value: 'caddy',
      label: 'Configure HTTPS with Caddy',
      detail: caddyBin ? `detected at ${caddyBin}` : 'automatic TLS reverse proxy',
    },
    {
      value: 'cloudflared',
      label: 'Use Cloudflare Tunnel',
      detail: cloudflaredBin ? `detected at ${cloudflaredBin}` : 'no public ports required',
    },
    {
      value: 'existing',
      label: 'Use an existing HTTPS endpoint',
      detail: 'nginx / Traefik / load balancer',
    },
    {
      value: 'manual',
      label: 'Configure manually',
      detail: 'save URL and set up proxy later',
    },
  ]

  const method = await prompter.choose<HttpsSetupMethod>(
    'How should clients reach Remote Coding MCP over HTTPS?',
    choices,
    'caddy',
  )

  const defaultDomain = existingHost(options.existingPublicUrl)

  if (method === 'caddy') {
    let domain: string | null = null
    while (!domain) {
      const raw = await prompter.ask('Public domain for Caddy (e.g. mcp.example.com)', defaultDomain)
      try {
        domain = normalizeDomain(raw)
      } catch (error) {
        output.warn(error instanceof CliError ? error.message : String(error))
      }
    }
    const publicUrl = validatePublicUrl(`https://${domain}`)
    const snippet = renderCaddyConfig(domain, port)
    const notes: string[] = []

    if (!caddyBin) {
      output.line(`  ! Caddy is not installed on PATH. ${formatInstallHint('caddy')}`)
    } else {
      const systemctl = whichFn('systemctl')
      if (systemctl) {
        const svc = await runFn(systemctl, ['is-active', 'caddy'], { timeoutMs: 5_000 })
        output.line(`  ${svc.code === 0 ? '✓' : '!'} Caddy service status: ${svc.stdout.trim() || (svc.code === 0 ? 'active' : 'inactive')}`)
      }
    }

    const importDir = detectCaddyImportDir(caddyfilePath)
    let snippetPath: string | null = null
    let applied = false

    if (caddyBin && importDir) {
      const candidatePath = path.join(importDir, 'remote-coding-mcp.caddy')
      output.line(`  Detected safe Caddy import directory: ${importDir}`)
      const applyNow = await prompter.askYesNo(
        `Write ${candidatePath}, validate with "caddy validate", and reload Caddy?`,
        true,
      )
      if (applyNow) {
        const hadPrior = fs.existsSync(candidatePath)
        const priorContent = hadPrior ? readFileSyncOrNull(candidatePath) : null
        const wrote = writeSnippetSafely(candidatePath, snippet)
        if (!wrote) {
          output.warn(`Could not write ${candidatePath} (check permissions).`)
        } else {
          const validate = await runFn(caddyBin, ['validate', '--config', caddyfilePath], { timeoutMs: 15_000 })
          if (validate.code !== 0) {
            // Roll back the snippet so we never leave Caddy in a broken state
            try {
              if (hadPrior && priorContent !== null) fs.writeFileSync(candidatePath, priorContent, 'utf8')
              else fs.rmSync(candidatePath, { force: true })
            } catch {
              // ignore rollback errors
            }
            output.warn(`caddy validate failed: ${firstLine(validate.stderr) || firstLine(validate.stdout) || `exit ${validate.code}`}`)
            output.line('  Reverted Caddy snippet; your existing Caddy configuration was left untouched.')
          } else {
            snippetPath = candidatePath
            const systemctl = whichFn('systemctl')
            const reload = systemctl
              ? await runFn(systemctl, ['reload', 'caddy'], { timeoutMs: 15_000 })
              : await runFn(caddyBin, ['reload', '--config', caddyfilePath], { timeoutMs: 15_000 })
            if (reload.code === 0) {
              applied = true
              output.line(`  ✓ Wrote ${candidatePath}, validated, and reloaded Caddy`)
            } else {
              output.warn(`Wrote and validated ${candidatePath}, but reloading Caddy failed: ${firstLine(reload.stderr) || `exit ${reload.code}`}`)
              notes.push('Reload Caddy manually: sudo systemctl reload caddy')
            }
          }
        }
      }
    }

    if (!applied && !snippetPath) {
      const fallbackPath = path.join(layout.etc, 'caddy-remote-coding-mcp.caddy')
      if (writeSnippetSafely(fallbackPath, snippet)) {
        snippetPath = fallbackPath
        output.line(`  ✓ Generated standalone Caddy snippet at ${fallbackPath}`)
      } else {
        output.line('  Generated Caddy snippet (not written to disk):')
        output.line('')
        output.line(snippet.trimEnd())
        output.line('')
      }
      output.line('  Note: Existing /etc/caddy/Caddyfile was not modified automatically.')
      output.line('  To enable it safely:')
      if (snippetPath) {
        output.line(`    1. Add "import ${snippetPath}" to /etc/caddy/Caddyfile (or copy it into your Caddy import directory)`)
      } else {
        output.line('    1. Include the site block above in your Caddy configuration')
      }
      output.line('    2. Validate: sudo caddy validate --config /etc/caddy/Caddyfile')
      output.line('    3. Reload:   sudo systemctl reload caddy')
      notes.push('Include the generated Caddy snippet, run "caddy validate", then reload Caddy.')
    }

    output.line(`  ✓ Endpoint origin: ${publicUrl}`)
    return { method, publicUrl, domain, snippetPath, applied, notes }
  }

  if (method === 'cloudflared') {
    let domain: string | null = null
    while (!domain) {
      const raw = await prompter.ask('Public domain for Cloudflare Tunnel (e.g. mcp.example.com)', defaultDomain)
      try {
        domain = normalizeDomain(raw)
      } catch (error) {
        output.warn(error instanceof CliError ? error.message : String(error))
      }
    }
    const publicUrl = validatePublicUrl(`https://${domain}`)
    const configText = renderCloudflaredConfig(domain, port)
    const notes: string[] = []

    if (cloudflaredBin) {
      output.line(`  ✓ cloudflared detected at ${cloudflaredBin}`)
    } else {
      output.line(`  ! cloudflared is not installed on PATH. ${formatInstallHint('cloudflared')}`)
    }

    const existingCfConfig = statOrNull('/etc/cloudflared/config.yml')
      ? '/etc/cloudflared/config.yml'
      : statOrNull(path.join(os.homedir(), '.cloudflared', 'config.yml'))
        ? path.join(os.homedir(), '.cloudflared', 'config.yml')
        : null
    if (existingCfConfig) {
      output.line(`  ✓ Existing cloudflared config detected at ${existingCfConfig} (left untouched)`)
    }

    const fallbackPath = path.join(layout.etc, 'cloudflared-remote-coding-mcp.yml')
    let snippetPath: string | null = null
    if (writeSnippetSafely(fallbackPath, configText)) {
      snippetPath = fallbackPath
      output.line(`  ✓ Generated Cloudflare Tunnel config template at ${fallbackPath}`)
    } else {
      output.line('  Generated Cloudflare Tunnel config template:')
      output.line('')
      output.line(configText.trimEnd())
      output.line('')
    }

    output.line('  Complete these Cloudflare steps in your account to finish tunnel routing:')
    output.line('    1. cloudflared tunnel login')
    output.line('    2. cloudflared tunnel create remote-coding-mcp')
    output.line(`    3. cloudflared tunnel route dns remote-coding-mcp ${domain}`)
    output.line(`    4. Replace <tunnel-id> in ${snippetPath ?? 'config.yml'}, install to /etc/cloudflared/config.yml, and start cloudflared`)
    output.line('  IMPORTANT: Do NOT enable Cloudflare Access, JS Challenge, or Managed Challenge on /mcp* or /oauth/*.')
    output.line(`  ✓ Endpoint origin: ${publicUrl}`)

    notes.push('Complete Cloudflare Tunnel login, tunnel creation, and DNS routing, then run "rcm doctor".')
    notes.push('Do NOT enable Cloudflare Access or JS/Managed Challenge on /mcp* or /oauth/*.')
    return { method, publicUrl, domain, snippetPath, applied: false, notes }
  }

  if (method === 'existing') {
    const suggested = options.existingPublicUrl || undefined
    let publicUrl: string | null = null
    while (!publicUrl) {
      const rawUrl = await prompter.ask('Public HTTPS origin (e.g. https://mcp.example.com)', suggested)
      try {
        publicUrl = validatePublicUrl(rawUrl)
      } catch (error) {
        output.warn(error instanceof CliError ? error.message : String(error))
        if (error instanceof CliError && error.hint) output.line(`  ${error.hint}`)
      }
    }
    const domain = existingHost(publicUrl) ?? null
    output.line(`  ✓ Endpoint origin: ${publicUrl}`)
    output.line(`  Configure your reverse proxy to forward ${publicUrl} -> http://127.0.0.1:${port}:`)
    output.line('    - Forward /healthz, /.well-known/*, /oauth/*, and /mcp* directly to 127.0.0.1:' + String(port))
    output.line('    - Disable response buffering for streaming MCP responses (e.g. flush_interval -1 / proxy_buffering off)')
    output.line('    - Do NOT place a browser login or JS/bot challenge in front of /mcp* or /oauth/*')
    return {
      method,
      publicUrl,
      domain,
      snippetPath: null,
      applied: false,
      notes: [`Forward ${publicUrl} to http://127.0.0.1:${port} with streaming enabled and no JS challenge.`],
    }
  }

  // manual
  const suggested = options.existingPublicUrl || undefined
  let publicUrl: string | null = null
  while (!publicUrl) {
    const rawUrl = await prompter.ask('Public HTTPS origin to save (e.g. https://mcp.example.com)', suggested)
    try {
      publicUrl = validatePublicUrl(rawUrl)
    } catch (error) {
      output.warn(error instanceof CliError ? error.message : String(error))
      if (error instanceof CliError && error.hint) output.line(`  ${error.hint}`)
    }
  }
  const domain = existingHost(publicUrl) ?? null
  output.line(`  ✓ Saved endpoint origin: ${publicUrl}`)
  output.line('  Next steps when you are ready to set up HTTPS:')
  output.line('    - Generate a reverse proxy config: rcm proxy init caddy | cloudflared | tailscale')
  output.line('    - Update or verify anytime:        rcm config / rcm doctor')
  return {
    method,
    publicUrl,
    domain,
    snippetPath: null,
    applied: false,
    notes: ['Configure HTTPS reverse proxy to http://127.0.0.1:' + String(port) + ', then run "rcm doctor".'],
  }
}
