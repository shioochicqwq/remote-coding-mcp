import fs from 'node:fs'
import path from 'node:path'
import { booleanFlag, parseFlags, unknownPositionals } from './args.js'
import { LAYOUT_FLAGS, layoutFromFlags } from './flags.js'
import { type Layout } from './layout.js'
import {
  CliError,
  confirmAction,
  createOutput,
  currentGid,
  currentUid,
  firstLine,
  formatBytes,
  isRoot,
  readJsonOrNull,
  realpathOrNull,
  run,
  statOrNull,
  writeManagedFile,
} from './util.js'
import { loadServerEnv } from './serverenv.js'
import { lookupUser } from './probe.js'
import { CLIENT_ID } from '../auth/client-registry.js'
import { setWorkspaceGrant, WORKSPACE_ID } from '../workspace/grants.js'
import { StateStore } from '../workspace/store.js'

interface WorkspaceRecord {
  id?: unknown
  repository?: unknown
  branch?: unknown
  task?: unknown
  group?: unknown
  archivedAt?: unknown
  runtimeProvider?: unknown
  checkoutDir?: unknown
  updatedAt?: unknown
}

export interface SanitizedWorkspaceSummary {
  id: string
  repo: string
  branch: string
  runtime: string
  status: 'running' | 'idle' | 'unknown'
  task?: string
  group?: string
  archivedAt?: string
  updatedAt?: string
}

export interface WorkspaceSummary {
  id: string
  repository: string
  branch: string
  task: string
  checkout_dir: string
  updated_at: number | null
  exists: boolean
}

export function workspaceHelp(): string {
  return [
    'Usage:',
    '  rcm workspace list [--json]',
    '  rcm workspace clean [--yes] [--all] [--force] [--json]',
    '  rcm workspace share <workspace-id> <oauth-client-id> [--yes] [--json]',
    '  rcm workspace unshare <workspace-id> <oauth-client-id> [--yes] [--json]',
    '',
    'WORKSPACE_SHARING=all (default) shares every workspace with every registered client;',
    'WORKSPACE_SHARING=explicit requires share/unshare per workspace. Ownership stays unchanged.',
    'Sharing grants checkout access, not access to another client’s job logs or stdin.',
    'list  reads the control-plane state (DATA_DIR/state/workspaces.json).',
    'clean previews deletion first. Workspaces outside WORKSPACE_DIR are always refused,',
    'and workspaces with uncommitted git changes are refused unless --force is given.',
    '--all also prunes records whose checkout directory is already gone.',
  ].join('\n')
}

function stateFileFor(layout: Layout): { file: string; workspaceRoot: string; dataDir: string } {
  const env = loadServerEnv(layout)
  return {
    file: path.join(env.dataDir, 'state', 'workspaces.json'),
    workspaceRoot: env.workspaceDir,
    dataDir: env.dataDir,
  }
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function normalise(record: WorkspaceRecord): WorkspaceSummary {
  const checkoutDir = asString(record.checkoutDir)
  return {
    id: asString(record.id),
    repository: asString(record.repository),
    branch: asString(record.branch),
    task: asString(record.task),
    checkout_dir: checkoutDir,
    updated_at: typeof record.updatedAt === 'number' ? record.updatedAt : null,
    exists: checkoutDir !== '' && statOrNull(checkoutDir) !== null,
  }
}

async function readWorkspaces(file: string): Promise<{ records: WorkspaceRecord[]; raw: Record<string, WorkspaceRecord> }> {
  const parsed = await readJsonOrNull<Record<string, WorkspaceRecord>>(file)
  if (parsed === null) {
    if (statOrNull(file)) throw new CliError(`Control-plane state ${file} is not valid JSON.`, 'Inspect the file; do not delete it blindly.')
    return { records: [], raw: {} }
  }
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CliError(`Control-plane state ${file} has an unexpected shape.`)
  }
  const records = Object.values(parsed).filter((value): value is WorkspaceRecord => typeof value === 'object' && value !== null)
  return { records, raw: parsed }
}

/**
 * Read-only sanitized workspace summary list for management UI and programmatic consumers.
 * Reuses workspace and job state parsing without exposing local checkout paths or principals.
 */
