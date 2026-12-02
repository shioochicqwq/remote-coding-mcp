import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createManualClient, listManualClients, rotateManualClient, validManualRedirect } from '../auth/client-registry.js'
import { booleanFlag, parseFlags, stringFlag, unknownPositionals } from './args.js'
import { CLIENT_PRESETS } from './client.js'
import { formatInstallHint } from './deps.js'
import { verifyPublicEndpoint, renderEndpointVerification } from './https-setup.js'
import { resolveLayout } from './layout.js'
import { resolveGithubToken, validateAllowedRepos } from './serverenv.js'
import { startQuickGate, startQuickTunnel, type QuickTunnel } from './quick-tunnel.js'
import { CliError, createOutput, isRoot, Prompter, which } from './util.js'

export async function ensurePrivateDirectory(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const info = await fs.lstat(dir)
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
    throw new CliError(`Quick Connect requires a private, user-owned directory: ${dir}`)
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
  return async () => { await fs.unlink(filename) }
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

export async function runQuick(argv: readonly string[]): Promise<number> {
  const parsed = parseFlags(argv, { repos: 'string', 'github-token-file': 'string', 'redirect-uri': 'string', 'full-access': 'boolean', yes: 'boolean', help: 'boolean' })
  if (booleanFlag(parsed.flags, 'help')) {
    console.log([
      'Usage: rcm quick [--repos owner/repo] [--github-token-file FILE] [--redirect-uri URI] [--full-access --yes]',
      'Zero-domain temporary Cloudflare HTTPS + Gemini OAuth, running in the foreground.',
      'Requires cloudflared; private Quick Connect state is separate from installed services.',
      'Linux defaults to bubblewrap. Termux needs explicit --full-access. Windows and macOS pending native OAuth/public-origin validation.',
      'Ctrl+C stops the tunnel; every restart requires reconnecting the client.',
    ].join('\n'))
    return 0
  }
  if (parsed.positional.length) unknownPositionals('quick', parsed.positional)
  if (isRoot()) throw new CliError('Quick Connect must run as a regular user, never as root.')
  if (process.platform !== 'linux' && process.platform !== 'android') {
    throw new CliError('Quick Connect currently supports Linux and native Termux.', 'macOS and Windows native service support is being validated separately.')
  }
  const fullAccess = booleanFlag(parsed.flags, 'full-access')
  if (process.platform === 'android' && !fullAccess) throw new CliError('Termux Quick Connect requires explicit --full-access.')
  if (!fullAccess && !which('bwrap')) throw new CliError('The default sandbox requires bubblewrap.', formatInstallHint('bwrap'))
  const cloudflared = which('cloudflared')
  if (!cloudflared) throw new CliError('cloudflared is not installed.', formatInstallHint('cloudflared'))
  const root = path.join(os.homedir(), '.local', 'share', 'remote-coding-mcp', 'quick')
  await ensurePrivateDirectory(root)
  const layout = resolveLayout({ prefix: path.join(root, 'app'), etc: path.join(root, 'etc'), varRoot: path.join(root, 'var') }, {})
  const output = createOutput(false)
  const prompt = new Prompter()
  let repos: string[]
  let token: string | null
  let redirect: string
  try {
    if (fullAccess) {
      output.warn('FULL ACCESS: remote jobs can access your files, credentials, and network. Only connect trusted clients on a dedicated account.')
      if (!booleanFlag(parsed.flags, 'yes') && !await prompt.askYesNo('Accept unsandboxed remote execution?', false)) throw new CliError('Quick Connect cancelled.')
    }
    let previousRepos = ''
    try { previousRepos = (await fs.readFile(path.join(root, 'repos.txt'), 'utf8')).trim() } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
    repos = validateAllowedRepos(stringFlag(parsed.flags, 'repos') ?? (process.stdin.isTTY ? await prompt.ask('Allowed GitHub repositories (comma separated)', previousRepos || undefined) : previousRepos))
    token = (await resolveGithubToken(layout, stringFlag(parsed.flags, 'github-token-file'))).token
    if (!token && process.stdin.isTTY) token = await prompt.askSecret('GitHub token (input hidden), or use gh auth login')
    if (!token || /\s/.test(token)) throw new CliError('GitHub credential required.', 'Run gh auth login or pass --github-token-file.')
    redirect = stringFlag(parsed.flags, 'redirect-uri') ?? CLIENT_PRESETS.gemini.redirectUri
    if (!validManualRedirect(redirect)) throw new CliError('Invalid OAuth callback URI.')
  } finally { prompt.close() }

  const release = await takeQuickLock(root)
  const abort = new AbortController()
  const onSignal = () => abort.abort()
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)
  let tunnel: QuickTunnel | undefined
  let gate: Awaited<ReturnType<typeof startQuickGate>> | undefined
  let server: Awaited<ReturnType<typeof import('../server.js')['startRemoteCodingServer']>> | undefined
  let sessionDir: string | undefined
  try {
    for (const dir of [layout.etc, layout.varRoot, layout.dataDir, layout.workspaceDir, layout.clientsDir]) await ensurePrivateDirectory(dir)
    // Persist only non-secret repository policy; use gh or an explicit token file next time.
    await fs.writeFile(path.join(root, 'repos.txt'), repos.join(',') + '\n', { mode: 0o600 })
    sessionDir = await fs.mkdtemp(path.join(root, 'session-'))
    const secretFile = path.join(sessionDir, 'client.json')
    const { loadConfig, assertSafeStartup } = await import('../config.js')
    const config = loadConfig({
      host: '127.0.0.1', port: 0, publicBaseUrl: 'https://pending.trycloudflare.com',
      deploymentProfile: 'isolated', authMode: 'oauth21',
      execBackend: fullAccess ? 'local' : 'sandbox', allowUnsandboxedExec: fullAccess,
      dataDir: layout.dataDir, workspaceDir: layout.workspaceDir,
      oauthClientRegistry: layout.clientsDir, oauthAdminPassword: '', oauthRedirectUri: '', bearerToken: '',
      allowedRepos: repos, githubToken: token, githubApiBaseUrl: 'https://api.github.com',
      allowProtectedBranchPush: false, modelBrokerSocket: '',
      runtimeProvider: 'native', runtimeToolMode: 'compatible', runtimeInstallPath: '',
      runtimeInstallPaths: {}, enabledRuntimeProviders: ['native'], workspaceSharing: 'explicit',
    })
    assertSafeStartup(config)
    gate = await startQuickGate()
    output.line('Starting Cloudflare Quick Tunnel (no account or domain required)...')
    tunnel = startQuickTunnel(cloudflared, gate.port, sessionDir, abort.signal)
    let tunnelExited = false
    void tunnel.exited.then(() => { tunnelExited = true; gate?.setTarget(null) })
    const origin = await tunnel.origin
    if (abort.signal.aborted) return 0
    const sessionStarted = Date.now()
    const clientId = await issueQuickClient(layout.clientsDir, secretFile, redirect)
    const { startRemoteCodingServer } = await import('../server.js')
    server = await startRemoteCodingServer({ ...config, publicBaseUrl: origin })
    if (abort.signal.aborted) return 0
    if (tunnelExited) throw new CliError('Quick Tunnel exited during startup.')
    gate.setTarget(server.port)
    // The hostname banner can precede edge readiness. Retry bounded, credential-free discovery.
    let verification = await verifyPublicEndpoint(origin, { timeoutMs: 2500 })
    for (let attempt = 0; attempt < 3 && !verification.ok && !abort.signal.aborted; attempt++) {
      await delay(1200)
      if (!abort.signal.aborted) verification = await verifyPublicEndpoint(origin, { timeoutMs: 2500 })
    }
    if (abort.signal.aborted) return 0
    renderEndpointVerification(verification, output)
    if (tunnelExited) throw new CliError('Quick Tunnel exited during verification.')
    if (!verification.ok) throw new CliError('Quick Tunnel did not pass public OAuth preflight.')
    output.line('')
    output.line(`MCP URL:       ${origin}/mcp`)
    output.line(`Client ID:     ${clientId}`)
    output.line(`Redirect URI:  ${redirect}`)
    if (process.stdout.isTTY && process.stdin.isTTY) {
      const credentials = JSON.parse(await fs.readFile(secretFile, 'utf8')) as { client_secret: string }
      output.line(`Client Secret: ${credentials.client_secret}`)
    } else output.line(`Private credentials: ${secretFile} (0600; removed on exit)`)
    output.line('Add these details in Gemini App. Preflight passed; actual OAuth handshake is not yet confirmed.')
    output.warn('Temporary hostname: restarting requires reconnecting. Ctrl+C stops both service and tunnel; workspaces persist.')
    const cancelled = new Promise<'cancelled'>(resolve => {
      abort.signal.addEventListener('abort', () => resolve('cancelled'), { once: true })
      if (abort.signal.aborted) resolve('cancelled')
    })
    // Observe this session's real OAuth/MCP milestones without exposing telemetry through the tunnel.
    const sessionDone = Promise.race([cancelled, tunnel.exited.then(() => 'tunnel-exited' as const)])
    const telemetryAbort = new AbortController()
    const activeServer = server
    const watch = (async () => {
      let authorized = false, initialized = false, listed = false
      while (!telemetryAbort.signal.aborted) {
        const record = await activeServer.telemetry.getClientStatus(clientId)
        const fresh = (value: string | null | undefined) => Boolean(value && Date.parse(value) >= sessionStarted)
        if (!authorized && fresh(record?.oauth_authorized_at)) { authorized = true; output.line('✓ OAuth authorization completed') }
        if (!initialized && fresh(record?.mcp_initialized_at)) { initialized = true; output.line('✓ MCP session established') }
        if (!listed && fresh(record?.tools_listed_at)) { listed = true; output.line('✓ Coding tools available') }
        if (authorized && initialized && listed) { output.line('Connected! Keep this session running.'); return }
        try { await delay(1500, undefined, { signal: telemetryAbort.signal }) } catch { return }
      }
    })().catch(() => { output.warn('Could not read connection telemetry; the service is still running.') })
    const ended = await sessionDone
    telemetryAbort.abort()
    await watch
    if (ended === 'tunnel-exited') throw new CliError('Quick Tunnel disconnected. Restart rcm quick and reconnect using the new address.')
    return 0
  } catch (error) {
    if (abort.signal.aborted) return 0
    throw error
  } finally {
    process.removeListener('SIGINT', onSignal)
    process.removeListener('SIGTERM', onSignal)
    gate?.setTarget(null)
    try { await tunnel?.close() } finally {
      try { await gate?.close() } finally {
        try { await server?.close() } finally {
          try { if (sessionDir) await fs.rm(sessionDir, { recursive: true, force: true }) } finally { await release() }
        }
      }
    }
  }
}
