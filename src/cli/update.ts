import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { booleanFlag, parseFlags, stringFlag, unknownPositionals } from './args.js'
import { LAYOUT_FLAGS, layoutFromFlags } from './flags.js'
import { GITHUB_REPOSITORY, isSystemPath, readPackageVersion, type Layout } from './layout.js'
import {
  CliError,
  confirmAction,
  createOutput,
  downloadFile,
  firstLine,
  formatBytes,
  httpRequest,
  isRoot,
  parseVersion,
  realpathOrNull,
  run,
  sha256File,
  statOrNull,
  which,
  type Output,
} from './util.js'
import { isFullAccess, loadServerEnv, waitForHealth } from './serverenv.js'
import { inspectSystemdUnit, MODEL_BROKER_UNIT } from './model.js'
import { nodeVersionOk } from './probe.js'

export function updateHelp(): string {
  return [
    'Usage: rcm update [--version V] [--yes] [--json] [--prefix DIR] [--etc DIR] [--var DIR]',
    '',
    'Downloads the GitHub release tarball, verifies SHA256SUMS, extracts it into',
    '<prefix>/releases/<version>, swaps the isolated-current symlink, restarts the unit,',
    'verifies /healthz and automatically rolls back to the previous release on failure.',
    'Without --version the latest GitHub release is used. Non-interactive runs need --yes.',
  ].join('\n')
}

function archName(): string {
  if (process.arch === 'x64') return 'x64'
  if (process.arch === 'arm64') return 'arm64'
  throw new CliError(`Unsupported architecture "${process.arch}" for release artifacts.`, 'Only linux-x64 and linux-arm64 releases are published.')
}

function releaseBaseUrl(version: string): string {
  return `https://github.com/${GITHUB_REPOSITORY}/releases/download/v${version}`
}

function archiveName(version: string): string {
  return `remote-coding-mcp-${version}-linux-${archName()}.tar.gz`
}

async function fetchLatestVersion(): Promise<string> {
  const response = await httpRequest(`https://api.github.com/repos/${GITHUB_REPOSITORY}/releases/latest`, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'remote-coding-mcp-cli',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    timeoutMs: 15_000,
    maxBytes: 512 * 1024,
  })
  if (response.status !== 200) {
    throw new CliError(
      `Could not resolve the latest release (HTTP ${response.status}).`,
      'Pass an explicit version, for example: rcm update --version 0.2.0',
    )
  }
  let tag: unknown
  try {
    tag = (JSON.parse(response.body) as { tag_name?: unknown }).tag_name
  } catch {
    tag = undefined
  }
  if (typeof tag !== 'string') {
    throw new CliError('The latest release response did not contain a tag_name.', 'Pass --version explicitly.')
  }
  return tag.replace(/^v/, '')
}

function normaliseVersion(raw: string): string {
  const version = raw.trim().replace(/^v/, '')
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
    throw new CliError(`Invalid version "${raw}".`, 'Use a release version such as 0.2.0.')
  }
  return version
}

function expectedChecksum(sums: string, filename: string): string | null {
  for (const line of sums.split('\n')) {
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line.trim())
    if (!match) continue
    const entry = match[2].trim()
    if (entry === filename || path.basename(entry) === filename) return match[1].toLowerCase()
  }
  return null
}

async function validateArchive(tarPath: string, tarBinary: string): Promise<void> {
  const listing = await run(tarBinary, ['-tzf', tarPath], { timeoutMs: 120_000 })
  if (listing.code !== 0) {
    throw new CliError(`The downloaded archive could not be listed: ${firstLine(listing.stderr) || `tar exited ${listing.code}`}`)
  }
  const entries = listing.stdout.split('\n').map((line) => line.trim()).filter(Boolean)
  for (const entry of entries) {
    if (entry.startsWith('/') || entry.startsWith('./')) {
      if (entry.startsWith('./')) continue
      throw new CliError(`Refusing to extract an archive containing the absolute path ${entry}.`)
    }
    if (entry.split('/').includes('..')) {
      throw new CliError(`Refusing to extract an archive containing a parent-directory path (${entry}).`)
    }
  }
  for (const required of ['bin/rcm.mjs', 'dist/src/index.js', 'package.json']) {
    if (!entries.some((entry) => entry === required || entry === `./${required}`)) {
      throw new CliError(`The release archive is incomplete: ${required} is missing.`)
    }
  }
}

