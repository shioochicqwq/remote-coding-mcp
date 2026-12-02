import fs from 'node:fs/promises'
import { createHash, randomBytes } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createManualClient, listManualClients, rotateManualClient, validManualRedirect } from '../auth/client-registry.js'
import { booleanFlag, numberFlag, parseFlags, stringFlag, unknownPositionals } from './args.js'
import { assertWindowsPrivateFile, assertWindowsPrivatePaths, ensureWindowsPrivateDirectory } from '../platform/windows-acl.js'
import { resolveClientPreset } from './client.js'
import { formatInstallHint } from './deps.js'
import { verifyPublicEndpoint, renderEndpointVerification } from './https-setup.js'
import { resolveLayout } from './layout.js'
import { resolveGithubToken, validateAllowedRepos } from './serverenv.js'
import { startQuickGate, type QuickTunnel } from './quick-tunnel.js'
import { automaticTunnelOrder, availableTunnelProviders, tunnelProviderAvailability, tunnelInstallHint, parseTunnelProvider, stableProvider, startProvider, fixedHttpsOrigin, type TunnelProviderId } from './tunnel-provider.js'
import { CliError, createOutput, httpRequest, isRoot, Prompter, which } from './util.js'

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

async function checkPrivateFile(filename: string): Promise<void> {
  if (process.platform === 'win32') { assertWindowsPrivateFile(filename); return }
  const info = await fs.lstat(filename)
  if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) throw new CliError('Expected a private, user-owned regular file: ' + filename)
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

