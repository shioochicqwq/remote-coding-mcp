import fs from 'node:fs/promises'
import { constants } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startQuickTunnel, startTunnelProcess, tunnelEnvironment, type QuickTunnel } from './quick-tunnel.js'
import { assertWindowsPrivateFile } from '../platform/windows-acl.js'
import { formatInstallHint } from './deps.js'
import { validatePublicUrl } from './serverenv.js'
import { CliError, which, run } from './util.js'

export const TUNNEL_PROVIDERS = [
  { id: 'auto', label: 'Automatic (temporary, no account)', stable: false },
  { id: 'cloudflare-quick', label: 'Cloudflare Quick Tunnel', stable: false },
  { id: 'tunnl', label: 'Tunnl.gg temporary', stable: false },
  { id: 'localhost-run', label: 'localhost.run temporary', stable: false },
  { id: 'tunnl-stable', label: 'Tunnl.gg stable (linked SSH key)', stable: true },
  { id: 'ngrok', label: 'ngrok (account dev domain)', stable: true },
  { id: 'tailscale', label: 'Tailscale Funnel (signed-in device)', stable: true },
  { id: 'cloudflare-named', label: 'Cloudflare Named Tunnel (existing tunnel)', stable: true },
  { id: 'custom', label: 'Custom HTTPS endpoint (existing proxy)', stable: true },
] as const
export type TunnelProviderId = typeof TUNNEL_PROVIDERS[number]['id']
/** Native desktop adapters remain experimental. Do not offer unreviewed SSH/Funnel
 * process and key-store behavior on Windows; use a custom endpoint instead. */
export function availableTunnelProviders(platform: NodeJS.Platform = process.platform) {
  if (platform === 'win32') return TUNNEL_PROVIDERS.filter(p => ['auto', 'cloudflare-quick', 'ngrok', 'cloudflare-named', 'custom'].includes(p.id))
  if (platform === 'darwin') return TUNNEL_PROVIDERS.filter(p => p.id !== 'tailscale')
  if (platform === 'linux' || platform === 'android') return [...TUNNEL_PROVIDERS]
  return []
}
export function automaticTunnelOrder(platform: NodeJS.Platform = process.platform): readonly TunnelProviderId[] {
  return AUTO_TUNNEL_ORDER.filter(id => availableTunnelProviders(platform).some(p => p.id === id))
}
export function tunnelInstallHint(id: TunnelProviderId): string {
  if (id === 'auto' || id === 'cloudflare-quick' || id === 'cloudflare-named') return formatInstallHint('cloudflared') + '; official downloads: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/'
  if (id === 'ngrok') return 'Install ngrok: https://ngrok.com/download'
  if (id === 'tailscale') return 'Install Tailscale: https://tailscale.com/download; sign in and enable Funnel.'
  if (id === 'custom') return 'Configure an existing HTTPS proxy to forward to the selected loopback port.'
  return 'Install OpenSSH; verify and trust the provider SSH host key using its official documentation.'
}
export function tunnelProviderAvailability(platform: NodeJS.Platform = process.platform) {
  return TUNNEL_PROVIDERS.map(p => {
    const supported = availableTunnelProviders(platform).some(item => item.id === p.id)
    const executable = p.id === 'custom' || p.id === 'auto' ? null : p.id.startsWith('cloudflare') ? 'cloudflared' : p.id === 'ngrok' ? 'ngrok' : p.id === 'tailscale' ? 'tailscale' : 'ssh'
    return { ...p, supported, dependency: executable, alternatives: p.id === 'auto' ? [...new Set(automaticTunnelOrder(platform).map(id => id === 'cloudflare-quick' ? 'cloudflared' : 'ssh'))] : [], installed: p.id === 'auto' ? automaticTunnelOrder(platform).some(id => Boolean(which(id === 'cloudflare-quick' ? 'cloudflared' : 'ssh'))) : executable ? Boolean(which(executable)) : null, installHint: tunnelInstallHint(p.id) }
  })
}

export function parseTunnelProvider(value: string): TunnelProviderId {
  const match = TUNNEL_PROVIDERS.find(p => p.id === value)
  if (!match) throw new CliError('Unknown tunnel provider.', TUNNEL_PROVIDERS.map(p => p.id).join(', '))
  return match.id
}
export function stableProvider(id: TunnelProviderId): boolean {
  return TUNNEL_PROVIDERS.find(p => p.id === id)!.stable
}