async function extractArchive(tarPath: string, destination: string, tarBinary: string): Promise<void> {
  fs.mkdirSync(destination, { recursive: true, mode: 0o755 })
  const result = await run(tarBinary, ['-xzf', tarPath, '-C', destination], { timeoutMs: 300_000 })
  if (result.code !== 0) {
    throw new CliError(`Extracting the release archive failed: ${firstLine(result.stderr) || `tar exited ${result.code}`}`)
  }
}

async function ensureNodeRuntime(staging: string, currentRelease: string, output: Output): Promise<void> {
  const staged = path.join(staging, 'bin', 'node')
  const current = path.join(currentRelease, 'bin', 'node')
  if (!fs.existsSync(staged)) {
    let source: string
    if (fs.existsSync(current) && fs.statSync(current).isFile()) {
      source = current
      output.note(`reusing the Node runtime from ${currentRelease}`)
    } else {
      source = fs.realpathSync(process.execPath)
      output.note(`copying the current Node runtime ${source} into the release`)
    }
    fs.mkdirSync(path.dirname(staged), { recursive: true, mode: 0o755 })
    fs.copyFileSync(source, staged)
    fs.chmodSync(staged, 0o755)
  }
  const probe = await run(staged, ['--version'], { timeoutMs: 15_000 })
  const parsed = parseVersion(probe.stdout)
  if (probe.code !== 0 || !nodeVersionOk(parsed)) {
    throw new CliError(
      `The release runtime ${staged} is not a working Node >= 20.19 (${parsed ? parsed.join('.') : 'unknown'}).`,
      'Install Node >= 20.19 on the host and re-run; the service must never fall back to an unsandboxed runtime.',
    )
  }
}

function setCurrentLink(layout: Layout, target: string | null): void {
  if (target === null) {
    fs.rmSync(layout.currentLink, { force: true })
    return
  }
  const temporary = path.join(layout.prefix, `.isolated-current.${process.pid}.${crypto.randomBytes(3).toString('hex')}`)
  fs.rmSync(temporary, { force: true })
  fs.symlinkSync(target, temporary, 'dir')
  fs.renameSync(temporary, layout.currentLink)
}

