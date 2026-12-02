import { spawn } from 'node:child_process'
import { booleanFlag, numberFlag, parseFlags, unknownPositionals } from './args.js'
import { LAYOUT_FLAGS, layoutFromFlags } from './flags.js'
import { CliError, isRoot } from './util.js'
import { startUiServer } from '../ui/server.js'

export function uiHelp(): string {
  return [
    'Usage: rcm ui [--port N] [--no-open] [--fixture] [--prefix DIR] [--etc DIR] [--var DIR]',
    '',
    'Start the local-only management WebUI on 127.0.0.1 from a private interactive terminal.',
    'Enter the one-time terminal code in the page within 5 minutes. Restart to unlock again.',
    '',
    'Options:',
    '  --port N      bind to a specific loopback port (1024-65535; default: random free port)',
    '  --no-open     do not launch a browser; open the tokenless URL manually',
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

/** Startup output and browser argv are always tokenless. */
export function planUiStartup(options: {
  port: number
  mode: 'real' | 'fixture'
  noOpen: boolean
  runningAsRoot: boolean
  isInteractive?: boolean
}): UiStartupPlan {
  const displayUrl = `http://127.0.0.1:${options.port}/`
  const shouldOpenBrowser = !options.noOpen && !options.runningAsRoot &&
    (options.isInteractive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY)) && process.platform !== 'win32'
  return {
    shouldOpenBrowser,
    browserUrl: shouldOpenBrowser ? displayUrl : null,
    displayUrl,
    lines: [
      `Remote Coding MCP — Local Management UI${options.mode === 'fixture' ? ' [FIXTURE DEMO MODE — host side effects disabled]' : ' [read-only]'}`,
      `URL: ${displayUrl}`,
      'Enter the one-time unlock code from this private terminal; it expires in 5 minutes.',
      'Press Ctrl+C to stop the local UI controller.',
    ],
  }
}

export function launchBrowser(url: string, platform: NodeJS.Platform = process.platform): void {
  // No shell, no token, no inherited API credentials. On Windows leave the
  // browser launch to the user rather than going through cmd.exe.
  if (!/^http:\/\/127\.0\.0\.1:[0-9]{1,5}\/$/.test(url) || platform === 'win32') return
  const cmd = platform === 'darwin' ? '/usr/bin/open' : '/usr/bin/xdg-open'
  const env: NodeJS.ProcessEnv = {}
  for (const key of ['HOME', 'PATH', 'LANG', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_CURRENT_DESKTOP']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  try {
    const child = spawn(cmd, [url], { env, detached: true, stdio: 'ignore' })
    child.on('error', () => process.stderr.write('Could not open a browser. Open the displayed URL manually.\n'))
    child.on('exit', code => { if (code) process.stderr.write('Open the displayed URL manually.\n') })
    child.unref()
  } catch {
    process.stderr.write('Open the displayed URL manually.\n')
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

  if (!process.stdin.isTTY || !process.stdout.isTTY || !process.stderr.isTTY) throw new CliError('rcm ui requires a private interactive terminal for the one-time unlock code.')
  if (isRoot()) throw new CliError('Run rcm ui without sudo as an unprivileged user.')
  const layout = layoutFromFlags(parsed.flags)
  const port = validateUiPort(numberFlag(parsed.flags, 'port'))
  const noOpen = booleanFlag(parsed.flags, 'no-open')
  const mode = booleanFlag(parsed.flags, 'fixture') ? 'fixture' : 'real'

  const server = await startUiServer({ layout, port, mode })
  const startup = planUiStartup({
    port: server.port,
    mode: server.mode,
    noOpen,
    runningAsRoot: isRoot(),
  })

  for (const line of startup.lines) {
    console.log(line)
  }

  process.stderr.write(`One-time unlock code: ${server.bootstrapToken}\n`)
  if (startup.browserUrl) launchBrowser(startup.browserUrl)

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
