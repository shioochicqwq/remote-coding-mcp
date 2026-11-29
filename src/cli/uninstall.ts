import fs from 'node:fs'
import path from 'node:path'
import { booleanFlag, parseFlags, unknownPositionals } from './args.js'
import { LAYOUT_FLAGS, layoutFromFlags } from './flags.js'
import { isSystemPath, type Layout } from './layout.js'
import {
  CliError,
  confirmAction,
  createOutput,
  isRoot,
  lstatOrNull,
  realpathOrNull,
  run,
  statOrNull,
  which,
} from './util.js'
import { systemctlShow } from './serverenv.js'

export function uninstallHelp(): string {
  return [
    'Usage: rcm uninstall [--yes] [--purge] [--prefix DIR] [--etc DIR] [--var DIR]',
    '',
    'Stops and disables the unit, removes the systemd unit file, the isolated-current',
    'symlink and every release directory beneath <prefix>/releases.',
    'Data, workspaces and credentials are kept unless --purge is given.',
    '--purge is destructive and requires --yes.',
  ].join('\n')
}

function isWithin(target: string, parent: string): boolean {
  return target === parent || target.startsWith(`${parent}${path.sep}`)
}

function removalAllowed(target: string, layout: Layout): boolean {
  return (
    isWithin(target, layout.prefix) ||
    isWithin(target, layout.etc) ||
    isWithin(target, layout.varRoot) ||
    target === layout.unitFile
  )
}

function removePath(target: string, layout: Layout, label: string, output: ReturnType<typeof createOutput>, failures: string[]): boolean {
  if (!removalAllowed(target, layout)) {
    failures.push(`refusing to remove ${target} (outside the configured install paths)`)
    return false
  }
  try {
    fs.rmSync(target, { recursive: true, force: true })
    output.note(`removed ${label}: ${target}`)
    return true
  } catch (error) {
    failures.push(`could not remove ${label} ${target}: ${error instanceof Error ? error.message : String(error)}`)
    return false
  }
}

function removeDirectoryIfEmpty(target: string, output: ReturnType<typeof createOutput>): void {
  try {
    fs.rmdirSync(target)
    output.note(`removed empty directory ${target}`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      output.note(`kept ${target} (still contains files that rcm does not own)`)
    }
  }
}