export async function listWorkspaceSummaries(layout: Layout, explicitDataDir?: string): Promise<SanitizedWorkspaceSummary[]> {
  const { file, dataDir } = explicitDataDir ? { file: path.join(explicitDataDir, 'state', 'workspaces.json'), dataDir: explicitDataDir } : stateFileFor(layout)
  let records: WorkspaceRecord[] = []
  try {
    const loaded = await readWorkspaces(file)
    records = loaded.records
  } catch {
    return []
  }
  const jobsFile = path.join(dataDir, 'state', 'jobs.json')
  const runningJobs = await readRunningJobs(jobsFile)

  return records
    .map((record): { item: SanitizedWorkspaceSummary; sortKey: number } => {
      const id = asString(record.id)
      const repo = asString(record.repository)
      const branch = asString(record.branch)
      const runtime = typeof record.runtimeProvider === 'string' && record.runtimeProvider.trim()
        ? record.runtimeProvider.trim()
        : 'native'
      const checkoutDir = asString(record.checkoutDir)
      const exists = checkoutDir !== '' && statOrNull(checkoutDir) !== null
      let status: 'running' | 'idle' | 'unknown' = 'unknown'
      if (runningJobs.error === null) {
        if (id && (runningJobs.byWorkspace.get(id) ?? 0) > 0) {
          status = 'running'
        } else if (exists) {
          status = 'idle'
        }
      }
      const updatedMs = typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt)
        ? record.updatedAt
        : null
      const item: SanitizedWorkspaceSummary = {
        id,
        repo,
        branch,
        runtime,
        status,
        ...(typeof record.task === 'string' && record.task ? { task: record.task } : {}),
        ...(typeof record.group === 'string' && record.group ? { group: record.group } : {}),
        ...(typeof record.archivedAt === 'number' && Number.isFinite(record.archivedAt) ? { archivedAt: new Date(record.archivedAt).toISOString() } : {}),
        ...(updatedMs !== null ? { updatedAt: new Date(updatedMs).toISOString() } : {}),
      }
      return { item, sortKey: updatedMs ?? 0 }
    })
    .filter(({ item }) => item.id !== '')
    .sort((left, right) => right.sortKey - left.sortKey)
    .map(({ item }) => item)
}

export async function runWorkspace(argv: readonly string[]): Promise<number> {
  const [subcommand, ...rest] = argv
  if (!subcommand || subcommand === '--help' || subcommand === 'help') {
    console.log(workspaceHelp())
    return subcommand ? 0 : 1
  }
  if (subcommand === 'list') return runWorkspaceList(rest)
  if (subcommand === 'clean') return runWorkspaceClean(rest)
  if (subcommand === 'share' || subcommand === 'unshare') return runWorkspaceGrant(subcommand, rest)
  throw new CliError(`Unknown workspace subcommand "${subcommand}".`, 'Use: rcm workspace list|clean|share|unshare')
}

