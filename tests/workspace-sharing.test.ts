import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createManualClient, setManualClientAccess } from '../src/auth/client-registry.js'
import { loadConfig } from '../src/config.js'
import { startRemoteCodingServer, type RunningServer } from '../src/server.js'
import { hasWorkspaceGrant, setWorkspaceGrant } from '../src/workspace/grants.js'

const repository = 'demo/sharing-fixture'
const note = (workspace_id: string) => ({ workspace_id, file_path: 'note.txt' })
const writeNote = (workspace_id: string, text: string) => ({ ...note(workspace_id), content: `${text}\n`, overwrite: true })

type ToolResult = { isError?: boolean; content: { type: 'text'; text: string }[] }
type Client = { id: string; call(name: string, args?: object): Promise<ToolResult> }

function ok(result: ToolResult): string {
  assert.ok(!result.isError, result.content[0].text)
  return result.content[0].text
}

function denied(result: ToolResult, reason: RegExp): string {
  assert.equal(result.isError, true, result.content[0].text)
  assert.match(result.content[0].text, reason)
  return result.content[0].text
}

async function open(client: Client, task: string): Promise<string> {
  const { workspace_id } = JSON.parse(ok(await client.call('open_workspace', { repository, task }))) as { workspace_id: string }
  assert.match(workspace_id, /^ws_[a-f0-9]{24}$/)
  return workspace_id
}

async function list(client: Client): Promise<string[]> {
  const { count, workspaces } = JSON.parse(ok(await client.call('list_workspaces'))) as {
    count: number; workspaces: { workspace_id: string }[]
  }
  assert.equal(count, workspaces.length)
  return workspaces.map(({ workspace_id }) => workspace_id).sort()
}