export function parseProviderOrigin(text: string, suffixes: readonly string[]): string | null {
  // Recognize only complete HTTPS origins, including JSON log string fields.
  // No path, credentials, fragments, or attacker-controlled suffixes.
  for (const match of text.matchAll(/(?:^|[\s|"'])https:\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?=$|[\s|"'])/gi)) {
    const host = match[1].toLowerCase()
    if (suffixes.some(s => host.endsWith('.' + s) && host.length > s.length + 1)) return 'https://' + host
  }
  return null
}
export function fixedHttpsOrigin(raw: string): string {
  const url = validatePublicUrl(raw)
  if (!url.startsWith('https://')) throw new CliError('A fixed tunnel requires a canonical HTTPS origin.')
  return url
}
export interface ProviderOptions {
  id: TunnelProviderId
  port: number
  sessionDir: string
  signal: AbortSignal
  sshKey?: string
  ngrokToken?: string
  origin?: string
  credentialsFile?: string
}
function binary(name: string, guidance: string): string {
  const file = which(name)
  if (!file) throw new CliError(`${name} not installed.`, guidance)
  return file
}

export function sshTunnelArgs(id: 'tunnl' | 'tunnl-stable' | 'localhost-run', port: number, key?: string): string[] {
  const stable = id === 'tunnl-stable'
  if (stable && (!key || !path.isAbsolute(key))) throw new CliError('Stable Tunnl.gg requires an absolute --ssh-key path linked to your account.', 'Create/link a dedicated key with ssh -t -i KEY -o IdentitiesOnly=yes link@proxy.tunnl.gg (verify the host key against the provider documentation).')
  return ['-F', '/dev/null', '-n', '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3', '-o', 'ForwardAgent=no', '-o', 'IdentitiesOnly=yes',
    '-o', 'IdentityAgent=none', ...(stable ? ['-i', key!] : ['-o', 'IdentityFile=none']),
    '-R', `80:127.0.0.1:${port}`,
    id === 'localhost-run' ? 'nokey@localhost.run' : stable ? 'stable@proxy.tunnl.gg' : 'proxy.tunnl.gg',
    ...(id === 'localhost-run' ? [] : ['output=json']),
  ]
}

export async function startProvider(opts: ProviderOptions): Promise<QuickTunnel> {
  const { id, port, sessionDir, signal } = opts
  if (!availableTunnelProviders().some(p => p.id === id)) throw new CliError('Tunnel provider is not supported on this platform yet.', 'Choose another provider or use a custom HTTPS endpoint.')
  const base = { home: sessionDir, signal, env: tunnelEnvironment(sessionDir) }
  if (id === 'cloudflare-quick') return startQuickTunnel(binary('cloudflared', tunnelInstallHint(id)), port, sessionDir, signal)
  if (id === 'tunnl' || id === 'tunnl-stable' || id === 'localhost-run') {
    const ssh = binary('ssh', 'Install OpenSSH and verify the provider host key on first connection.')
    if (id === 'tunnl-stable' && opts.sshKey) {
      const info = await fs.lstat(opts.sshKey)
      if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || (info.mode & 0o077)) throw new CliError('The SSH key must be a private regular file owned by the operator.')
    }
    const args = sshTunnelArgs(id, port, opts.sshKey)
    return startTunnelProcess({ ...base, binary: ssh, args, env: { ...base.env, HOME: os.homedir() },
      parseOrigin: text => parseProviderOrigin(text, id === 'localhost-run' ? ['lhr.life', 'lhr.rocks'] : ['tunnl.gg']) })
  }
  if (id === 'ngrok') {
    const ngrok = binary('ngrok', 'Install ngrok: https://ngrok.com/download')
    if (!opts.ngrokToken || /\s/.test(opts.ngrokToken)) throw new CliError('ngrok requires an agent authtoken.', 'Get the token from https://dashboard.ngrok.com/get-started/your-authtoken.')
    const cfg = path.join(sessionDir, 'ngrok.yml')
    // No inspection API; credentials remain in the child environment, not argv.
    await fs.writeFile(cfg, 'version: "3"\nagent:\n  web_addr: false\n  console_ui: false\n', { mode: 0o600 })
    return startTunnelProcess({ ...base, binary: ngrok, args: ['http', `http://127.0.0.1:${port}`, '--config', cfg, '--log=stdout', '--log-format=json', '--inspect=false'],
      env: { ...base.env, NGROK_AUTHTOKEN: opts.ngrokToken },
      parseOrigin: text => parseProviderOrigin(text, ['ngrok-free.dev', 'ngrok-free.app', 'ngrok.app', 'ngrok.dev', 'ngrok.io']) })
  }
  if (id === 'tailscale') {
    const tailscale = binary('tailscale', 'Install and sign in: https://tailscale.com/download; enable Funnel in the tailnet.')
    const status = await run(tailscale, ['serve', 'status', '--json'], { timeoutMs: 10_000, env: base.env })
    if (status.code !== 0) throw new CliError('Could not inspect existing Tailscale Serve configuration.')
    let existing: unknown
    try { existing = JSON.parse(status.stdout || '{}') } catch { throw new CliError('Unrecognized Tailscale Serve status.') }
    // Refuse to overwrite any existing Serve/Funnel routes on the device.
    if (existing !== null && (typeof existing !== 'object' || Array.isArray(existing) || Object.keys(existing).length)) throw new CliError('Existing Tailscale Serve/Funnel configuration detected.', 'Use a dedicated device or the custom endpoint provider; RCM will not replace existing routes.')
    return startTunnelProcess({ ...base, binary: tailscale, args: ['funnel', '--https=443', `http://127.0.0.1:${port}`],
      parseOrigin: text => parseProviderOrigin(text, ['ts.net']), timeoutMs: 60_000 })
  }
  if (id === 'cloudflare-named') {
    const cloudflared = binary('cloudflared', 'Install cloudflared and run cloudflared tunnel login/create/route dns.')
    if (!opts.origin || !opts.credentialsFile || !path.isAbsolute(opts.credentialsFile)) throw new CliError('Named Tunnel requires --origin HTTPS_URL --credentials-file ABS_PATH.')
    const origin = fixedHttpsOrigin(opts.origin)
    const credentialsFile = path.resolve(opts.credentialsFile)
    if (process.platform === 'win32') assertWindowsPrivateFile(credentialsFile)
    const fd = await fs.open(credentialsFile, process.platform === 'win32' ? 'r' : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    let contents: Buffer
    try {
      const info = await fd.stat()
      if (!info.isFile() || info.nlink !== 1 || info.size > 32768 || (process.platform !== 'win32' && (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0))) {
        throw new CliError('Named Tunnel credentials must be a private, user-owned regular file.')
      }
      const data = Buffer.alloc(32769)
      const { bytesRead } = await fd.read(data, 0, data.length, 0)
      if (bytesRead > 32768) throw new CliError('Named Tunnel credential file is too large.')
      contents = data.subarray(0, bytesRead)
    } finally { await fd.close() }
    const creds = JSON.parse(contents.toString('utf8')) as { TunnelID?: string }
    const tunnelId = creds.TunnelID
    if (!tunnelId || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(tunnelId)) throw new CliError('Invalid Cloudflare tunnel credential file.')
    const privateCopy = path.join(sessionDir, 'named-credentials.json')
    await fs.writeFile(privateCopy, contents, { mode: 0o600 })
    const cfg = path.join(sessionDir, 'named.yml')
    // JSON is valid YAML; use exact hostname and a deny-by-default ingress.
    await fs.writeFile(cfg, JSON.stringify({ tunnel: tunnelId, 'credentials-file': privateCopy, ingress: [
      { hostname: new URL(origin).hostname, service: `http://127.0.0.1:${port}` }, { service: 'http_status:404' },
    ] }), { mode: 0o600 })
    return startTunnelProcess({ ...base, binary: cloudflared, args: ['tunnel', '--config', cfg, '--no-autoupdate', 'run', tunnelId],
      parseOrigin: text => text.includes('Registered tunnel connection') ? origin : null })
  }
  if (id === 'custom') {
    if (!opts.origin) throw new CliError('Custom proxy requires --origin and --port.')
    let end!: (value: { code: number | null; signal: string | null }) => void
    const exited = new Promise<{ code: number | null; signal: string | null }>(resolve => { end = resolve })
    return { origin: Promise.resolve(fixedHttpsOrigin(opts.origin)), exited, async close() { end({ code: 0, signal: null }) } }
  }
  throw new CliError('Automatic provider must be resolved before starting.')
}

export const AUTO_TUNNEL_ORDER = ['cloudflare-quick', 'tunnl', 'localhost-run'] as const