export async function issueStableClient(root: string, registry: string, origin: string, redirect: string, rebind: boolean, label = 'Gemini') {
  const metadata = path.join(root, 'binding.json')
  let prior: { origin: string; redirect: string; file: string; id: string } | undefined
  try {
    await checkPrivateFile(metadata)
    prior = JSON.parse(await fs.readFile(metadata, 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (prior && (prior.origin !== origin || prior.redirect !== redirect) && !rebind) {
    throw new CliError('The stable tunnel origin or callback changed; existing credentials were left untouched.', 'Run with --rebind only if you intend to reconnect your MCP client.')
  }
  const clients = await listManualClients(registry)
  if (clients.length > 1) throw new CliError('Stable profile must have a dedicated single-client registry.')
  if (prior && !rebind) {
    if (!/^client-[a-f0-9]{24}\.json$/.test(prior.file)) throw new CliError('Invalid stable credential reference.')
    const secretFile = path.join(root, prior.file)
    await checkPrivateFile(secretFile)
    const secret = JSON.parse(await fs.readFile(secretFile, 'utf8')) as { client_id: string; client_secret: string; redirect_uri: string }
    if (clients.length !== 1 || clients[0].clientId !== prior.id || secret.client_id !== prior.id ||
        secret.redirect_uri !== redirect || clients[0].redirectUris[0] !== redirect ||
        typeof secret.client_secret !== 'string' || createHash('sha256').update(secret.client_secret).digest('base64url') !== clients[0].clientSecretHash) {
      throw new CliError('Stable credentials do not match the registry. Use --rebind to recover explicitly.')
    }
    return { clientId: prior.id, secretFile, reused: true }
  }
  if (!prior && clients.length && !rebind) throw new CliError('Stable binding metadata is missing. Use --rebind to recover explicitly.')
  const file = 'client-' + randomBytes(12).toString('hex') + '.json'
  const secretFile = path.join(root, file)
  const clientId = await issueQuickClient(registry, secretFile, redirect, label)
  const stage = path.join(root, '.binding-' + randomBytes(12).toString('hex'))
  await fs.writeFile(stage, JSON.stringify({ origin, redirect, file, id: clientId }) + '\n', { mode: 0o600, flag: 'wx' })
  await fs.rename(stage, metadata)
  if (prior && /^client-[a-f0-9]{24}\.json$/.test(prior.file)) await fs.unlink(path.join(root, prior.file)).catch(() => {})
  return { clientId, secretFile, reused: false }
}

export async function runQuick(argv: readonly string[]): Promise<number> {
  const parsed = parseFlags(argv, { provider: 'string', client: 'string', 'experimental-windows': 'boolean', 'list-providers': 'boolean', json: 'boolean', origin: 'string', port: 'number', 'ssh-key': 'string', 'ngrok-token-file': 'string', 'credentials-file': 'string', rebind: 'boolean', repos: 'string', 'github-token-file': 'string', 'redirect-uri': 'string', 'full-access': 'boolean', yes: 'boolean', help: 'boolean' })
  if (booleanFlag(parsed.flags, 'help')) {
    console.log([
      'Usage: rcm quick [--repos owner/repo] [--github-token-file FILE] [--redirect-uri URI] [--full-access --yes]',
      'Choose a temporary or stable tunnel provider; client OAuth in the foreground.',
      '  --client gemini|chatgpt|claude|cursor|codex (default: gemini)',
      '  --list-providers [--json]  read-only provider capabilities and dependencies',
      '  --provider auto|cloudflare-quick|tunnl|localhost-run|tunnl-stable|ngrok|tailscale|cloudflare-named|custom',
      '  --ssh-key ABS_PATH    linked dedicated key for tunnl-stable',
      '  --ngrok-token-file FILE    private ngrok agent token file (or NGROK_AUTHTOKEN)',
      '  --origin HTTPS_URL --credentials-file ABS_PATH    existing named Cloudflare tunnel',
      '  --origin HTTPS_URL --port PORT    custom proxy forwarding to the RCM gate',
      '  --rebind    rotate stable client credentials and accept a changed origin/callback',
      'Install your chosen provider CLI first. Separate private profiles preserve credentials for fixed addresses.',
      'Linux defaults to bubblewrap. Termux and macOS require --full-access; Windows also requires --experimental-windows. Desktop support is experimental.',
      'Ctrl+C stops the session. Temporary addresses require rebinding; stable addresses preserve OAuth.',
    ].join('\n'))
    return 0
  }
  if (parsed.positional.length) unknownPositionals('quick', parsed.positional)
  if (booleanFlag(parsed.flags, 'list-providers')) {
    const entries = tunnelProviderAvailability()
    if (booleanFlag(parsed.flags, 'json')) console.log(JSON.stringify(entries, null, 2))
    else for (const item of entries) console.log(`${item.id}: ${!item.supported ? 'not supported' : item.installed === false ? 'dependency missing' : 'available'} (${item.stable ? 'stable' : 'temporary'})`)
    return 0
  }
  if (booleanFlag(parsed.flags, 'json')) throw new CliError('--json is only supported with --list-providers.')
  if (isRoot()) throw new CliError('Quick Connect must run as a regular user, never as root.')
  const fullAccess = booleanFlag(parsed.flags, 'full-access')
  const platformPolicy = quickPlatformPolicy(process.platform, fullAccess, booleanFlag(parsed.flags, 'experimental-windows'))
  if (!fullAccess && !which('bwrap')) throw new CliError('The default sandbox requires bubblewrap.', formatInstallHint('bwrap'))
  const client = resolveClientPreset(stringFlag(parsed.flags, 'client') ?? 'gemini')
  const output = createOutput(false)
  const prompt = new Prompter()
  const provider = parseTunnelProvider(stringFlag(parsed.flags, 'provider') ?? (process.stdin.isTTY
    ? await prompt.choose('Connection provider', availableTunnelProviders().map(p => ({ value: p.id, label: p.label })), 'auto')
    : 'auto'))
  if (!availableTunnelProviders().some(p => p.id === provider)) throw new CliError('Provider not supported on this platform yet.', 'Choose a supported provider or a custom endpoint.')
  const stable = stableProvider(provider)
  let explicitOrigin = stringFlag(parsed.flags, 'origin')
  let credentialsFile = stringFlag(parsed.flags, 'credentials-file')
  let port = numberFlag(parsed.flags, 'port') ?? 0
  if (process.stdin.isTTY && (provider === 'cloudflare-named' || provider === 'custom')) {
    try {
      if (!explicitOrigin) explicitOrigin = await prompt.ask('Public HTTPS origin')
      if (provider === 'cloudflare-named' && !credentialsFile) {
        output.line('First-time Cloudflare setup: cloudflared tunnel login; cloudflared tunnel create rcm; cloudflared tunnel route dns rcm HOSTNAME.')
        credentialsFile = await prompt.ask('Absolute path of the tunnel credential JSON')
      }
      if (provider === 'custom' && !port) port = Number(await prompt.ask('Local proxy target port', '3101'))
    } finally { prompt.close() }
  }
  if (explicitOrigin) explicitOrigin = fixedHttpsOrigin(explicitOrigin)
  if (!Number.isInteger(port) || (port !== 0 && (port < 1024 || port > 65535))) throw new CliError('Gate port must be 1024–65535.')
  if (provider === 'custom' && (!port || !explicitOrigin)) throw new CliError('Custom endpoint needs --origin and --port.')
  if (booleanFlag(parsed.flags, 'rebind') && !stable) throw new CliError('--rebind is only used with stable tunnel profiles.')
  const baseRoot = quickBaseDirectory()
  if (process.platform === 'win32') await ensurePrivateDirectory(path.dirname(baseRoot))
  await ensurePrivateDirectory(baseRoot)
  let root = baseRoot
  if (client.id !== 'gemini') {
    const clients = path.join(root, 'client-profiles')
    await ensurePrivateDirectory(clients)
    root = path.join(clients, client.id)
    await ensurePrivateDirectory(root)
  }
  if (provider !== 'auto' && provider !== 'cloudflare-quick') {
    const providers = path.join(root, 'providers')
    await ensurePrivateDirectory(providers)
    root = path.join(providers, provider)
    await ensurePrivateDirectory(root)
  }
  const layout = resolveLayout({ prefix: path.join(root, 'app'), etc: path.join(root, 'etc'), varRoot: path.join(root, 'var') }, {})
  let sshKey = stringFlag(parsed.flags, 'ssh-key')
  let ngrokToken: string | undefined
  let repos: string[]
  let token: string | null
  let redirect: string
  try {
    if (provider === 'tunnl-stable' && !sshKey && process.stdin.isTTY) {
      sshKey = await prompt.ask('Absolute path of your linked Tunnl.gg SSH key')
    }
    if (provider === 'ngrok') {
      const tokenFile = stringFlag(parsed.flags, 'ngrok-token-file')
      if (tokenFile) {
        await checkPrivateFile(path.resolve(tokenFile))
        ngrokToken = (await fs.readFile(tokenFile, 'utf8')).trim()
      } else ngrokToken = process.env.NGROK_AUTHTOKEN
      if (!ngrokToken && process.stdin.isTTY) ngrokToken = await prompt.askSecret('ngrok agent authtoken (dashboard.ngrok.com)')
      if (!ngrokToken || /\s/.test(ngrokToken)) throw new CliError('ngrok agent authtoken required.')
    }
    if (fullAccess) {
      output.warn('FULL ACCESS: remote jobs can access your files, credentials, and network. Only connect trusted clients on a dedicated account.')
      if (!booleanFlag(parsed.flags, 'yes') && !await prompt.askYesNo('Accept unsandboxed remote execution?', false)) throw new CliError('Quick Connect cancelled.')
    }
    let previousRepos = ''
    try { await checkPrivateFile(path.join(root, 'repos.txt')); previousRepos = (await fs.readFile(path.join(root, 'repos.txt'), 'utf8')).trim() } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
    repos = validateAllowedRepos(stringFlag(parsed.flags, 'repos') ?? (process.stdin.isTTY ? await prompt.ask('Allowed GitHub repositories (comma separated)', previousRepos || undefined) : previousRepos))
    if (process.platform === 'win32') {
      try { await checkPrivateFile(layout.githubTokenFile) } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err }
    }
    token = (await resolveGithubToken(layout, stringFlag(parsed.flags, 'github-token-file'))).token
    if (!token && process.stdin.isTTY) token = await prompt.askSecret('GitHub token (input hidden), or use gh auth login')
    if (!token || /\s/.test(token)) throw new CliError('GitHub credential required.', 'Run gh auth login or pass --github-token-file.')
    redirect = stringFlag(parsed.flags, 'redirect-uri') ?? client.redirectUri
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
    // Never follow a stale credential/policy symlink on restart.
    try { await checkPrivateFile(path.join(root, 'repos.txt')) } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err }
    // Persist only non-secret repository policy; use gh or an explicit token file next time.
    await fs.writeFile(path.join(root, 'repos.txt'), repos.join(',') + '\n', { mode: 0o600 })
    sessionDir = await fs.mkdtemp(path.join(root, 'session-'))
    if (process.platform === 'win32') assertWindowsPrivatePaths([sessionDir])
    let secretFile = path.join(sessionDir, 'client.json')
    const { loadConfig, assertSafeStartup } = await import('../config.js')
    const config = loadConfig({
      host: '127.0.0.1', port: 0, publicBaseUrl: 'https://pending.trycloudflare.com',
      deploymentProfile: 'isolated', authMode: 'oauth21',
      execBackend: fullAccess ? 'local' : 'sandbox', allowUnsandboxedExec: fullAccess, ...platformPolicy,
      dataDir: layout.dataDir, workspaceDir: layout.workspaceDir,
      oauthClientRegistry: layout.clientsDir, oauthAdminPassword: '', oauthRedirectUri: '', bearerToken: '',
      allowedRepos: repos, githubToken: token, githubApiBaseUrl: 'https://api.github.com',
      allowProtectedBranchPush: false, modelBrokerSocket: '',
      runtimeProvider: 'native', runtimeToolMode: 'compatible', runtimeInstallPath: '',
      runtimeInstallPaths: {}, enabledRuntimeProviders: ['native'], workspaceSharing: 'explicit',
    })
    assertSafeStartup(config)
    gate = await startQuickGate(port)
    const start = (id: TunnelProviderId) => startProvider({
      id, port: gate!.port, sessionDir: sessionDir!, signal: abort.signal,
      sshKey, ngrokToken, origin: explicitOrigin, credentialsFile,
    })
    let activeProvider: TunnelProviderId = provider
    let origin = ''
    const candidates = provider === 'auto' ? automaticTunnelOrder() : [provider]
    for (const candidate of candidates) {
      if (abort.signal.aborted) return 0
      output.line(`Starting ${candidate}...`)
      try {
        tunnel = await start(candidate)
        origin = await tunnel.origin
        activeProvider = candidate
        break
      } catch (error) {
        await tunnel?.close()
        tunnel = undefined
        if (provider !== 'auto') throw error
        output.warn(`${candidate} unavailable; trying next temporary provider.`)
      }
    }
    if (!tunnel || !origin) throw new CliError('No temporary tunnel could be allocated.', tunnelInstallHint('auto'))
    if (abort.signal.aborted) return 0
    if (explicitOrigin && explicitOrigin !== origin) throw new CliError('Provider did not return the expected --origin; refusing to bind credentials.')
    let tunnelExited = false
    const observe = (current: QuickTunnel) => {
      void current.exited.then(() => { if (tunnel === current) { tunnelExited = true; gate?.setTarget(null) } })
    }
    observe(tunnel)
    const { startRemoteCodingServer } = await import('../server.js')
    server = await startRemoteCodingServer({ ...config, publicBaseUrl: origin })
    if (abort.signal.aborted) return 0
    if (tunnelExited) throw new CliError('Quick Tunnel exited during startup.')
    gate.setTarget(server.port, { discoveryOnly: true })
    // The hostname banner can precede edge readiness. Retry bounded, credential-free discovery.
    const check = async () => {
      const verification = await verifyPublicEndpoint(origin, { timeoutMs: 2500 })
      const response = await httpRequest(origin + '/healthz', { timeoutMs: 2500, redirects: 0 }).catch(() => null)
      return { verification, ours: response?.headers['x-rcm-quick-session'] === gate!.sessionId }
    }
    let { verification, ours } = await check()
    for (let attempt = 0; attempt < 3 && (!verification.ok || !ours) && !abort.signal.aborted; attempt++) {
      await delay(1200)
      if (!abort.signal.aborted) ({ verification, ours } = await check())
    }
    if (abort.signal.aborted) return 0
    renderEndpointVerification(verification, output)
    if (tunnelExited) throw new CliError('Quick Tunnel exited during verification.')
    if (!verification.ok || !ours) throw new CliError('Tunnel did not pass public OAuth preflight or points to another instance.')
    const sessionStarted = Date.now()
    const binding = stable
      ? await issueStableClient(root, layout.clientsDir, origin, redirect, booleanFlag(parsed.flags, 'rebind'), client.label)
      : { clientId: await issueQuickClient(layout.clientsDir, secretFile, redirect, client.label), secretFile, reused: false }
    const { clientId } = binding
    secretFile = binding.secretFile
    if (abort.signal.aborted) return 0
    if (tunnelExited) throw new CliError('Quick Tunnel exited during client setup.')
    gate.setTarget(server.port)
    output.line('')
    output.line(`MCP URL:       ${origin}/mcp`)
    output.line(`Client ID:     ${clientId}`)
    output.line(`Redirect URI:  ${redirect}`)
    if (process.stdout.isTTY && process.stdin.isTTY) {
      await checkPrivateFile(secretFile)
      const credentials = JSON.parse(await fs.readFile(secretFile, 'utf8')) as { client_secret: string }
      output.line(`Client Secret: ${credentials.client_secret}`)
    } else output.line(`Private credentials: ${secretFile} (${process.platform === 'win32' ? 'private ACL' : '0600'}; ${stable ? 'retained for stable binding' : 'removed on exit'})`)
    output.line(binding.reused ? 'Existing OAuth binding retained; the client can reconnect at the same URL.' : `Add these details in ${client.label}. Preflight passed; actual OAuth handshake is not yet confirmed.`)
    if (binding.reused) output.line('Waiting for new MCP activity (previous OAuth authorization may remain valid).')
    output.warn(stable ? 'Stable hostname: credentials retained; same-origin reconnect only. Ctrl+C stops this foreground session.' : 'Temporary hostname: restarting requires reconnecting. Ctrl+C stops both service and tunnel; workspaces persist.')
    const cancelled = new Promise<'cancelled'>(resolve => {
      abort.signal.addEventListener('abort', () => resolve('cancelled'), { once: true })
      if (abort.signal.aborted) resolve('cancelled')
    })
    // Observe this session's real OAuth/MCP milestones without exposing telemetry through the tunnel.
    const sessionDone = (async () => {
      while (!abort.signal.aborted) {
        const ended = await Promise.race([cancelled, tunnel!.exited.then(() => 'tunnel-exited' as const)])
        if (ended === 'cancelled' || !stable) return ended
        gate!.setTarget(null)
        let recovered = false
        for (const ms of [1500, 3000, 6000]) {
          if (abort.signal.aborted) return 'cancelled'
          try { await delay(ms, undefined, { signal: abort.signal }) } catch { return 'cancelled' }
          try {
            tunnel = await start(activeProvider)
            tunnelExited = false
            observe(tunnel)
            const next = await tunnel.origin
            if (next !== origin) {
              await tunnel.close()
              output.warn('Provider returned a different origin. Refusing to change the live OAuth issuer.')
              return 'origin-changed'
            }
            if (abort.signal.aborted || tunnelExited) throw new Error('Tunnel exited')
            gate!.setTarget(server!.port)
            const result = await check()
            if (!result.verification.ok || !result.ours || tunnelExited) throw new Error('Reconnect verification failed')
            output.line('✓ Stable tunnel reconnected at the existing URL.')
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
    const activeServer = server
    const watch = (async () => {
      let authorized = binding.reused, initialized = false, listed = false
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
    if (ended === 'origin-changed') throw new CliError('Stable origin changed. Restart with --rebind only after verifying the new URL.')
    if (ended === 'tunnel-exited') throw new CliError(stable ? 'Stable tunnel disconnected and reconnect attempts failed. Restart the same provider; credentials are retained.' : 'Temporary tunnel disconnected. Restart and reconnect using the new address.')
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