async function runWorkspaceGrant(action: 'share' | 'unshare', argv: readonly string[]): Promise<number> {
  const parsed = parseFlags(argv, { ...LAYOUT_FLAGS, yes: 'boolean', json: 'boolean', help: 'boolean' })
  if (booleanFlag(parsed.flags, 'help')) {
    console.log(workspaceHelp())
    return 0
  }
  const [workspaceId, clientId] = parsed.positional
  if (!workspaceId || !clientId || parsed.positional.length !== 2 || !WORKSPACE_ID.test(workspaceId) || !CLIENT_ID.test(clientId)) {
    throw new CliError(`Usage: rcm workspace ${action} <workspace-id> <oauth-client-id> [--yes]`)
  }
  const layout = layoutFromFlags(parsed.flags)
  const env = loadServerEnv(layout)
  if (!env.envFileReadable || env.profile !== 'isolated' || env.authMode !== 'oauth21' || !env.values.OAUTH_CLIENT_REGISTRY) {
    throw new CliError('Workspace sharing requires the isolated profile and its manual OAuth registry.')
  }
  const sharingMode = (env.values.WORKSPACE_SHARING ?? '').trim().toLowerCase() === 'explicit' ? 'explicit' : 'all'
  if (sharingMode === 'all' && action === 'share') {
    throw new CliError(
      'Every registered client can already use every workspace (WORKSPACE_SHARING=all).',
      'Set WORKSPACE_SHARING=explicit in isolated.env to manage per-workspace grants.',
    )
  }
  const ws = await new StateStore(env.dataDir).getWorkspace(workspaceId)
  if (!ws || ws.id !== workspaceId || ws.checkoutDir !== path.join(env.workspaceDir, workspaceId, 'checkout')) {
    throw new CliError('Workspace not found or its checkout is not in the configured workspace directory.')
  }
  const grant = action === 'share'
  const confirmed = await confirmAction(
    `${grant ? 'Grant checkout access to' : 'Revoke checkout access from'} client ${clientId} for ${workspaceId}?`,
    booleanFlag(parsed.flags, 'yes'),
  )
  if (!confirmed) return 1
  const changed = await setWorkspaceGrant(env.clientsDir, ws, clientId, grant)
  const output = createOutput(booleanFlag(parsed.flags, 'json'))
  if (output.json) output.jsonOut({ ok: true, changed, workspace_id: workspaceId, client_id: clientId, shared: grant })
  else output.line(`${workspaceId}: ${clientId} ${grant ? 'has shared access' : 'no longer has shared access'}${changed ? '' : ' (unchanged)'}.`)
  return 0
}

async function runWorkspaceList(argv: readonly string[]): Promise<number> {
  const parsed = parseFlags(argv, { ...LAYOUT_FLAGS, json: 'boolean', help: 'boolean' })
  if (booleanFlag(parsed.flags, 'help')) {
    console.log(workspaceHelp())
    return 0
  }
  if (parsed.positional.length > 0) unknownPositionals('workspace list', parsed.positional)
  const output = createOutput(booleanFlag(parsed.flags, 'json'))
  const layout = layoutFromFlags(parsed.flags)
  const { file } = stateFileFor(layout)
  const { records } = await readWorkspaces(file)
  const rows = records.map(normalise).sort((left, right) => (right.updated_at ?? 0) - (left.updated_at ?? 0))
  if (parsed.flags.json) {
    output.jsonOut({ state_file: file, workspaces: rows })
    return 0
  }
  if (rows.length === 0) {
    output.line(`No workspaces recorded in ${file}.`)
    return 0
  }
  const idWidth = Math.max(2, ...rows.map((row) => row.id.length))
  const repoWidth = Math.max(10, ...rows.map((row) => row.repository.length))
  output.line(`Workspaces (from ${file}):`)
  output.line(`${'ID'.padEnd(idWidth)}  ${'REPOSITORY'.padEnd(repoWidth)}  BRANCH  UPDATED  CHECKOUT`)
  for (const row of rows) {
    const updated =
      row.updated_at === null || !Number.isFinite(row.updated_at) ? '-' : new Date(row.updated_at).toISOString()
    const missing = row.exists ? '' : '  [missing checkout]'
    output.line(
      `${row.id.padEnd(idWidth)}  ${row.repository.padEnd(repoWidth)}  ${row.branch || '-'}  ${updated}  ${row.checkout_dir}${missing}`,
    )
  }
  return 0
}

type Inspection = 'clean' | 'dirty' | 'missing' | 'not-a-repo'

interface Candidate {
  id: string
  repository: string
  branch: string
  checkoutDir: string
  inspection: Inspection
  sizeBytes: number | null
  reason: string
}

interface RunningJobs {
  /** Number of jobs still marked running, keyed by workspace id. */
  byWorkspace: Map<string, number>
  error: string | null
}

/**
 * Deletion must never race a live job. jobs.json is read-only here; a malformed
 * file is fatal rather than assumed empty.
 */
async function readRunningJobs(file: string): Promise<RunningJobs> {
  const stat = statOrNull(file)
  if (!stat) return { byWorkspace: new Map(), error: null }
  const parsed = await readJsonOrNull<Record<string, { workspaceId?: unknown; status?: unknown }>>(file)
  if (parsed === null) return { byWorkspace: new Map(), error: `${file} is not valid JSON` }
  const byWorkspace = new Map<string, number>()
  for (const record of Object.values(parsed)) {
    if (!record || typeof record !== 'object') continue
    if (record.status !== 'running') continue
    if (typeof record.workspaceId !== 'string' || !record.workspaceId) continue
    byWorkspace.set(record.workspaceId, (byWorkspace.get(record.workspaceId) ?? 0) + 1)
  }
  return { byWorkspace, error: null }
}

