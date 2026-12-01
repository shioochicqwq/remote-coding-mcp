import fs from 'node:fs'
import path from 'node:path'
import { booleanFlag, numberFlag, parseFlags, stringFlag, unknownPositionals } from './args.js'
import { findExecutable } from './probe.js'
import { CliError, createOutput, run } from './util.js'

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/

export interface DotEnvLoadResult {
  loaded: boolean
  path: string
  loadedKeys: string[]
  skippedKeys: string[]
}

export interface DevInitResult {
  path: string
  created: boolean
}

export interface DevGithubTokenResult {
  found: boolean
  source: 'env' | 'gh' | null
}

/**
 * Zero-dependency .env parser supporting comments, blank lines, optional
 * `export ` prefixes, single quotes, and double quotes with common escapes.
 */
export function parseDotEnv(text: string): Record<string, string> {
  const result: Record<string, string> = {}
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    if (line.startsWith('export ') || line.startsWith('export\t')) {
      line = line.slice(6).trim()
    }
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    if (!ENV_KEY.test(key)) continue
    const rawValue = line.slice(eq + 1).trim()
    result[key] = parseDotEnvValue(rawValue)
  }
  return result
}

function parseDotEnvValue(raw: string): string {
  if (!raw) return ''
  const first = raw[0]
  if (first === "'") {
    const end = raw.indexOf("'", 1)
    if (end >= 1) return raw.slice(1, end)
    return raw.slice(1)
  }
  if (first === '"') {
    let out = ''
    for (let i = 1; i < raw.length; i += 1) {
      const ch = raw[i]
      if (ch === '\\' && i + 1 < raw.length) {
        const next = raw[i + 1]
        if (next === 'n') out += '\n'
        else if (next === 'r') out += '\r'
        else if (next === 't') out += '\t'
        else if (next === '"' || next === '\\') out += next
        else out += `\\${next}`
        i += 1
        continue
      }
      if (ch === '"') return out
      out += ch
    }
    return out
  }
  // Unquoted value: strip inline comment preceded by whitespace.
  const commentIndex = raw.search(/\s+#/)
  return (commentIndex >= 0 ? raw.slice(0, commentIndex) : raw).trim()
}

/**
 * Load variables from a .env file into `targetEnv` without overwriting keys
 * that are already defined in `targetEnv`.
 */
export function loadDotEnvFile(filePath: string, targetEnv: NodeJS.ProcessEnv = process.env): DotEnvLoadResult {
  const resolved = path.resolve(filePath)
  let raw: string
  try {
    raw = fs.readFileSync(resolved, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { loaded: false, path: resolved, loadedKeys: [], skippedKeys: [] }
    }
    throw new CliError(`Could not read env file ${resolved}: ${error instanceof Error ? error.message : String(error)}`)
  }
  const parsed = parseDotEnv(raw)
  const loadedKeys: string[] = []
  const skippedKeys: string[] = []
  for (const [key, value] of Object.entries(parsed)) {
    if (targetEnv[key] === undefined) {
      targetEnv[key] = value
      loadedKeys.push(key)
    } else {
      skippedKeys.push(key)
    }
  }
  return { loaded: true, path: resolved, loadedKeys, skippedKeys }
}

export function renderDevEnvTemplate(options: { port?: number } = {}): string {
  const port = options.port ?? 3101
  return [
    '# Local development configuration for remote-coding-mcp ("rcm dev")',
    '# Values here only fill unset environment variables; shell env vars always take precedence.',
    'DEPLOYMENT_PROFILE=development',
    'AUTH_MODE=none',
    'EXEC_BACKEND=local',
    'HOST=127.0.0.1',
    `PORT=${port}`,
    'DATA_DIR=.rcm-dev-data',
    'ALLOWED_REPOS=*',
    '',
    '# Optional: set GITHUB_TOKEN if you do not use "gh auth login"',
    '# GITHUB_TOKEN=github_pat_...',
    '',
    '# Optional: enable additional coding harnesses',
    '# ENABLED_RUNTIME_PROVIDERS=native,pi,codex,dsh',
    '',
  ].join('\n')
}

export function initDevEnvFile(
  filePath: string,
  options: { force?: boolean; port?: number } = {},
): DevInitResult {
  const resolved = path.resolve(filePath)
  if (fs.existsSync(resolved) && !options.force) {
    throw new CliError(
      `${resolved} already exists.`,
      'Pass --force to overwrite it, or edit the existing file directly.',
    )
  }
  fs.mkdirSync(path.dirname(resolved), { recursive: true })
  fs.writeFileSync(resolved, renderDevEnvTemplate({ port: options.port }), { encoding: 'utf8', mode: 0o600 })
  return { path: resolved, created: true }
}

export function applyDevDefaults(
  targetEnv: NodeJS.ProcessEnv,
  options: { port?: number; cwd?: string } = {},
): Record<string, string> {
  const cwd = options.cwd ?? process.cwd()
  const defaults: Record<string, string> = {
    DEPLOYMENT_PROFILE: 'development',
    AUTH_MODE: 'none',
    EXEC_BACKEND: 'local',
    HOST: '127.0.0.1',
    PORT: String(options.port ?? 3101),
    DATA_DIR: path.resolve(cwd, '.rcm-dev-data'),
    ALLOWED_REPOS: '*',
  }
  const applied: Record<string, string> = {}
  for (const [key, value] of Object.entries(defaults)) {
    if (key === 'PORT' && options.port !== undefined) {
      targetEnv.PORT = String(options.port)
      applied.PORT = String(options.port)
      continue
    }
    if (!targetEnv[key]) {
      targetEnv[key] = value
      applied[key] = value
    }
  }
  // Map friendly AUTH_MODE=dev to 'none' for local development so loadConfig() does not fall back to oauth21.
  if (targetEnv.AUTH_MODE?.trim().toLowerCase() === 'dev') {
    targetEnv.AUTH_MODE = 'none'
  }
  return applied
}

export async function resolveDevGithubToken(targetEnv: NodeJS.ProcessEnv): Promise<DevGithubTokenResult> {
  if (targetEnv.GITHUB_TOKEN?.trim()) {
    return { found: true, source: 'env' }
  }
  const gh = findExecutable(['gh', '/usr/bin/gh', '/usr/local/bin/gh'])
  if (!gh) return { found: false, source: null }
  try {
    const result = await run(gh, ['auth', 'token'], {
      timeoutMs: 10_000,
      env: { ...targetEnv, GH_PROMPT_DISABLED: '1' },
    })
    const token = result.stdout.trim()
    if (result.code === 0 && token && !/\s/.test(token)) {
      targetEnv.GITHUB_TOKEN = token
      return { found: true, source: 'gh' }
    }
  } catch {
    // Non-blocking in dev mode.
  }
  return { found: false, source: null }
}

export function devHelp(): string {
  return [
    'Usage: rcm dev [options]',
    '',
    'Start a local development server with safe loopback defaults and automatic .env loading.',
    '',
    'Options:',
    '  --init              generate a starter .env file (fails if it exists unless --force)',
    '  --force             overwrite an existing .env file when used with --init',
    '  --env-file PATH     path to .env file (default: ./.env)',
    '  --port N            loopback port to listen on (default: 3101)',
    '  --help              show this help',
    '',
    'Defaults applied when unset:',
    '  DEPLOYMENT_PROFILE=development  AUTH_MODE=none  EXEC_BACKEND=local',
    '  HOST=127.0.0.1  PORT=3101  DATA_DIR=.rcm-dev-data  ALLOWED_REPOS=*',
  ].join('\n')
}

export async function runDev(argv: readonly string[]): Promise<number> {
  const parsed = parseFlags(argv, {
    init: 'boolean',
    force: 'boolean',
    'env-file': 'string',
    port: 'number',
    help: 'boolean',
  })
  if (booleanFlag(parsed.flags, 'help')) {
    console.log(devHelp())
    return 0
  }
  if (parsed.positional.length > 0) unknownPositionals('dev', parsed.positional)
  const portFlag = numberFlag(parsed.flags, 'port')
  if (portFlag !== undefined && (!Number.isInteger(portFlag) || portFlag < 1 || portFlag > 65535)) {
    throw new CliError(`--port must be an integer between 1 and 65535, got ${portFlag}.`)
  }
  const envFile = stringFlag(parsed.flags, 'env-file') ?? path.resolve(process.cwd(), '.env')
  const output = createOutput(false)

  if (booleanFlag(parsed.flags, 'init')) {
    const result = initDevEnvFile(envFile, {
      force: booleanFlag(parsed.flags, 'force'),
      port: portFlag,
    })
    output.line(`Created ${result.path}`)
    output.line('Next: run "rcm dev" to start the local development server.')
    return 0
  }

  const envLoad = loadDotEnvFile(envFile, process.env)
  if (envLoad.loaded) {
    output.note(`Loaded ${envLoad.loadedKeys.length} variable(s) from ${envLoad.path}`)
  } else if (stringFlag(parsed.flags, 'env-file')) {
    throw new CliError(`Env file not found: ${envLoad.path}`, 'Run "rcm dev --init" to create one.')
  }

  applyDevDefaults(process.env, { port: portFlag })

  const ghResult = await resolveDevGithubToken(process.env)
  if (ghResult.source === 'gh') {
    output.note('Loaded GITHUB_TOKEN from "gh auth token".')
  } else if (!ghResult.found) {
    output.warn(
      'GITHUB_TOKEN is not set and "gh auth token" was unavailable; GitHub tools will fail until you set GITHUB_TOKEN or run "gh auth login".',
    )
  }

  const [{ loadConfig }, { startRemoteCodingServer }] = await Promise.all([
    import('../config.js'),
    import('../server.js'),
  ])
  const config = loadConfig()
  const running = await startRemoteCodingServer(config)

  output.line('')
  output.line(`remote-coding-mcp dev server ready (${config.deploymentProfile}, auth=${config.authMode}, exec=${config.execBackend})`)
  output.line(`  MCP endpoint:   ${running.baseUrl}/mcp`)
  for (const provider of config.enabledRuntimeProviders) {
    output.line(`  Harness (${provider}): ${running.baseUrl}/mcp/${provider}`)
  }
  output.line(`  Health check:   ${running.baseUrl}/healthz`)
  output.line(`  Data dir:       ${config.dataDir}`)
  output.line('')
  output.line('Press Ctrl+C to stop.')

  await new Promise<void>((resolve) => {
    let stopping = false
    const shutdown = async (signal: string) => {
      if (stopping) return
      stopping = true
      output.note(`Received ${signal}, shutting down...`)
      await running.close()
      resolve()
    }
    process.once('SIGINT', () => void shutdown('SIGINT'))
    process.once('SIGTERM', () => void shutdown('SIGTERM'))
  })

  return 0
}