async function fixture(t: TestContext, sharing: 'all' | 'explicit' = 'explicit') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-workspace-sharing-'))
  let server: RunningServer | undefined
  t.after(async () => {
    try { await server?.close() } finally { await fs.rm(root, { recursive: true, force: true }) }
  })
  const registry = path.join(root, 'clients')
  const seed = path.join(root, 'seed')
  const bare = path.join(root, 'remote.git')
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: root, timeout: 5_000, stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1' },
  })
  await fs.mkdir(registry, { mode: 0o700 })
  git('init', '--initial-branch=main', seed)
  await fs.writeFile(path.join(seed, 'note.txt'), 'fixture original\n')
  git('-C', seed, 'add', 'note.txt')
  git('-C', seed, '-c', 'user.name=Sharing Test', '-c', 'user.email=sharing@example.test', 'commit', '-m', 'seed')
  git('clone', '--bare', seed, bare)

  const app = await startRemoteCodingServer(loadConfig({
    host: '127.0.0.1', port: 0, publicBaseUrl: 'http://127.0.0.1',
    dataDir: path.join(root, 'control'), workspaceDir: path.join(root, 'workspaces'),
    deploymentProfile: 'isolated', execBackend: 'local', allowUnsandboxedExec: true,
    authMode: 'oauth21', oauthClientRegistry: registry, oauthAdminPassword: '',
    allowedRepos: [repository], githubToken: 'fixture-unused', githubApiBaseUrl: 'https://api.github.com',
    allowProtectedBranchPush: false,
    runtimeProvider: 'native', runtimeToolMode: 'compatible', enabledRuntimeProviders: ['native'],
    maxConcurrentJobs: 2, maxJobTimeoutMs: 20_000, workspaceSharing: sharing,
  }), { testLocalRemotes: new Map([[repository, bare]]) })
  server = app

  function localFetch(route: string, init?: RequestInit) {
    return fetch(app.baseUrl + route, { ...init, redirect: 'manual', signal: AbortSignal.timeout(7_000) })
  }

  async function authorize(name: string, scope = 'mcp:read mcp:write'): Promise<Client> {
    const redirect_uri = `https://client.example.test/${name}`
    const secretFile = path.join(root, `${name}.json`)
    const client_id = await createManualClient(registry, name, redirect_uri, secretFile)
    const { client_secret } = JSON.parse(await fs.readFile(secretFile, 'utf8')) as { client_secret: string }
    const code_verifier = randomBytes(32).toString('base64url')
    const code_challenge = createHash('sha256').update(code_verifier).digest('base64url')
    const query = new URLSearchParams({ client_id, redirect_uri, response_type: 'code',
      scope, code_challenge_method: 'S256', code_challenge })
    const authorization = await localFetch(`/oauth/authorize?${query}`)
    assert.equal(authorization.status, 302)
    const location = authorization.headers.get('location')
    assert.ok(location)
    const code = new URL(location).searchParams.get('code')
    assert.ok(code)
    await authorization.body?.cancel()
    const token = await localFetch('/oauth/token', { method: 'POST', body: new URLSearchParams({
      grant_type: 'authorization_code', client_id, client_secret, code, redirect_uri, code_verifier,
    }) })
    assert.equal(token.status, 200)
    const { access_token } = await token.json() as { access_token: string }
    assert.ok(access_token, 'OAuth token exchange returned a token')
    return {
      id: client_id,
      async call(name, args = {}) {
        const response = await localFetch('/mcp', { method: 'POST', headers: {
          Authorization: `Bearer ${access_token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
        }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })
        assert.equal(response.status, 200, name)
        const rpc = await response.json() as { result?: ToolResult; error?: { message: string } }
        assert.ok(rpc.result, `${name}: ${rpc.error?.message ?? 'no result'}`)
        assert.equal(rpc.result.content.length, 1, name)
        assert.equal(rpc.result.content[0].type, 'text', name)
        return rpc.result
      },
    }
  }

  async function grant(workspaceId: string, owner: Client, collaborator: Client, enabled: boolean) {
    const workspace = await app.store.getWorkspace(workspaceId)
    assert.ok(workspace)
    assert.equal(workspace.principal, owner.id)
    assert.equal(await setWorkspaceGrant(registry, workspace, collaborator.id, enabled), true)
  }

  return { authorize, grant, root, registry, dataDir: path.join(root, 'control'), workspaceDir: path.join(root, 'workspaces'), store: app.store }
}

test('host CLI uses the configured registry and applies idempotent grants without touching workspace state', { timeout: 30_000 }, async (t) => {
  const { authorize, root, registry, dataDir, workspaceDir, store } = await fixture(t)
  const owner = await authorize('owner')
  const collaborator = await authorize('collaborator')
  const ws = await open(owner, 'CLI grant fixture')
  const record = await store.getWorkspace(ws)
  assert.ok(record)
  const etc = path.join(root, 'etc')
  await fs.mkdir(etc, { mode: 0o700 })
  await fs.writeFile(path.join(etc, 'isolated.env'), `DEPLOYMENT_PROFILE=isolated\nAUTH_MODE=oauth21\nWORKSPACE_SHARING=explicit\nDATA_DIR=${dataDir}\nWORKSPACE_DIR=${workspaceDir}\nOAUTH_CLIENT_REGISTRY=${registry}\n`, { mode: 0o600 })
  function cli(action: string, target: string, yes = true) {
    return spawnSync(process.execPath, [path.resolve('bin/rcm.mjs'), 'workspace', action, ws, target, '--etc', etc, '--json', ...(yes ? ['--yes'] : [])], {
      encoding: 'utf8', timeout: 5000, env: { HOME: root, PATH: process.env.PATH },
    })
  }
  assert.notEqual(cli('share', collaborator.id, false).status, 0)
  assert.notEqual(cli('share', owner.id).status, 0)
  assert.notEqual(cli('share', `rcm_${'0'.repeat(24)}`).status, 0)
  assert.equal(await hasWorkspaceGrant(registry, record, collaborator.id), false)
  for (const [action, changed] of [['share', true], ['share', false], ['unshare', true], ['unshare', false]] as const) {
    const result = cli(action, collaborator.id)
    assert.equal(result.status, 0, result.stderr || result.stdout)
    assert.deepEqual(JSON.parse(result.stdout), { ok: true, changed, workspace_id: ws, client_id: collaborator.id, shared: action === 'share' })
    assert.deepEqual(await list(collaborator), action === 'share' ? [ws] : [])
  }
  assert.deepEqual(await store.getWorkspace(ws), record)
})

test('default sharing lets every registered client use a workspace while writes stay exclusive', { timeout: 30_000 }, async (t) => {
  const { authorize } = await fixture(t, 'all')
  const owner = await authorize('owner')
  const other = await authorize('other')
  const ws = await open(owner, 'default shared checkout')

  // Both clients see and modify the same checkout without any grant file.
  assert.deepEqual(await list(other), [ws])
  assert.deepEqual(await list(owner), [ws])
  ok(await owner.call('write', writeNote(ws, 'owner writes')))
  assert.match(ok(await other.call('read', note(ws))), /^1\|owner writes$/m)
  ok(await other.call('write', writeNote(ws, 'other writes')))
  assert.match(ok(await owner.call('read', note(ws))), /^1\|other writes$/m)

  // Exclusive writer still applies across clients.
  const start = ok(await owner.call('exec', {
    workspace_id: ws, command: 'cat', stdin_open: true, timeout_ms: 20_000, sync_wait_ms: 50,
  }))
  assert.match(start, /^status: running$/m)
  const jobId = /^job_id: (\w+)$/m.exec(start)?.[1]
  assert.ok(jobId)
  denied(await other.call('write', writeNote(ws, 'blocked')), /active operation|busy|lease/i)
  denied(await other.call('job_status', { job_id: jobId }), /job .* not found/i)
  const done = ok(await owner.call('job_status', { job_id: jobId, close_stdin: true, wait_ms: 5_000 }))
  assert.match(done, /^status: succeeded$/m)
  ok(await other.call('write', writeNote(ws, 'after release')))
})

test('OAuth workspace sharing grants and revokes access to only the selected checkout', { timeout: 30_000 }, async (t) => {
  const { authorize, grant } = await fixture(t)
  const owner = await authorize('owner')
  const collaborator = await authorize('collaborator')
  const unrelated = await authorize('unrelated')
  assert.equal(new Set([owner.id, collaborator.id, unrelated.id]).size, 3)

  const shared = await open(owner, 'share this checkout')
  const privateWorkspace = await open(owner, 'keep this checkout private')
  const collaboratorWorkspace = await open(collaborator, 'collaborator private checkout')
  assert.deepEqual(await list(owner), [shared, privateWorkspace].sort())
  assert.deepEqual(await list(collaborator), [collaboratorWorkspace])
  assert.deepEqual(await list(unrelated), [])
  denied(await collaborator.call('read', note(shared)), /workspace .* not found/i)
  denied(await collaborator.call('write', writeNote(shared, 'ungranted write')), /workspace .* not found/i)
  ok(await owner.call('write', writeNote(shared, 'owner change')))
  ok(await owner.call('write', writeNote(privateWorkspace, 'owner private change')))
  ok(await collaborator.call('write', writeNote(collaboratorWorkspace, 'collaborator private change')))

  await grant(shared, owner, collaborator, true)
  assert.deepEqual(await list(collaborator), [shared, collaboratorWorkspace].sort())
  assert.deepEqual(await list(owner), [shared, privateWorkspace].sort())
  assert.deepEqual(await list(unrelated), [])
  denied(await unrelated.call('read', note(shared)), /workspace .* not found/i)
  denied(await collaborator.call('read', note(privateWorkspace)), /workspace .* not found/i)
  assert.match(ok(await collaborator.call('read', note(shared))), /^1\|owner change$/m)
  ok(await collaborator.call('write', writeNote(shared, 'collaborator change')))
  assert.match(ok(await owner.call('read', note(shared))), /^1\|collaborator change$/m)

  // Revoke against the live server and existing OAuth tokens; no restart or reauthorization.
  await grant(shared, owner, collaborator, false)
  assert.deepEqual(await list(collaborator), [collaboratorWorkspace])
  assert.deepEqual(await list(owner), [shared, privateWorkspace].sort())
  assert.deepEqual(await list(unrelated), [])
  denied(await collaborator.call('read', note(shared)), /workspace .* not found/i)
  denied(await collaborator.call('write', writeNote(shared, 'revoked write')), /workspace .* not found/i)
  assert.match(ok(await owner.call('read', note(shared))), /^1\|collaborator change$/m)
  ok(await owner.call('write', writeNote(shared, 'owner after revocation')))
  assert.match(ok(await owner.call('read', note(privateWorkspace))), /^1\|owner private change$/m)
  assert.match(ok(await collaborator.call('read', note(collaboratorWorkspace))), /^1\|collaborator private change$/m)
})

test('a workspace grant does not add write permission to a read-only OAuth token', { timeout: 30_000 }, async (t) => {
  const { authorize, grant } = await fixture(t)
  const owner = await authorize('owner')
  const reader = await authorize('reader', 'mcp:read')
  const shared = await open(owner, 'read-only grant fixture')
  assert.deepEqual(await list(reader), [])

  await grant(shared, owner, reader, true)
  assert.deepEqual(await list(reader), [shared])
  assert.match(ok(await reader.call('read', note(shared))), /^1\|fixture original$/m)
  denied(await reader.call('write', writeNote(shared, 'read-only write')), /tool.*not found/i)
  assert.match(ok(await owner.call('read', note(shared))), /^1\|fixture original$/m)
})

test('OAuth collaborators share the workspace write lease, but only the job initiator gets logs and controls', { timeout: 30_000 }, async (t) => {
  const { authorize, grant } = await fixture(t)
  const owner = await authorize('owner')
  const collaborator = await authorize('collaborator')
  const workspace_id = await open(owner, 'shared lease fixture')
  await grant(workspace_id, owner, collaborator, true)
  assert.match(ok(await collaborator.call('read', note(workspace_id))), /^1\|fixture original$/m)

  // The pipe keeps the job running until authorized EOF, without guessing how long a sleep needs to be.
  const start = ok(await owner.call('exec', { workspace_id,
    command: "printf 'owner-only log\\n'; cat", stdin_open: true, timeout_ms: 20_000, sync_wait_ms: 50 }))
  assert.match(start, /^status: running$/m)
  const jobId = /^job_id: (\w+)$/m.exec(start)?.[1]
  assert.ok(jobId)
  const job = { job_id: jobId }
  let running = start
  const deadline = performance.now() + 3_000
  while (!running.includes('owner-only log') && performance.now() < deadline) {
    await delay(25)
    running = ok(await owner.call('job_status', job))
    assert.match(running, /^status: running$/m)
  }
  assert.match(running, /^owner-only log$/m)

  const busy = /active operation|busy|lease/i
  denied(await collaborator.call('write', writeNote(workspace_id, 'blocked write')), busy)
  denied(await collaborator.call('exec', { workspace_id, command: 'true' }), busy)
  for (const control of [{}, { stdin: 'unauthorized input\n' }, { close_stdin: true }, { cancel: true }]) {
    const error = denied(await collaborator.call('job_status', { ...job, ...control }), /job .* not found/i)
    assert.doesNotMatch(error, /owner-only log|workspace_id:|status:/)
  }
  assert.match(ok(await owner.call('job_status', job)), /^status: running$/m)
  const finished = ok(await owner.call('job_status', { ...job, stdin: 'owner input\n', close_stdin: true, wait_ms: 5_000 }))
  assert.match(finished, /^status: succeeded$/m)
  assert.match(finished, /^owner input$/m)
  assert.doesNotMatch(finished, /unauthorized input/)
  denied(await collaborator.call('job_status', job), /job .* not found/i)

  assert.match(ok(await collaborator.call('read', note(workspace_id))), /^1\|fixture original$/m)
  ok(await collaborator.call('write', writeNote(workspace_id, 'written after lease release')))
  assert.match(ok(await owner.call('read', note(workspace_id))), /^1\|written after lease release$/m)
  const collaboratorJob = ok(await collaborator.call('exec', { workspace_id, command: "printf 'collaborator-only log\\n'", sync_wait_ms: 5_000 }))
  assert.match(collaboratorJob, /^status: succeeded$/m)
  assert.match(collaboratorJob, /^collaborator-only log$/m)
  const collaboratorJobId = /^job_id: (\w+)$/m.exec(collaboratorJob)?.[1]
  assert.ok(collaboratorJobId)
  const collaboratorStatus = { job_id: collaboratorJobId }
  assert.match(ok(await collaborator.call('job_status', collaboratorStatus)), /^collaborator-only log$/m)
  denied(await owner.call('job_status', collaboratorStatus), /job .* not found/i)

  await grant(workspace_id, owner, collaborator, false)
  denied(await collaborator.call('job_status', collaboratorStatus), /job .* not found/i)
  assert.match(ok(await owner.call('job_status', job)), /^owner input$/m)
})

test('owner can restrict an existing connection to read-only without rotating its credentials', { timeout: 30_000 }, async (t) => {
  const { authorize, registry } = await fixture(t, 'all')
  const owner = await authorize('owner')
  const observer = await authorize('observer')
  const ws = await open(owner, 'scope ceiling')
  ok(await observer.call('write', writeNote(ws, 'before restriction')))
  await setManualClientAccess(registry, observer.id, 'read-only')
  assert.match(ok(await observer.call('read', note(ws))), /before restriction/)
  denied(await observer.call('write', writeNote(ws, 'blocked')), /tool|not found|unavailable/i)
  assert.match(ok(await owner.call('read', note(ws))), /before restriction/)
  await setManualClientAccess(registry, observer.id, 'development')
  ok(await observer.call('write', writeNote(ws, 'owner restored access')))
})

test('workspace metadata is shared, archive retains files, and restore makes the workspace visible again', { timeout: 30_000 }, async t => {
  const { authorize } = await fixture(t, 'all')
  const first = await authorize('first')
  const second = await authorize('second')
  const ws = await open(first, 'product fixture')
  ok(await second.call('workspace_manage', { workspace_id: ws, action: 'rename', value: 'Renamed' }))
  ok(await second.call('workspace_manage', { workspace_id: ws, action: 'group', value: 'Project' }))
  ok(await second.call('workspace_manage', { workspace_id: ws, action: 'archive' }))
  assert.deepEqual(await list(first), [])
  const archived = JSON.parse(ok(await first.call('list_workspaces', { include_archived: true }))).workspaces
  assert.equal(archived[0].task, 'Renamed')
  assert.equal(archived[0].group, 'Project')
  assert.ok(archived[0].archived_at)
  assert.match(ok(await first.call('read', note(ws))), /fixture original/)
  assert.match(ok(await first.call('workspace_status', { workspace_id: ws, compare_published: true })), /published:.*"state":"unpublished"/)
  ok(await first.call('workspace_manage', { workspace_id: ws, action: 'restore' }))
  assert.deepEqual(await list(second), [ws])
  const reader = await authorize('reader', 'mcp:read')
  assert.equal((await reader.call('workspace_manage', { workspace_id: ws, action: 'archive' })).isError, true)
})
