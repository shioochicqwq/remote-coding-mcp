import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const cliPath = path.join(repoRoot, 'bin', 'rcm.mjs')
const PORT = 39271
const PUBLIC_URL = `http://127.0.0.1:${PORT}`
const UNIT_NAME = 'rcm-cli-test-unit'

interface CliResult {
  status: number | null
  stdout: string
  stderr: string
  error?: Error
}

let root = ''
let env: NodeJS.ProcessEnv = {}
let firstSetup: CliResult
let snapshot: { envFile: string; password: string; envMode: number; passwordMode: number }

function hasCommand(command: string, args: string[] = ['--version']): boolean {
  const result = spawnSync(command, args, { encoding: 'utf8' })
  return result.status === 0
}

const gitAvailable = hasCommand('git')

function baseEnv(base: string): NodeJS.ProcessEnv {
  const home = path.join(base, 'home')
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  const resolved: NodeJS.ProcessEnv = {
    ...process.env,
    RCM_PREFIX: path.join(base, 'opt'),
    RCM_ETC: path.join(base, 'etc'),
    RCM_VAR: path.join(base, 'var'),
    RCM_UNIT_DIR: path.join(base, 'units'),
    RCM_UNIT: UNIT_NAME,
    RCM_CLI_ROOT: repoRoot,
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    GH_CONFIG_DIR: path.join(home, '.config', 'gh'),
    NO_COLOR: '1',
  }
  for (const key of [
    'GITHUB_TOKEN',
    'GH_TOKEN',
    'CREDENTIALS_DIRECTORY',
    'OAUTH_ADMIN_PASSWORD',
    'MCP_BEARER_TOKEN',
    'PUBLIC_BASE_URL',
    'PORT',
    'HOST',
    'DATA_DIR',
    'WORKSPACE_DIR',
    'DEPLOYMENT_PROFILE',
    'EXEC_BACKEND',
    'AUTH_MODE',
    'ALLOWED_REPOS',
    'OAUTH_CLIENT_REGISTRY',
    'RCM_DATA',
    'RCM_WORKSPACE_DIR',
  ]) {
    delete resolved[key]
  }
  return resolved
}

function rcm(args: string[], extraEnv: NodeJS.ProcessEnv = {}, cwd = repoRoot): CliResult {
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    env: { ...env, ...extraEnv },
    encoding: 'utf8',
    timeout: 180_000,
  })
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    ...(result.error ? { error: result.error } : {}),
  }
}

function setupArgs(extra: string[] = []): string[] {
  return [
    'setup',
    '--non-interactive',
    '--no-service',
    '--port',
    String(PORT),
    '--public-url',
    PUBLIC_URL,
    '--repos',
    '*',
    '--json',
    ...extra,
  ]
}

function pathFor(...parts: string[]): string {
  return path.join(root, ...parts)
}

function modeOf(target: string): number {
  return fs.statSync(target).mode & 0o7777
}