function assertInsideWorkspaceRoot(checkoutDir: string, workspaceRoot: string): void {
  const resolvedRoot = realpathOrNull(workspaceRoot)
  if (!resolvedRoot) throw new CliError(`Workspace root ${workspaceRoot} does not exist.`, 'Run "sudo rcm setup" or mount the workspace volume.')
  const lexical = path.resolve(checkoutDir)
  const resolvedCheckout = realpathOrNull(lexical)
  const candidate = resolvedCheckout ?? lexical
  const inside = candidate === resolvedRoot || candidate.startsWith(`${resolvedRoot}${path.sep}`)
  if (!inside) {
    throw new CliError(
      `Refusing to touch workspace ${checkoutDir}: it resolves to ${candidate}, outside the configured workspace directory ${resolvedRoot}.`,
      'Fix DATA_DIR/WORKSPACE_DIR or the state file; rcm never deletes outside the workspace root.',
    )
  }
  if (candidate === resolvedRoot) {
    throw new CliError(`Refusing to treat the workspace root ${resolvedRoot} as a workspace checkout.`)
  }
  const linkStat = statOrNull(lexical)
  if (!linkStat) return
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(lexical)
  } catch {
    return
  }
  if (stat.isSymbolicLink()) {
    throw new CliError(`Refusing to clean ${checkoutDir}: it is a symbolic link.`)
  }
}

