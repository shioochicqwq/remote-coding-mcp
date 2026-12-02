import { spawn } from 'node:child_process'
import { booleanFlag, numberFlag, parseFlags, unknownPositionals } from './args.js'
import { LAYOUT_FLAGS, layoutFromFlags } from './flags.js'
import { CliError, isRoot } from './util.js'
import { startUiServer } from '../ui/server.js'

export function uiHelp(): string {
  return [
    'Usage: rcm ui [--port N] [--no-open] [--fixture] [--prefix DIR] [--etc DIR] [--var DIR]',
    '',
    'Start the local-only management WebUI on 127.0.0.1 (never exposed publicly).',
    '',
    'Options:',
    '  --port N      bind to a specific loopback port (1024-65535; default: random free port)',
    '  --no-open     do not launch a browser; print URL, one-time unlock token, and SSH hint',
    '  --fixture     run in isolated demo fixture mode (zero host side effects)',
    '  --help        show this help message',
  ].join('\n')
}

export function validateUiPort(raw: number | undefined): number {
  if (raw === undefined) return 0
  if (!Number.isInteger(raw) || (raw !== 0 && (raw < 1024 || raw > 65535))) {
    throw new CliError(
      `--port must be 0 or an unprivileged integer between 1024 and 65535, got ${String(raw)}.`,
      'Omit --port to bind a random free loopback port on 127.0.0.1.',
    )
  }
  return raw
}

export interface UiStartupPlan {
  shouldOpenBrowser: boolean
  browserUrl: string | null
  displayUrl: string
  lines: string[]
}

/**
 * Pure presentation and browser-launch decision logic for `rcm ui`.
 * Guarantees:
 * - Never opens a browser when running as root or when `--no-open` is passed.
 * - Never prints the bootstrap token inside the URL on stdout.
 * - Uses URL fragment (`#token=...`) only for direct non-root browser launch, never query strings.
 */
export function planUiStartup(options: {
  port: number
  bootstrapToken: string
  mode: 'real' | 'fixture'
  noOpen: boolean
  runningAsRoot: boolean
  isInteractive?: boolean
}): UiStartupPlan {
  const displayUrl = `http://127.0.0.1:${options.port}/`
  const interactive = options.isInteractive ?? Boolean(process.stdout.isTTY)
  const shouldOpenBrowser = !options.noOpen && !options.runningAsRoot && interactive
  const modeLabel = options.mode === 'fixture' ? ' [FIXTURE DEMO MODE — host side effects disabled]' : ''

  if (shouldOpenBrowser) {
    return {
      shouldOpenBrowser: true,
      browserUrl: `${displayUrl}#token=${encodeURIComponent(options.bootstrapToken)}`,
      displayUrl,
      lines: [
        `Remote Coding MCP — Local Management UI${modeLabel}`,
        `URL: ${displayUrl}`,
        'Opening your browser with a one-time unlock fragment (not logged).',
        'Press Ctrl+C to stop the local UI controller.',
      ],
    }
  }

  const lines = [
    `Remote Coding MCP — Local Management UI${modeLabel}`,
    `URL: ${displayUrl}`,
    `One-time unlock token: ${options.bootstrapToken}`,
    `SSH port-forwarding hint: ssh -L ${options.port}:127.0.0.1:${options.port} <user>@<host>`,
  ]
  if (options.runningAsRoot) {
    lines.push('Browser auto-open is disabled when running as root; open the URL manually and enter the unlock token.')
  }
  lines.push('Press Ctrl+C to stop the local UI controller.')

  return {
    shouldOpenBrowser: false,
    browserUrl: null,
    displayUrl,
    lines,
  }
}

export function launchBrowser(url: string, platform: NodeJS.Platform = process.platform): boolean {
  try {
    let command: string
    let args: string[]
    if (platform === 'darwin') {
      command = 'open'
      args = [url]
    } else if (platform === 'win32') {
      command = 'cmd'
      args = ['/c', 'start', '', url]
    } else {
      command = 'xdg-open'
      args = [url]
    }
    const child = spawn(command, args, {
      detached: true,
      stdio: 'ignore',
    })
    child.unref()
    return true
  } catch {
    return false
  }
}

export async function runUi(argv: readonly string[]): Promise<number> {
  const parsed = parseFlags(argv, {
    ...LAYOUT_FLAGS,
    port: 'number',
    'no-open': 'boolean',
    fixture: 'boolean',
    help: 'boolean',
  })
  if (booleanFlag(parsed.flags, 'help')) {
    console.log(uiHelp())
    return 0
  }
  if (parsed.positional.length > 0) unknownPositionals('ui', parsed.positional)

  const layout = layoutFromFlags(parsed.flags)
  const port = validateUiPort(numberFlag(parsed.flags, 'port'))
  const noOpen = booleanFlag(parsed.flags, 'no-open')
  const mode = booleanFlag(parsed.flags, 'fixture') ? 'fixture' : 'real'

  const server = await startUiServer({ layout, port, mode })
  const startup = planUiStartup({
    port: server.port,
    bootstrapToken: server.bootstrapToken,
    mode: server.mode,
    noOpen,
    runningAsRoot: isRoot(),
  })

  for (const line of startup.lines) {
    console.log(line)
  }

  if (startup.shouldOpenBrowser && startup.browserUrl) {
    const opened = launchBrowser(startup.browserUrl)
    if (!opened) {
      console.log(`Could not launch a browser automatically. Enter this one-time unlock token at ${startup.displayUrl}:`)
      console.log(`One-time unlock token: ${server.bootstrapToken}`)
    }
  }

  await new Promise<void>((resolve) => {
    const shutdown = () => {
      process.off('SIGINT', shutdown)
      process.off('SIGTERM', shutdown)
      void server.close().finally(resolve)
    }
    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)
  })

  return 0
}
