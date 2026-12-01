import { booleanFlag, parseFlags, unknownPositionals } from './args.js'
import { LAYOUT_FLAGS, layoutFromFlags } from './flags.js'
import { installedVersion } from './layout.js'
import { renderDoctorReport, runDoctor } from './doctor.js'
import { runDev } from './dev.js'
import { runSetup } from './setup.js'
import { isServiceAction, runLogs, runServiceAction, runStatus } from './service.js'
import { runClient } from './client.js'
import { runWorkspace } from './workspace.js'
import { runRuntime } from './runtime.js'
import { runModel } from './model.js'
import { runProxy } from './proxy.js'
import { runUninstall } from './uninstall.js'
import { runUpdate } from './update.js'
import { CliError, createOutput } from './util.js'

export const MAIN_USAGE = [
  'remote-coding-mcp installer and management CLI',
  '',
  'Usage: rcm <command> [options]',
  '',
  'Commands:',
  '  setup                 interactive installer (or --non-interactive with flags)',
  '  dev [--init]          start local dev server with .env loading and safe defaults',
  '  start|stop|restart    control the systemd unit',
  '  status                version, unit state, listen address, profile, storage',
  '  logs [--lines N]      last N journal entries',
  '  doctor [--json]       read-only health checks; exit non-zero on FAIL',
  '  update [--version V]  verified release update with automatic rollback',
  '  client create <name> [redirect] [--preset P] [--out FILE]',
  '  client export <id|name> [--format F] [--harness H] [--secret-file FILE]',
  '  client list           registered clients (never prints secrets)',
  '  client revoke <id>    revoke a client (no restart needed)',
  '  workspace list        workspaces from the control-plane state',
  '  workspace clean       preview and delete workspace checkouts',
  '  runtime detect|status|use|enable|disable  manage coding runtime providers',
  '  model setup|status|test  configure, inspect and probe the model broker',
  '  proxy init <caddy|cloudflared|tailscale>  generate HTTPS reverse-proxy config',
  '  uninstall [--purge]   remove unit and releases (keeps data unless --purge)',
  '  version               print CLI, Node and release information',
  '',
  'Common options:',
  '  --prefix DIR          install prefix (env RCM_PREFIX, default /opt/remote-coding-mcp)',
  '  --etc DIR             config root (env RCM_ETC, default /etc/remote-coding-mcp)',
  '  --var DIR             state root (env RCM_VAR, default /var/lib/remote-coding-mcp-isolated)',
  '  --json                machine-readable output where supported',
  '  --yes                 skip confirmations for destructive actions',
  '',
  'Run "rcm <command> --help" for command-specific options.',
].join('\n')

export function versionHelp(): string {
  return 'Usage: rcm version [--json]'
}

async function runVersion(argv: readonly string[]): Promise<number> {
  const parsed = parseFlags(argv, { ...LAYOUT_FLAGS, json: 'boolean', help: 'boolean' })
  if (booleanFlag(parsed.flags, 'help')) {
    console.log(versionHelp())
    return 0
  }
  if (parsed.positional.length > 0) unknownPositionals('version', parsed.positional)
  const output = createOutput(booleanFlag(parsed.flags, 'json'))
  const layout = layoutFromFlags(parsed.flags)
  const installed = installedVersion(layout)
  const summary = {
    version: layout.version,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    release_root: layout.root,
    prefix: layout.prefix,
    installed_version: installed,
    current_release: layout.currentLink,
  }
  if (parsed.flags.json) {
    output.jsonOut(summary)
    return 0
  }
  output.line(`remote-coding-mcp ${layout.version}`)
  output.line(`node ${process.version} (${process.platform}-${process.arch})`)
  output.line(`cli root ${layout.root}`)
  if (installed && installed !== layout.version) {
    output.line(`installed release ${installed} (${layout.currentLink})`)
  }
  return 0
}

async function runDoctorCommand(argv: readonly string[]): Promise<number> {
  const parsed = parseFlags(argv, { ...LAYOUT_FLAGS, json: 'boolean', help: 'boolean' })
  if (booleanFlag(parsed.flags, 'help')) {
    console.log(
      [
        'Usage: rcm doctor [--json] [--prefix DIR] [--etc DIR] [--var DIR]',
        '',
        'Read-only checks: runtime tools, live bwrap/user-namespace probe, configuration,',
        'systemd unit, port, storage/permissions, GitHub REST, local OAuth endpoints,',
        'public URL TLS/healthz/401. Never modifies the system. Exit non-zero on FAIL.',
      ].join('\n'),
    )
    return 0
  }
  if (parsed.positional.length > 0) unknownPositionals('doctor', parsed.positional)
  const output = createOutput(booleanFlag(parsed.flags, 'json'))
  const layout = layoutFromFlags(parsed.flags)
  const report = await runDoctor(layout)
  if (parsed.flags.json) {
    output.jsonOut({ ok: report.ok, version: report.version, checks: report.checks })
    return report.ok ? 0 : 1
  }
  output.line(`remote-coding-mcp doctor (release ${report.version})`)
  renderDoctorReport(report, output)
  return report.ok ? 0 : 1
}

export async function main(argv: readonly string[]): Promise<number> {
  try {
    const [command, ...rest] = argv
    if (command === undefined || command === 'help' || command === '--help' || command === '-h') {
      console.log(MAIN_USAGE)
      return command === undefined ? 1 : 0
    }
    if (command === 'version' || command === '--version' || command === '-v') return await runVersion(rest)
    if (command === 'setup') return await runSetup(rest)
    if (command === 'dev') return await runDev(rest)
    if (isServiceAction(command)) return await runServiceAction(command, rest)
    if (command === 'status') return await runStatus(rest)
    if (command === 'logs') return await runLogs(rest)
    if (command === 'doctor') return await runDoctorCommand(rest)
    if (command === 'update') return await runUpdate(rest)
    if (command === 'client') return await runClient(rest)
    if (command === 'workspace') return await runWorkspace(rest)
    if (command === 'runtime') return await runRuntime(rest)
    if (command === 'model') return await runModel(rest)
    if (command === 'proxy') return await runProxy(rest)
    if (command === 'uninstall') return await runUninstall(rest)
    throw new CliError(`Unknown command "${command}".`, 'Run "rcm --help" to list commands.')
  } catch (error) {
    if (error instanceof CliError) {
      console.error(`error: ${error.message}`)
      if (error.hint) console.error(`hint: ${error.hint}`)
      if (error.message === 'Setup cancelled.') console.error('No changes were made.')
      return error.exitCode
    }
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
}
