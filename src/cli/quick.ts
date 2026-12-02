import fs from 'node:fs/promises'
import path from 'node:path'
import { validManualRedirect } from '../auth/client-registry.js'
import { booleanFlag, numberFlag, parseFlags, stringFlag, unknownPositionals } from './args.js'
import { resolveClientPreset } from './client.js'
import { formatInstallHint } from './deps.js'
import { renderEndpointVerification } from './https-setup.js'
import { resolveLayout } from './layout.js'
import {
  checkPrivateFile,
  ensurePrivateDirectory,
  ensureQuickProfileDirectories,
  issueQuickClient,
  issueStableClient,
  quickBaseDirectory,
  quickPlatformPolicy,
  QuickSessionController,
  takeQuickLock,
  type QuickSessionEvent,
} from './quick-controller.js'
import { resolveGithubToken, validateAllowedRepos } from './serverenv.js'
import {
  availableTunnelProviders,
  fixedHttpsOrigin,
  parseTunnelProvider,
  stableProvider,
  tunnelProviderAvailability,
} from './tunnel-provider.js'
import { CliError, createOutput, isRoot, Prompter, which } from './util.js'

export {
  ensurePrivateDirectory,
  issueQuickClient,
  issueStableClient,
  quickBaseDirectory,
  quickPlatformPolicy,
  takeQuickLock,
}