function git(args: string[], cwd: string): void {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'rcm test',
      GIT_AUTHOR_EMAIL: 'rcm-test@example.invalid',
      GIT_COMMITTER_NAME: 'rcm test',
      GIT_COMMITTER_EMAIL: 'rcm-test@example.invalid',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  })
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`)
}

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rcm-cli-test-'))
  env = baseEnv(root)
  firstSetup = rcm(setupArgs())
  assert.equal(firstSetup.status, 0, `setup failed: ${firstSetup.stderr}`)
  snapshot = {
    envFile: fs.readFileSync(pathFor('etc', 'isolated.env'), 'utf8'),
    password: fs.readFileSync(pathFor('etc', 'isolated-owner-password'), 'utf8'),
    envMode: modeOf(pathFor('etc', 'isolated.env')),
    passwordMode: modeOf(pathFor('etc', 'isolated-owner-password')),
  }
})

after(() => {
  if (process.env.RCM_KEEP_TEST_DIRS === '1') return
  if (root) fs.rmSync(root, { recursive: true, force: true })
})

test('version prints the CLI version and Node runtime', () => {
  const result = rcm(['version', '--json'])
  assert.equal(result.status, 0, result.stderr)
  const parsed = JSON.parse(result.stdout) as { version: string; node: string; platform: string; arch: string }
  assert.match(parsed.version, /^\d+\.\d+\.\d+/)
  assert.match(parsed.node, /^v\d+\./)
  assert.equal(parsed.platform, process.platform)
  assert.equal(parsed.arch, process.arch)
})

test('setup --non-interactive refuses to guess missing values', () => {
  const result = rcm(['setup', '--non-interactive', '--no-service'])
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /--non-interactive requires/)
  assert.equal(fs.existsSync(pathFor('units')), false)
})

test('setup creates a root-owned layout, secure files and is idempotent', () => {
  const parsed = JSON.parse(firstSetup.stdout) as { ok: boolean; checks: unknown[]; paths: { prefix: string; env_file: string } }
  assert.equal(typeof parsed.ok, 'boolean')
  assert.ok(Array.isArray(parsed.checks))
  assert.equal(parsed.paths.prefix, pathFor('opt'))
  assert.equal(parsed.paths.env_file, pathFor('etc', 'isolated.env'))

  assert.equal(modeOf(pathFor('etc')), 0o700)
  assert.equal(modeOf(pathFor('etc', 'clients')), 0o2750)
  assert.equal(modeOf(pathFor('etc', 'isolated.env')), 0o600)
  assert.equal(modeOf(pathFor('etc', 'isolated-owner-password')), 0o600)
  assert.equal(modeOf(pathFor('var', 'control')), 0o700)
  assert.equal(modeOf(pathFor('var', 'workspaces')), 0o700)
  assert.equal(fs.existsSync(pathFor('etc', 'github-token')), false, 'no GitHub token should be invented')
  assert.equal(fs.existsSync(pathFor('units')), false, '--no-service must not install a unit')

  assert.match(snapshot.envFile, /^DEPLOYMENT_PROFILE=isolated$/m)
  assert.match(snapshot.envFile, /^EXEC_BACKEND=sandbox$/m)
  assert.match(snapshot.envFile, /^AUTH_MODE=oauth21$/m)
  assert.match(snapshot.envFile, new RegExp(`^PORT=${PORT}$`, 'm'))
  assert.match(snapshot.envFile, new RegExp(`^PUBLIC_BASE_URL=${PUBLIC_URL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'))
  assert.match(snapshot.envFile, new RegExp(`^OAUTH_CLIENT_REGISTRY=${pathFor('etc', 'clients')}$`, 'm'))
  assert.match(snapshot.envFile, /^ALLOWED_REPOS=\*$/m)
  assert.equal(snapshot.envMode, 0o600)
  assert.equal(snapshot.passwordMode, 0o600)
  assert.match(snapshot.password, /^[a-f0-9]{64}\n$/)

  const second = rcm(setupArgs())
  assert.equal(second.status, 0, second.stderr)
  assert.equal(fs.readFileSync(pathFor('etc', 'isolated.env'), 'utf8'), snapshot.envFile)
  assert.equal(fs.readFileSync(pathFor('etc', 'isolated-owner-password'), 'utf8'), snapshot.password)
  assert.equal(modeOf(pathFor('etc')), 0o700)
  assert.equal(modeOf(pathFor('etc', 'clients')), 0o2750)
})

test('doctor --json emits the documented check shape without modifying the system', () => {
  const doctorEnvFile = fs.readFileSync(pathFor('etc', 'isolated.env'), 'utf8')
  const result = rcm(['doctor', '--json'])
  const parsed = JSON.parse(result.stdout) as {
    ok: boolean
    version: string
    checks: { id: string; title: string; status: string; detail: string; hint?: string }[]
  }
  assert.equal(typeof parsed.ok, 'boolean')
  assert.equal(typeof parsed.version, 'string')
  assert.equal(result.status, parsed.ok ? 0 : 1)
  assert.ok(Array.isArray(parsed.checks))
  const ids = new Set(parsed.checks.map((check) => check.id))
  for (const required of [
    'runtime',
    'sandbox',
    'configuration',
    'permissions',
    'systemd',
    'port',
    'storage',
    'github',
    'oauth-registry',
    'oauth-endpoints',
    'public-url',
  ]) {
    assert.ok(ids.has(required), `doctor is missing the ${required} check`)
  }
  for (const check of parsed.checks) {
    assert.equal(typeof check.id, 'string')
    assert.equal(typeof check.title, 'string')
    assert.ok(['PASS', 'WARN', 'FAIL'].includes(check.status), `unexpected status ${check.status}`)
    assert.equal(typeof check.detail, 'string')
    if (check.hint !== undefined) assert.equal(typeof check.hint, 'string')
  }
  assert.equal(fs.readFileSync(pathFor('etc', 'isolated.env'), 'utf8'), doctorEnvFile, 'doctor must be read-only')
})