async function inspectCandidate(record: WorkspaceRecord): Promise<{ id: string; repository: string; branch: string; checkoutDir: string; inspection: Inspection }> {
  const summary = normalise(record)
  if (!summary.id) throw new CliError('The workspace state contains a record without an id.')
  if (!summary.checkout_dir) {
    throw new CliError(`Workspace ${summary.id} has no checkoutDir in the control-plane state.`)
  }
  const stat = statOrNull(summary.checkout_dir)
  if (!stat) {
    return { id: summary.id, repository: summary.repository, branch: summary.branch, checkoutDir: summary.checkout_dir, inspection: 'missing' }
  }
  if (!stat.isDirectory()) {
    throw new CliError(`Workspace ${summary.id} checkout ${summary.checkout_dir} is not a directory.`)
  }
  const gitStatus = await run(
    'git',
    ['-C', summary.checkout_dir, '-c', `safe.directory=${summary.checkout_dir}`, '-c', 'core.hooksPath=/dev/null', 'status', '--porcelain', '--untracked-files=normal'],
    { timeoutMs: 20_000, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' } },
  )
  if (gitStatus.code !== 0) {
    const message = firstLine(gitStatus.stderr)
    if (/not a git repository/i.test(message)) {
      return { id: summary.id, repository: summary.repository, branch: summary.branch, checkoutDir: summary.checkout_dir, inspection: 'not-a-repo' }
    }
    throw new CliError(`Cannot inspect git status for ${summary.checkout_dir}: ${message || `git exited ${gitStatus.code}`}`)
  }
  return {
    id: summary.id,
    repository: summary.repository,
    branch: summary.branch,
    checkoutDir: summary.checkout_dir,
    inspection: gitStatus.stdout.trim() === '' ? 'clean' : 'dirty',
  }
}

async function directorySize(target: string): Promise<number | null> {
  const du = fs.existsSync('/usr/bin/du') ? '/usr/bin/du' : null
  if (!du) return null
  const result = await run(du, ['-sb', '--', target], { timeoutMs: 20_000 })
  if (result.code !== 0) return null
  const match = /^(\d+)/.exec(result.stdout.trim())
  return match ? Number(match[1]) : null
}

async function writeWorkspaceState(file: string, records: Record<string, WorkspaceRecord>): Promise<void> {
  const existing = statOrNull(file)
  let ownerUid = currentUid()
  let ownerGid = currentGid()
  if (existing) {
    ownerUid = existing.uid
    ownerGid = existing.gid
  } else if (isRoot()) {
    const service = lookupUser('remote-coding-mcp')
    if (service) {
      ownerUid = service.uid
      ownerGid = service.gid
    }
  }
  if (!isRoot() && ownerUid !== currentUid()) {
    throw new CliError(`Refusing to rewrite ${file} because it is owned by uid ${ownerUid}.`, 'Re-run with sudo so the control-plane state keeps its owner.')
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  await writeManagedFile(file, `${JSON.stringify(records, null, 2)}\n`, {
    mode: 0o600,
    ...(isRoot() ? { uid: ownerUid, gid: ownerGid } : {}),
  })
}

async function runWorkspaceClean(argv: readonly string[]): Promise<number> {
  const parsed = parseFlags(argv, {
    ...LAYOUT_FLAGS,
    json: 'boolean',
    yes: 'boolean',
    all: 'boolean',
    force: 'boolean',
    help: 'boolean',
  })
  if (booleanFlag(parsed.flags, 'help')) {
    console.log(workspaceHelp())
    return 0
  }
  if (parsed.positional.length > 0) unknownPositionals('workspace clean', parsed.positional)
  const json = booleanFlag(parsed.flags, 'json')
  const assumeYes = booleanFlag(parsed.flags, 'yes')
  const includeAll = booleanFlag(parsed.flags, 'all')
  const force = booleanFlag(parsed.flags, 'force')
  const output = createOutput(json)
  if (json && !assumeYes) throw new CliError('--json requires --yes for clean, because deletion is destructive.')
  const layout = layoutFromFlags(parsed.flags)
  const { file, workspaceRoot, dataDir } = stateFileFor(layout)
  const stateStat = statOrNull(file)
  if (!stateStat) {
    if (json) output.jsonOut({ state_file: file, preview: [], deleted: [], refused: [], skipped: [] })
    else output.line(`No workspaces recorded in ${file}; nothing to clean.`)
    return 0
  }
  const directory = path.dirname(file)
  try {
    fs.accessSync(directory, fs.constants.W_OK)
  } catch {
    throw new CliError(`Cannot update ${file}: ${directory} is not writable.`, 'Re-run with sudo so the control-plane state and the service stay consistent.')
  }
  const { records, raw } = await readWorkspaces(file)
  if (records.length === 0) {
    output.line('No workspaces to clean.')
    return 0
  }
  for (const record of records) {
    const checkout = asString(record.checkoutDir)
    if (checkout) assertInsideWorkspaceRoot(checkout, workspaceRoot)
  }
  const running = await readRunningJobs(path.join(dataDir, 'state', 'jobs.json'))
  if (running.error) {
    throw new CliError(`Cannot read job state: ${running.error}`, 'Refusing to delete workspaces that might have running jobs; inspect the file and retry.')
  }
  const inspected: Candidate[] = []
  for (const record of records) {
    const info = await inspectCandidate(record)
    inspected.push({ ...info, sizeBytes: null, reason: '' })
  }
  const refused: Candidate[] = []
  const skipped: Candidate[] = []
  const selected: Candidate[] = []
  for (const candidate of inspected) {
    const runningCount = running.byWorkspace.get(candidate.id) ?? 0
    if (runningCount > 0) {
      refused.push({ ...candidate, reason: `${runningCount} job(s) still running; wait or cancel them first` })
      continue
    }
    const dirty = candidate.inspection === 'dirty' || candidate.inspection === 'not-a-repo'
    if (dirty && !force) {
      refused.push({
        ...candidate,
        reason: candidate.inspection === 'dirty' ? 'uncommitted git changes (use --force to discard)' : 'not a git checkout (use --force)',
      })
      continue
    }
    if (candidate.inspection === 'missing' && !includeAll) {
      skipped.push({ ...candidate, reason: 'checkout already missing (use --all to prune the record)' })
      continue
    }
    selected.push({ ...candidate, reason: '' })
  }
  for (const candidate of selected) {
    candidate.sizeBytes = await directorySize(candidate.checkoutDir)
  }
  if (!json) {
    output.line(`Clean preview for ${file}:`)
    output.line('')
    for (const candidate of inspected) {
      const size = candidate.sizeBytes === null ? 'unknown size' : formatBytes(candidate.sizeBytes)
      output.line(`  ${candidate.id}  ${candidate.repository || '-'}  ${candidate.branch || '-'}`)
      output.line(`    checkout: ${candidate.checkoutDir}`)
      output.line(`    state:    ${candidate.inspection} (${size})`)
    }
    output.line('')
    if (refused.length > 0) {
      output.line(`Refused ${refused.length} workspace${refused.length === 1 ? '' : 's'}:`)
      for (const candidate of refused) output.line(`  ${candidate.id}: ${candidate.reason}`)
    }
    if (skipped.length > 0) {
      output.line(`Skipped ${skipped.length}:`)
      for (const candidate of skipped) output.line(`  ${candidate.id}: ${candidate.reason}`)
    }
  }
  if (selected.length === 0) {
    if (json) {
      output.jsonOut({
        state_file: file,
        preview: inspected,
        deleted: [],
        refused: refused.map(({ id, reason, checkoutDir }) => ({ id, reason, checkout_dir: checkoutDir })),
        skipped: skipped.map(({ id, reason, checkoutDir }) => ({ id, reason, checkout_dir: checkoutDir })),
      })
    } else {
      output.line('Nothing to delete.')
    }
    return refused.length > 0 ? 1 : 0
  }
  if (!json) {
    output.line(`This deletes ${selected.length} workspace checkout${selected.length === 1 ? '' : 's'}. Data cannot be recovered.`)
  }
  const confirmed = await confirmAction(`Delete ${selected.length} workspace${selected.length === 1 ? '' : 's'}?`, assumeYes)
  if (!confirmed) {
    output.line('Aborted.')
    if (json) output.jsonOut({ state_file: file, preview: inspected, deleted: [], refused: [], skipped: [], aborted: true })
    return 0
  }
  const deleted: Candidate[] = []
  const failures: { id: string; error: string }[] = []
  for (const candidate of selected) {
    try {
      assertInsideWorkspaceRoot(candidate.checkoutDir, workspaceRoot)
      fs.rmSync(candidate.checkoutDir, { recursive: true, force: true })
      deleted.push(candidate)
    } catch (error) {
      failures.push({ id: candidate.id, error: error instanceof Error ? error.message : String(error) })
    }
  }
  if (deleted.length > 0) {
    const removedIds = new Set(deleted.map((candidate) => candidate.id))
    const removedPaths = new Set(deleted.map((candidate) => path.resolve(candidate.checkoutDir)))
    const fresh = (await readJsonOrNull<Record<string, WorkspaceRecord>>(file)) ?? raw
    for (const [key, record] of Object.entries(fresh)) {
      const recordId = asString(record.id)
      const recordPath = asString(record.checkoutDir)
      if (removedIds.has(key) || removedIds.has(recordId) || (recordPath && removedPaths.has(path.resolve(recordPath)))) {
        delete fresh[key]
      }
    }
    await writeWorkspaceState(file, fresh)
  }
  if (json) {
    output.jsonOut({
      state_file: file,
      preview: inspected,
      deleted: deleted.map(({ id, checkoutDir }) => ({ id, checkout_dir: checkoutDir })),
      refused: refused.map(({ id, reason, checkoutDir }) => ({ id, reason, checkout_dir: checkoutDir })),
      skipped: skipped.map(({ id, reason, checkoutDir }) => ({ id, reason, checkout_dir: checkoutDir })),
      failures,
    })
  } else {
    output.line(`Deleted ${deleted.length} workspace${deleted.length === 1 ? '' : 's'}${refused.length > 0 ? `, refused ${refused.length}` : ''}${skipped.length > 0 ? `, skipped ${skipped.length}` : ''}.`)
    for (const failure of failures) output.error(`Could not delete ${failure.id}: ${failure.error}`)
    if (deleted.length > 0) output.line('The service reads the updated state on its next call; no restart is required.')
  }
  if (failures.length > 0) return 1
  if (refused.length > 0 && deleted.length === 0) return 1
  return 0
}
