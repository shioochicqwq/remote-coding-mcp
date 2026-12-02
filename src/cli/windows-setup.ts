import fs from 'node:fs/promises'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { ensureWindowsPrivateDirectory, assertWindowsPrivatePaths, assertWindowsPrivateFile, takeWindowsForegroundLock } from '../platform/windows-acl.js'
import { booleanFlag, numberFlag, stringFlag, unknownPositionals, type ParsedFlags } from './args.js'
import { layoutFromFlags } from './flags.js'
import { mergeEnvText, parseEnvText } from './layout.js'
import { validateAllowedRepos, validatePort, validatePublicUrl, resolveGithubToken } from './serverenv.js'
import { connectGemini } from './connect.js'
import { CliError, Prompter, writeManagedFile, type Output } from './util.js'

/** Experimental native Windows user-mode setup. No system service or elevation. */
export async function runWindowsSetup(parsed: ParsedFlags, output: Output): Promise<number> {
  const { flags } = parsed
  if (parsed.positional.length) unknownPositionals('setup', parsed.positional)
  if (!booleanFlag(flags, 'experimental-windows') || !booleanFlag(flags, 'full-access') || booleanFlag(flags, 'sandboxed')) {
    throw new CliError('Native Windows setup needs --experimental-windows --full-access.', 'This is unsandboxed, single-user OAuth. Use WSL2 for sandboxed service mode.')
  }
  for (const flag of ['unit-dir', 'unit-name', 'client-name', 'client-redirect', 'client-out', 'allow-public-macos']) {
    if (flags[flag] !== undefined) throw new CliError(`--${flag} is not supported in experimental Windows setup; use rcm client after setup.`)
  }
  const layout = layoutFromFlags(flags)
  const base = path.dirname(layout.etc)
  const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
  if (!eq(layout.etc, path.join(base, 'etc')) || !eq(layout.prefix, path.join(base, 'app')) ||
      !eq(layout.varRoot, path.join(base, 'var')) || !eq(layout.dataDir, path.join(base, 'var', 'control')) ||
      !eq(layout.workspaceDir, path.join(base, 'var', 'workspaces'))) throw new CliError('Use a dedicated Windows layout (app, etc and var under one base).')
  const noninteractive = booleanFlag(flags, 'non-interactive')
  const json = booleanFlag(flags, 'json')
  const prompt = new Prompter()
  let port: number, origin: string, repos: string[], token: string | null
  try {
    output.warn('Experimental Windows full access: authorized MCP clients can execute commands with your login account permissions, including its files, credentials and network. Use only a trusted dedicated account.')
    if (!booleanFlag(flags, 'yes') && (noninteractive || !await prompt.askYesNo('Accept full-access native Windows OAuth?', false))) throw new CliError('Explicit full-access confirmation required; no credentials saved.')
    if (noninteractive && (!flags['public-url'] || !flags.repos || !flags.port)) throw new CliError('--non-interactive requires --public-url, --port and --repos.')
    port = validatePort(numberFlag(flags, 'port') ?? (noninteractive ? undefined : Number(await prompt.ask('Loopback port', '3101'))))
    origin = validatePublicUrl(stringFlag(flags, 'public-url') ?? await prompt.ask('Public HTTPS origin (or loopback for local testing)', `http://127.0.0.1:${port}`))
    repos = validateAllowedRepos(stringFlag(flags, 'repos') ?? await prompt.ask('Allowed GitHub repositories (comma separated)'))
    for (const dir of [base, layout.prefix, layout.etc, layout.varRoot, layout.dataDir, layout.workspaceDir, layout.clientsDir, layout.clientSecretsDir]) {
      ensureWindowsPrivateDirectory(dir)
    }
    try { await fs.lstat(layout.githubTokenFile); assertWindowsPrivateFile(layout.githubTokenFile) }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err }
    token = (await resolveGithubToken(layout, stringFlag(flags, 'github-token-file'))).token
    if (!token && !noninteractive) token = await prompt.askSecret('GitHub token (input hidden)')
    if (!token || /\s/.test(token)) throw new CliError('A GitHub credential is required.')
  } finally { prompt.close() }
  const release = takeWindowsForegroundLock(layout.varRoot)
  try {
    let existingEnv: string | null = null
    try { await fs.lstat(layout.envFile); assertWindowsPrivateFile(layout.envFile); existingEnv = await fs.readFile(layout.envFile, 'utf8') }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err }
    if (existingEnv && parseEnvText(existingEnv).PUBLIC_BASE_URL && parseEnvText(existingEnv).PUBLIC_BASE_URL !== origin) {
      throw new CliError('Refusing to change the existing OAuth origin in place.', 'Use the current origin, or create a separate dedicated profile and reconnect. Existing credentials were not changed.')
    }
    for (const file of [layout.githubTokenFile, layout.ownerPasswordFile]) {
      try { await fs.lstat(file); assertWindowsPrivateFile(file) } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err }
    }
    const desired: Record<string,string> = {
      DEPLOYMENT_PROFILE: 'isolated', AUTH_MODE: 'oauth21', EXEC_BACKEND: 'local', ALLOW_UNSANDBOXED_EXEC: '1',
      ALLOW_WINDOWS_OAUTH: '1', HOST: '127.0.0.1', PORT: String(port), PUBLIC_BASE_URL: origin,
      ALLOWED_REPOS: repos.join(','), DATA_DIR: layout.dataDir, WORKSPACE_DIR: layout.workspaceDir,
      OAUTH_CLIENT_REGISTRY: layout.clientsDir, RUNTIME_PROVIDER: 'native', RUNTIME_TOOL_MODE: 'compatible',
      ENABLED_RUNTIME_PROVIDERS: 'native', WORKSPACE_SHARING: 'explicit', ALLOW_PROTECTED_BRANCH_PUSH: '0',
    }
    await writeManagedFile(layout.githubTokenFile, token + '\n', { mode: 0o600 })
    // Owner-password is a compatibility file; manual client registry remains mandatory.
    try { await fs.writeFile(layout.ownerPasswordFile, randomBytes(32).toString('hex') + '\n', { flag: 'wx', mode: 0o600 }) }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err }
    await writeManagedFile(layout.envFile, mergeEnvText(existingEnv, desired, ['MODEL_BROKER_SOCKET', 'PI_INSTALL_PATH', 'DSH_INSTALL_PATH', 'CODEX_INSTALL_PATH', 'RUNTIME_INSTALL_PATH', 'RUNTIME_PRESET']).text, { mode: 0o600 })
    assertWindowsPrivatePaths([layout.githubTokenFile, layout.ownerPasswordFile, layout.envFile])
    const client = await connectGemini({ layout, output })
    if (json) output.jsonOut({ ok: true, service: { installed: false, started: false }, endpoint: origin + '/mcp', client_id: client.clientId, secret_file: client.secretFile })
    else {
      output.line(`MCP URL: ${origin}/mcp`)
      output.line(`Client ID: ${client.clientId}`)
      output.line(`Private OAuth credential file: ${client.secretFile ?? '(use rcm connect --rotate to recover)'}`)
      output.line('Run rcm serve to start the foreground OAuth service; forward your HTTPS proxy/tunnel to the selected loopback port.')
    }
    return 0
  } finally { release() }
}