export async function runUpdate(argv: readonly string[]): Promise<number> {
  const parsed = parseFlags(argv, {
    ...LAYOUT_FLAGS,
    version: 'string',
    yes: 'boolean',
    json: 'boolean',
    help: 'boolean',
  })
  if (booleanFlag(parsed.flags, 'help')) {
    console.log(updateHelp())
    return 0
  }
  if (parsed.positional.length > 0) unknownPositionals('update', parsed.positional)
  const output = createOutput(booleanFlag(parsed.flags, 'json'))
  const layout = layoutFromFlags(parsed.flags)
  if (isSystemPath(layout.prefix) && !isRoot()) {
    throw new CliError('Updating a system installation requires root.', 'Re-run with sudo.')
  }
  const systemctl = which('systemctl')
  if (!systemctl) throw new CliError('systemd is required to restart the service after an update.')
  const currentRelease = realpathOrNull(layout.currentLink)
  if (!currentRelease) {
    throw new CliError(`No installed release at ${layout.currentLink}.`, 'Install first with scripts/install.sh or "sudo rcm setup" from a release dir.')
  }
  const currentVersion = readPackageVersion(currentRelease) ?? 'unknown'
  const requested = stringFlag(parsed.flags, 'version')
  const targetVersion = requested ? normaliseVersion(requested) : normaliseVersion(await fetchLatestVersion())
  if (targetVersion === currentVersion) {
    if (output.json) output.jsonOut({ from: currentVersion, to: targetVersion, changed: false })
    else output.line(`Already at version ${currentVersion}; nothing to do.`)
    return 0
  }
  const releasesDirStat = statOrNull(layout.releasesDir)
  if (!releasesDirStat) throw new CliError(`Release directory ${layout.releasesDir} is missing.`)
  try {
    fs.accessSync(layout.releasesDir, fs.constants.W_OK)
  } catch {
    throw new CliError(`Cannot write to ${layout.releasesDir}.`, 'Re-run with sudo.')
  }
  const targetRelease = path.join(layout.releasesDir, targetVersion)
  let needsDownload = true
  if (statOrNull(targetRelease)) {
    if (readPackageVersion(targetRelease) === targetVersion && fs.existsSync(path.join(targetRelease, 'dist/src/index.js'))) {
      needsDownload = false
      output.note(`reusing the existing release directory ${targetRelease}`)
    } else {
      throw new CliError(
        `Release directory ${targetRelease} exists but is not a valid ${targetVersion} release.`,
        'Inspect or remove it manually before updating.',
      )
    }
  }
  const confirmed = await confirmAction(
    `Download and install remote-coding-mcp ${targetVersion} (current: ${currentVersion}) and restart the service?`,
    booleanFlag(parsed.flags, 'yes'),
  )
  if (!confirmed) {
    output.line('Aborted.')
    return 0
  }
  const env = loadServerEnv(layout)
  // The update replaces the release and symlink only; isolated.env (including an
  // opt-in full-access choice) is never rewritten, and the health check below
  // verifies that the running service kept the same execution mode.
  const fullAccessBefore = isFullAccess(env)
  const expectedExec = fullAccessBefore ? 'local' : 'sandbox'
  const tarBinary = which('tar')
  if (!tarBinary) throw new CliError('tar is required to install a release.')
  const artifact = archiveName(targetVersion)
  const base = releaseBaseUrl(targetVersion)
  const tempRoot = fs.mkdtempSync(path.join(layout.prefix, '.rcm-update-'))
  let previousTarget: string | null
  try {
    previousTarget = fs.readlinkSync(layout.currentLink)
  } catch (error) {
    fs.rmSync(tempRoot, { recursive: true, force: true })
    throw new CliError(`Cannot read the current release symlink: ${error instanceof Error ? error.message : String(error)}`)
  }
  let swapped = false
  try {
    fs.chmodSync(tempRoot, 0o700)
    if (needsDownload) {
      const tarPath = path.join(tempRoot, artifact)
      output.note(`downloading ${base}/${artifact}`)
      const download = await downloadFile(`${base}/${artifact}`, tarPath, { timeoutMs: 300_000, maxBytes: 512 * 1024 * 1024 })
      output.note(`downloaded ${formatBytes(download.bytes)}`)
      const sums = await httpRequest(`${base}/SHA256SUMS`, { timeoutMs: 60_000, maxBytes: 1024 * 1024 })
      if (sums.status !== 200) throw new CliError(`Could not download SHA256SUMS (HTTP ${sums.status}).`)
      const expected = expectedChecksum(sums.body, artifact)
      if (!expected) throw new CliError(`SHA256SUMS does not list ${artifact}; refusing to install an unverified archive.`)
      const actual = await sha256File(tarPath)
      if (actual !== expected) {
        throw new CliError(`SHA256 verification failed for ${artifact}: expected ${expected}, got ${actual}.`)
      }
      output.note('SHA256 checksum verified')
      await validateArchive(tarPath, tarBinary)
      const staging = path.join(tempRoot, 'extract')
      await extractArchive(tarPath, staging, tarBinary)
      const stagedVersion = readPackageVersion(staging)
      if (stagedVersion !== targetVersion) {
        throw new CliError(
          `the downloaded archive reports version ${stagedVersion ?? 'unknown'}, expected ${targetVersion}; refusing to install it`,
        )
      }
      await ensureNodeRuntime(staging, currentRelease, output)
      fs.chmodSync(staging, 0o755)
      if (statOrNull(targetRelease)) throw new CliError(`Release directory ${targetRelease} appeared during the update; aborting.`)
      fs.renameSync(staging, targetRelease)
    } else {
      await ensureNodeRuntime(targetRelease, currentRelease, output)
    }
    setCurrentLink(layout, path.join('releases', targetVersion))
    swapped = true
    const restart = await run(systemctl, ['restart', `${layout.unitName}.service`], { timeoutMs: 60_000 })
    if (restart.code !== 0) {
      throw new CliError(`systemctl restart failed: ${firstLine(restart.stderr) || `exit ${restart.code}`}`)
    }
    const health = await waitForHealth(env.port, { timeoutMs: 60_000, expectedVersion: targetVersion })
    if (!health.ok) {
      throw new CliError(`version ${targetVersion} did not become healthy: ${health.lastError ?? 'no health response'}`)
    }
    if (health.health?.execBackend !== expectedExec) {
      throw new CliError(
        `the updated service reports exec_backend=${health.health?.execBackend ?? 'unknown'} but the configured mode is ${expectedExec}`,
      )
    }
    await run(systemctl, ['enable', `${layout.unitName}.service`], { timeoutMs: 30_000 })

    let modelBrokerRestarted: boolean | null = null
    let modelBrokerError: string | null = null
    const [modelSvc, modelSock] = await Promise.all([
      inspectSystemdUnit(`${MODEL_BROKER_UNIT}.service`),
      inspectSystemdUnit(`${MODEL_BROKER_UNIT}.socket`),
    ])
    const modelBrokerActiveOrEnabled =
      (modelSvc.available && (modelSvc.activeState === 'active' || modelSvc.unitFileState === 'enabled')) ||
      (modelSock.available && (modelSock.activeState === 'active' || modelSock.unitFileState === 'enabled'))
    if (modelBrokerActiveOrEnabled) {
      const modelRestart = await run(systemctl, ['restart', `${MODEL_BROKER_UNIT}.service`], { timeoutMs: 30_000 })
      if (modelRestart.code === 0) {
        modelBrokerRestarted = true
      } else {
        modelBrokerRestarted = false
        modelBrokerError = firstLine(modelRestart.stderr) || `exit ${modelRestart.code}`
        output.warn(
          `failed to restart ${MODEL_BROKER_UNIT}.service (${modelBrokerError}); run "sudo systemctl restart ${MODEL_BROKER_UNIT}.service" and check "rcm model status"`,
        )
      }
    }

    if (output.json) {
      output.jsonOut({
        from: currentVersion,
        to: targetVersion,
        changed: true,
        release_dir: targetRelease,
        health: health.health,
        isolation: fullAccessBefore ? 'none (full access)' : 'bubblewrap sandbox',
        model_broker_restarted: modelBrokerRestarted,
        model_broker_error: modelBrokerError,
        rolled_back: false,
      })
    } else {
      output.line(`Updated remote-coding-mcp ${currentVersion} -> ${targetVersion}.`)
      output.line(`release: ${targetRelease}`)
      output.line(`health:  ok, version ${health.health?.version ?? 'unknown'} on ${env.host}:${env.port}`)
      output.line(`isolation: ${fullAccessBefore ? 'none (full access)' : 'bubblewrap sandbox'} (preserved from isolated.env)`)
      if (modelBrokerRestarted === true) {
        output.line(`model-broker: restarted ${MODEL_BROKER_UNIT}.service`)
      }
    }
    return 0
  } catch (error) {
    const reason = error instanceof CliError ? error.message : error instanceof Error ? error.message : String(error)
    output.error(`Update failed: ${reason}`)
    let rollbackOk = false
    if (!swapped) {
      output.warn('the current release link was not changed; nothing to roll back')
      if (output.json) {
        output.jsonOut({ from: currentVersion, to: targetVersion, changed: false, release_dir: targetRelease, rolled_back: false, error: reason })
      }
      return 1
    }
    try {
      setCurrentLink(layout, previousTarget)
      const restart = await run(systemctl, ['restart', `${layout.unitName}.service`], { timeoutMs: 60_000 })
      if (restart.code === 0) {
        const health = await waitForHealth(env.port, { timeoutMs: 60_000 })
        rollbackOk = health.ok
      }
      output.warn(rollbackOk ? `rolled back to ${previousTarget ?? 'no release'}` : 'rollback restart did not become healthy')
    } catch (rollbackError) {
      output.error(`Rollback failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`)
    }
    if (statOrNull(targetRelease) && needsDownload) {
      output.warn(`kept ${targetRelease} for inspection; remove it before retrying the same version`)
    }
    if (output.json) {
      output.jsonOut({
        from: currentVersion,
        to: targetVersion,
        changed: false,
        release_dir: targetRelease,
        rolled_back: rollbackOk,
        error: reason,
      })
    } else {
      output.line(rollbackOk ? `Service restored to ${previousTarget ?? 'the previous release'}.` : 'Service may be down; check "rcm status" and "rcm logs".')
    }
    return 1
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true })
  }
}