test('client create/list/revoke keeps the secret out of list', () => {
  const secretDir = pathFor('client-secrets-out')
  const secretFile = path.join(secretDir, 'gemini.json')
  const created = rcm(['client', 'create', 'Gemini Test', 'https://client.example.com/callback', '--out', secretFile])
  assert.equal(created.status, 0, created.stderr)
  assert.match(created.stdout, /client_secret:/)
  const record = JSON.parse(fs.readFileSync(secretFile, 'utf8')) as { client_id: string; client_secret: string }
  assert.match(record.client_id, /^rcm_[a-f0-9]{24}$/)
  assert.ok(record.client_secret.length >= 32)
  assert.ok(created.stdout.includes(record.client_secret), 'create must show the secret once')
  assert.equal(modeOf(secretFile), 0o600)
  assert.equal(modeOf(secretDir), 0o700)

  const listed = rcm(['client', 'list', '--json'])
  assert.equal(listed.status, 0, listed.stderr)
  const clients = JSON.parse(listed.stdout) as { client_id: string; name: string; redirect_uri: string }[]
  assert.equal(clients.length, 1)
  assert.equal(clients[0].client_id, record.client_id)
  assert.equal(clients[0].name, 'Gemini Test')
  assert.ok(!listed.stdout.includes(record.client_secret), 'list must never print secrets')

  const human = rcm(['client', 'list'])
  assert.equal(human.status, 0, human.stderr)
  assert.ok(human.stdout.includes(record.client_id))
  assert.ok(!human.stdout.includes(record.client_secret))

  const revoked = rcm(['client', 'revoke', record.client_id, '--yes', '--json'])
  assert.equal(revoked.status, 0, revoked.stderr)
  const empty = rcm(['client', 'list', '--json'])
  assert.equal(empty.status, 0, empty.stderr)
  assert.deepEqual(JSON.parse(empty.stdout), [])
})

test('workspace clean previews and refuses a dirty checkout unless forced', { skip: !gitAvailable ? 'git is not installed' : false }, () => {
  const workspaceDir = pathFor('var', 'workspaces', 'ws-dirty')
  fs.mkdirSync(workspaceDir, { recursive: true, mode: 0o700 })
  git(['init', '-q'], workspaceDir)
  fs.writeFileSync(path.join(workspaceDir, 'README.md'), 'base\n')
  git(['add', 'README.md'], workspaceDir)
  git(['commit', '-q', '-m', 'base'], workspaceDir)
  fs.writeFileSync(path.join(workspaceDir, 'README.md'), 'uncommitted change\n')
  const stateFile = pathFor('var', 'control', 'state', 'workspaces.json')
  fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 })
  const now = Date.now()
  fs.writeFileSync(
    stateFile,
    JSON.stringify({
      'ws-dirty': {
        id: 'ws-dirty',
        repository: 'owner/repo',
        branch: 'task/ws-dirty',
        task: 'test',
        baseCommit: '0'.repeat(40),
        baseRef: 'main',
        checkoutDir: workspaceDir,
        createdAt: now,
        updatedAt: now,
      },
    }),
  )

  const refused = rcm(['workspace', 'clean', '--yes', '--json'])
  assert.equal(refused.status, 1, refused.stderr)
  const refusedReport = JSON.parse(refused.stdout) as {
    refused: { id: string; reason: string }[]
    deleted: unknown[]
  }
  assert.equal(refusedReport.deleted.length, 0)
  assert.equal(refusedReport.refused.length, 1)
  assert.match(refusedReport.refused[0].reason, /uncommitted|git/i)
  assert.ok(fs.existsSync(workspaceDir), 'a dirty workspace must not be deleted')

  const preview = rcm(['workspace', 'clean', '--yes'])
  assert.equal(preview.status, 1, preview.stderr)
  assert.match(preview.stdout, /Clean preview/)
  assert.match(preview.stdout, /ws-dirty/)

  const jobsFile = pathFor('var', 'control', 'state', 'jobs.json')
  fs.writeFileSync(jobsFile, JSON.stringify({ job1: { id: 'job1', workspaceId: 'ws-dirty', status: 'running' } }))
  const busy = rcm(['workspace', 'clean', '--yes', '--force', '--json'])
  assert.equal(busy.status, 1, busy.stderr)
  const busyReport = JSON.parse(busy.stdout) as { refused: { id: string; reason: string }[]; deleted: unknown[] }
  assert.equal(busyReport.deleted.length, 0)
  assert.match(busyReport.refused[0].reason, /running/)
  assert.ok(fs.existsSync(workspaceDir), 'a workspace with a running job must not be deleted even with --force')
  fs.rmSync(jobsFile)

  const forced = rcm(['workspace', 'clean', '--yes', '--force', '--json'])
  assert.equal(forced.status, 0, forced.stderr)
  const forcedReport = JSON.parse(forced.stdout) as { deleted: { id: string }[] }
  assert.deepEqual(forcedReport.deleted.map((entry) => entry.id), ['ws-dirty'])
  assert.equal(fs.existsSync(workspaceDir), false)
  const remaining = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as Record<string, unknown>
  assert.deepEqual(Object.keys(remaining), [])
})