export async function runUninstall(argv: readonly string[]): Promise<number> {
  const parsed = parseFlags(argv, { ...LAYOUT_FLAGS, purge: 'boolean', yes: 'boolean', json: 'boolean', help: 'boolean' })
  if (booleanFlag(parsed.flags, 'help')) {
    console.log(uninstallHelp())
    return 0
  }
  if (parsed.positional.length > 0) unknownPositionals('uninstall', parsed.positional)
  const purge = booleanFlag(parsed.flags, 'purge')
  const assumeYes = booleanFlag(parsed.flags, 'yes')
  const output = createOutput(booleanFlag(parsed.flags, 'json'))
  const layout = layoutFromFlags(parsed.flags)
  if (isSystemPath(layout.unitDir) || isSystemPath(layout.prefix) || isSystemPath(layout.etc) || isSystemPath(layout.varRoot)) {
    if (!isRoot()) {
      throw new CliError('Uninstalling a system installation requires root.', 'Re-run with sudo.')
    }
  }
  if (purge && !assumeYes) {
    throw new CliError('--purge destroys data and credentials and requires --yes.', 'Re-run with: rcm uninstall --purge --yes')
  }
  const unitExists = statOrNull(layout.unitFile) !== null
  const linkStat = lstatOrNull(layout.currentLink)
  const message = purge
    ? `DESTROY the unit, releases, ALL data/workspaces under ${layout.varRoot} and ALL credentials under ${layout.etc}? This cannot be undone.`
    : `Stop and remove the systemd unit and release files? Data in ${layout.varRoot} and credentials in ${layout.etc} are kept.`
  const confirmed = await confirmAction(message, assumeYes)
  if (!confirmed) {
    output.line('Aborted.')
    return 0
  }
  const failures: string[] = []
  const summary: Record<string, unknown> = { unit_removed: false, releases_removed: false, purged: purge, failures }
  if (unitExists) {
    const systemctl = which('systemctl')
    if (systemctl) {
      const stopped = await run(systemctl, ['disable', '--now', `${layout.unitName}.service`], { timeoutMs: 60_000 })
      if (stopped.code !== 0) {
        output.warn(`systemctl disable --now failed: ${stopped.stderr.trim() || `exit ${stopped.code}`}`)
      }
    } else {
      output.warn('systemctl is not available; removing the unit file without stopping it.')
    }
    if (removePath(layout.unitFile, layout, 'unit file', output, failures)) summary.unit_removed = true
    if (which('systemctl')) {
      const reload = await run('systemctl', ['daemon-reload'], { timeoutMs: 30_000 })
      if (reload.code !== 0) output.warn(`systemctl daemon-reload failed: ${reload.stderr.trim()}`)
    }
  } else {
    const show = await systemctlShow(layout.unitName)
    if (show.ok && show.fields.LoadState !== 'not-found' && show.fields.ActiveState === 'active') {
      output.warn(`${layout.unitName}.service is active but ${layout.unitFile} is missing; stop it manually.`)
    }
  }
  if (linkStat) {
    if (linkStat.isSymbolicLink() || linkStat.isFile()) {
      removePath(layout.currentLink, layout, 'current release link', output, failures)
    } else {
      output.warn(`${layout.currentLink} is a directory, not a symlink; leaving it in place.`)
    }
  }
  const cliLink = path.join(process.env.RCM_BIN_DIR ?? '/usr/local/bin', 'rcm')
  const cliLinkStat = lstatOrNull(cliLink)
  if (cliLinkStat?.isSymbolicLink()) {
    const resolved = realpathOrNull(cliLink)
    if (resolved === null || resolved.startsWith(`${layout.prefix}${path.sep}`)) {
      try {
        fs.rmSync(cliLink, { force: true })
        output.note(`removed CLI symlink: ${cliLink}`)
        summary.cli_link_removed = true
      } catch (error) {
        failures.push(`could not remove ${cliLink}: ${error instanceof Error ? error.message : String(error)}`)
      }
    } else {
      output.warn(`${cliLink} points outside ${layout.prefix}; leaving it in place.`)
    }
  }
  if (statOrNull(layout.releasesDir)) {
    if (removePath(layout.releasesDir, layout, 'release directory', output, failures)) summary.releases_removed = true
  }
  if (purge) {
    removePath(layout.varRoot, layout, 'data and workspaces', output, failures)
    for (const entry of [layout.envFile, layout.ownerPasswordFile, layout.githubTokenFile, layout.clientsDir, layout.clientSecretsDir]) {
      if (statOrNull(entry)) removePath(entry, layout, 'credential', output, failures)
    }
    removeDirectoryIfEmpty(layout.etc, output)
    removeDirectoryIfEmpty(layout.prefix, output)
    summary.purged = failures.length === 0
  } else {
    output.note(`kept data: ${layout.varRoot}`)
    output.note(`kept credentials: ${layout.etc}`)
    if (statOrNull(layout.prefix)) removeDirectoryIfEmpty(layout.prefix, output)
  }
  if (parsed.flags.json) {
    output.jsonOut({
      ...summary,
      data_dir: purge ? null : layout.varRoot,
      etc_dir: purge ? null : layout.etc,
      releases_dir: layout.releasesDir,
    })
    return failures.length > 0 ? 1 : 0
  }
  output.line('')
  if (failures.length > 0) {
    output.line('Uninstall finished with problems:')
    for (const failure of failures) output.line(`  - ${failure}`)
    return 1
  }
  output.line(purge ? 'Uninstalled remote-coding-mcp and purged data/credentials.' : 'Uninstalled remote-coding-mcp; data and credentials were kept.')
  if (!purge) {
    output.line(`  data:        ${layout.varRoot} (delete with: rcm uninstall --purge --yes)`)
    output.line(`  credentials: ${layout.etc} (contains GitHub token and OAuth clients)`)
  }
  return 0
}