export async function runQuick(argv: readonly string[]): Promise<number> {
  const parsed = parseFlags(argv, {
    provider: 'string',
    client: 'string',
    'experimental-windows': 'boolean',
    'list-providers': 'boolean',
    json: 'boolean',
    origin: 'string',
    port: 'number',
    'ssh-key': 'string',
    'ngrok-token-file': 'string',
    'credentials-file': 'string',
    rebind: 'boolean',
    repos: 'string',
    'github-token-file': 'string',
    'redirect-uri': 'string',
    'full-access': 'boolean',
    yes: 'boolean',
    help: 'boolean',
  })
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
  const experimentalWindows = booleanFlag(parsed.flags, 'experimental-windows')
  quickPlatformPolicy(process.platform, fullAccess, experimentalWindows)
  if (!fullAccess && !which('bwrap')) throw new CliError('The default sandbox requires bubblewrap.', formatInstallHint('bwrap'))

  const client = resolveClientPreset(stringFlag(parsed.flags, 'client') ?? 'gemini')
  const output = createOutput(false)
  const prompt = new Prompter()

  let provider = parseTunnelProvider('auto')
  let stable = false
  let explicitOrigin = stringFlag(parsed.flags, 'origin')
  let credentialsFile = stringFlag(parsed.flags, 'credentials-file')
  let port = numberFlag(parsed.flags, 'port') ?? 0
  let sshKey = stringFlag(parsed.flags, 'ssh-key')
  let ngrokToken: string | undefined
  let repos: string[]
  let token: string | null
  let redirect: string
  const rebind = booleanFlag(parsed.flags, 'rebind')
  const baseRoot = quickBaseDirectory()

  try {
    provider = parseTunnelProvider(stringFlag(parsed.flags, 'provider') ?? (process.stdin.isTTY
      ? await prompt.choose('Connection provider', availableTunnelProviders().map(p => ({ value: p.id, label: p.label })), 'auto')
      : 'auto'))
    if (!availableTunnelProviders().some(p => p.id === provider)) {
      throw new CliError('Provider not supported on this platform yet.', 'Choose a supported provider or a custom endpoint.')
    }
    stable = stableProvider(provider)
    if (process.stdin.isTTY && (provider === 'cloudflare-named' || provider === 'custom')) {
      if (!explicitOrigin) explicitOrigin = await prompt.ask('Public HTTPS origin')
      if (provider === 'cloudflare-named' && !credentialsFile) {
        output.line('First-time Cloudflare setup: cloudflared tunnel login; cloudflared tunnel create rcm; cloudflared tunnel route dns rcm HOSTNAME.')
        credentialsFile = await prompt.ask('Absolute path of the tunnel credential JSON')
      }
      if (provider === 'custom' && !port) port = Number(await prompt.ask('Local proxy target port', '3101'))
    }
    if (explicitOrigin) explicitOrigin = fixedHttpsOrigin(explicitOrigin)
    if (!Number.isInteger(port) || (port !== 0 && (port < 1024 || port > 65535))) throw new CliError('Gate port must be 1024–65535.')
    if (provider === 'custom' && (!port || !explicitOrigin)) throw new CliError('Custom endpoint needs --origin and --port.')
    if (rebind && !stable) throw new CliError('--rebind is only used with stable tunnel profiles.')

    const root = await ensureQuickProfileDirectories(baseRoot, client.id, provider)
    const layout = resolveLayout({ prefix: path.join(root, 'app'), etc: path.join(root, 'etc'), varRoot: path.join(root, 'var') }, {})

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
      if (!booleanFlag(parsed.flags, 'yes') && !await prompt.askYesNo('Accept unsandboxed remote execution?', false)) {
        throw new CliError('Quick Connect cancelled.')
      }
    }
    let previousRepos = ''
    try {
      await checkPrivateFile(path.join(root, 'repos.txt'))
      previousRepos = (await fs.readFile(path.join(root, 'repos.txt'), 'utf8')).trim()
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
    repos = validateAllowedRepos(
      stringFlag(parsed.flags, 'repos') ?? (process.stdin.isTTY
        ? await prompt.ask('Allowed GitHub repositories (comma separated)', previousRepos || undefined)
        : previousRepos),
    )
    if (process.platform === 'win32') {
      try { await checkPrivateFile(layout.githubTokenFile) } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      }
    }
    token = (await resolveGithubToken(layout, stringFlag(parsed.flags, 'github-token-file'))).token
    if (!token && process.stdin.isTTY) token = await prompt.askSecret('GitHub token (input hidden), or use gh auth login')
    if (!token || /\s/.test(token)) throw new CliError('GitHub credential required.', 'Run gh auth login or pass --github-token-file.')
    redirect = stringFlag(parsed.flags, 'redirect-uri') ?? client.redirectUri
    if (!validManualRedirect(redirect)) throw new CliError('Invalid OAuth callback URI.')
  } finally {
    prompt.close()
  }

  let shownAuthorized = false
  let shownInitialized = false
  let shownListed = false
  let shownConnected = false
  let readyPrinted = false

  const controller = new QuickSessionController({
    onEvent(event: QuickSessionEvent) {
      if (event.type === 'starting-tunnel') {
        if (event.level === 'warn') output.warn(event.message)
        else output.line(event.message)
      } else if (event.type === 'preflight' && event.verification) {
        renderEndpointVerification(event.verification, output)
      } else if (event.type === 'ready' && readyPrinted) {
        output.line(`✓ ${event.message}`)
      } else if (event.type === 'reconnecting') {
        output.warn(event.message)
      } else if (event.type === 'telemetry' && event.telemetry) {
        if (event.telemetry.telemetryWarning) {
          output.warn(event.telemetry.telemetryWarning)
          return
        }
        if (!shownAuthorized && event.telemetry.oauthAuthorized.fresh) {
          shownAuthorized = true
          output.line('✓ OAuth authorization completed')
        }
        if (!shownInitialized && event.telemetry.mcpInitialized.fresh) {
          shownInitialized = true
          output.line('✓ MCP session established')
        }
        if (!shownListed && event.telemetry.toolsListed.fresh) {
          shownListed = true
          output.line('✓ Coding tools available')
        }
        if (!shownConnected && event.telemetry.connected) {
          shownConnected = true
          output.line('Connected! Keep this session running.')
        }
      }
    },
    async onSecretReady(secret) {
      readyPrinted = true
      shownAuthorized = secret.reused
      const state = controller.getState()
      output.line('')
      output.line(`MCP URL:       ${state.mcpUrl}`)
      output.line(`Client ID:     ${secret.clientId}`)
      output.line(`Redirect URI:  ${state.redirectUri}`)
      if (process.stdout.isTTY && process.stdin.isTTY) {
        const clientSecret = await secret.readClientSecret()
        output.line(`Client Secret: ${clientSecret}`)
      } else {
        output.line(`Private credentials: ${secret.secretFile} (${process.platform === 'win32' ? 'private ACL' : '0600'}; ${secret.stable ? 'retained for stable binding' : 'removed on exit'})`)
      }
      output.line(secret.reused
        ? 'Existing OAuth binding retained; the client can reconnect at the same URL.'
        : `Add these details in ${client.label}. Preflight passed; actual OAuth handshake is not yet confirmed.`)
      if (secret.reused) output.line('Waiting for new MCP activity (previous OAuth authorization may remain valid).')
      output.warn(secret.stable
        ? 'Stable hostname: credentials retained; same-origin reconnect only. Ctrl+C stops this foreground session.'
        : 'Temporary hostname: restarting requires reconnecting. Ctrl+C stops both service and tunnel; workspaces persist.')
    },
  })

  const onSignal = () => { void controller.abort() }
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)
  try {
    const outcome = await controller.run({
      provider,
      clientPreset: client.id,
      repos,
      githubToken: token,
      redirectUri: redirect,
      fullAccess,
      experimentalWindows,
      customOrigin: explicitOrigin,
      port,
      credentialsFile,
      sshKey,
      ngrokToken,
      rebind,
      baseDir: baseRoot,
    })
    if (outcome.reason === 'stopped') return 0
    throw outcome.error ?? new CliError('Quick Connect session ended unexpectedly.')
  } finally {
    process.removeListener('SIGINT', onSignal)
    process.removeListener('SIGTERM', onSignal)
  }
}