test('workspace list reports none for an empty state', () => {
  const stateFile = pathFor('var', 'control', 'state', 'workspaces.json')
  const saved = fs.readFileSync(stateFile, 'utf8')
  fs.writeFileSync(stateFile, '{}\n')
  try {
    const result = rcm(['workspace', 'list', '--json'])
    assert.equal(result.status, 0, result.stderr)
    const parsed = JSON.parse(result.stdout) as { workspaces: unknown[] }
    assert.deepEqual(parsed.workspaces, [])
  } finally {
    fs.writeFileSync(stateFile, saved)
  }
})

test('uninstall keeps data and credentials unless --purge is explicit', () => {
  fs.mkdirSync(pathFor('opt', 'releases', '9.9.9'), { recursive: true })
  fs.writeFileSync(pathFor('opt', 'releases', '9.9.9', 'package.json'), '{"version":"9.9.9"}\n')
  const marker = pathFor('var', 'control', 'marker.txt')
  fs.mkdirSync(path.dirname(marker), { recursive: true })
  fs.writeFileSync(marker, 'keep me\n')

  const uninstalled = rcm(['uninstall', '--yes', '--json'])
  assert.equal(uninstalled.status, 0, uninstalled.stderr)
  const parsed = JSON.parse(uninstalled.stdout) as { purged: boolean; data_dir: string | null }
  assert.equal(parsed.purged, false)
  assert.equal(parsed.data_dir, pathFor('var'))
  assert.equal(fs.existsSync(marker), true, 'data must survive a normal uninstall')
  assert.equal(fs.existsSync(pathFor('etc', 'isolated.env')), true, 'credentials must survive a normal uninstall')
  assert.equal(fs.existsSync(pathFor('opt', 'releases')), false, 'release files must be removed')

  const refused = rcm(['uninstall', '--purge', '--json'])
  assert.notEqual(refused.status, 0)
  assert.match(refused.stderr, /--purge.*requires --yes/)
  assert.equal(fs.existsSync(marker), true, 'a refused purge must delete nothing')
})

test('status is read-only and tolerates an uninstalled unit', { skip: !hasCommand('systemctl') ? 'systemctl is not available' : false }, () => {
  const envFile = fs.readFileSync(pathFor('etc', 'isolated.env'), 'utf8')
  const result = rcm(['status', '--json'])
  assert.equal(result.status, 0, result.stderr)
  const parsed = JSON.parse(result.stdout) as {
    unit: { name: string; installed: boolean }
    listen: { host: string; port: number }
    storage: unknown[]
  }
  assert.equal(parsed.unit.name, UNIT_NAME)
  assert.equal(parsed.unit.installed, false)
  assert.equal(parsed.listen.port, PORT)
  assert.equal(parsed.listen.host, '127.0.0.1')
  assert.ok(Array.isArray(parsed.storage))
  assert.equal(fs.readFileSync(pathFor('etc', 'isolated.env'), 'utf8'), envFile)
})

test('full access is opt-in, warns, and is preserved until reverted', () => {
  const fullRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rcm-cli-full-'))
  const fullEnv = baseEnv(fullRoot)
  const setupFull = [
    'setup',
    '--non-interactive',
    '--no-service',
    '--full-access',
    '--yes',
    '--port',
    String(PORT),
    '--public-url',
    PUBLIC_URL,
    '--repos',
    '*',
    '--json',
  ]
  const runFull = (args: string[]): CliResult => rcm(args, fullEnv)
  try {
    const unconfirmed = runFull(setupFull.filter((arg) => arg !== '--yes'))
    assert.notEqual(unconfirmed.status, 0)
    const unconfirmedJson = JSON.parse(unconfirmed.stdout) as { ok: boolean; error: string }
    assert.equal(unconfirmedJson.ok, false)
    assert.match(unconfirmedJson.error, /requires explicit confirmation/i)

    const created = runFull(setupFull)
    assert.equal(created.status, 0, created.stderr)
    const parsed = JSON.parse(created.stdout) as { full_access: boolean; doctor: { checks: { id: string; status: string; detail: string }[] } }
    assert.equal(parsed.full_access, true)
    const envFile = path.join(fullRoot, 'etc', 'isolated.env')
    const envText = fs.readFileSync(envFile, 'utf8')
    assert.match(envText, /^DEPLOYMENT_PROFILE=isolated$/m)
    assert.match(envText, /^EXEC_BACKEND=local$/m)
    assert.match(envText, /^ALLOW_UNSANDBOXED_EXEC=1$/m)
    const configuration = parsed.doctor.checks.find((check) => check.id === 'configuration')
    assert.ok(configuration)
    assert.equal(configuration.status, 'WARN')
    assert.match(configuration.detail, /full access/)
    const sandbox = parsed.doctor.checks.find((check) => check.id === 'sandbox')
    assert.equal(sandbox?.status, 'WARN')

    const status = runFull(['status', '--json'])
    assert.equal(status.status, 0, status.stderr)
    const statusJson = JSON.parse(status.stdout) as { isolation: string; full_access: boolean }
    assert.equal(statusJson.isolation, 'none (full access)')
    assert.equal(statusJson.full_access, true)

    const preserved = runFull(setupFull.filter((arg) => arg !== '--full-access'))
    assert.equal(preserved.status, 0, preserved.stderr)
    assert.equal(JSON.parse(preserved.stdout).full_access, true)
    assert.match(fs.readFileSync(envFile, 'utf8'), /^EXEC_BACKEND=local$/m)

    const reverted = runFull([...setupFull.filter((arg) => arg !== '--full-access'), '--sandboxed'])
    assert.equal(reverted.status, 0, reverted.stderr)
    const revertedJson = JSON.parse(reverted.stdout) as { full_access: boolean }
    assert.equal(revertedJson.full_access, false)
    const revertedEnv = fs.readFileSync(envFile, 'utf8')
    assert.match(revertedEnv, /^EXEC_BACKEND=sandbox$/m)
    assert.ok(!revertedEnv.includes('ALLOW_UNSANDBOXED_EXEC'))
  } finally {
    fs.rmSync(fullRoot, { recursive: true, force: true })
  }
})

test('uninstall --purge --yes removes data and credentials', () => {
  const purged = rcm(['uninstall', '--purge', '--yes', '--json'])
  assert.equal(purged.status, 0, purged.stderr)
  const parsed = JSON.parse(purged.stdout) as { purged: boolean; data_dir: string | null }
  assert.equal(parsed.purged, true)
  assert.equal(parsed.data_dir, null)
  assert.equal(fs.existsSync(pathFor('var')), false)
  assert.equal(fs.existsSync(pathFor('etc', 'isolated.env')), false)
})
