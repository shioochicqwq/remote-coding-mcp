import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { loadConfig } from '../src/config.js'
import { startRemoteCodingServer } from '../src/server.js'

const repo = 'demo/full-access-fixture'
const dshCli = process.env.RCM_TEST_DSH_CLI_PATH
const dshPareto = process.env.RCM_TEST_DSH_PARETO_PATH
const dshLauncher = process.env.RCM_TEST_DSH_LAUNCHER
const piSdk = process.env.RCM_TEST_PI_PATH
const codexCli = process.env.RCM_TEST_CODEX_PATH
const liveHarnesses = dshCli && dshPareto && dshLauncher && piSdk && codexCli ? {
  runtimeInstallPaths: { pi: piSdk, codex: codexCli, dsh: dshLauncher },
  dshBridgeEnv: { DSH_CLI_PATH: dshCli, DSH_PARETO_PATH: dshPareto, DSH_NODE_PATH: process.execPath },
  runtimePreset: 'pareto',
} : undefined

test('full access runs host commands and publishes binary Git objects through the authenticated broker', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-full-access-'))
  const seed = path.join(root, 'seed')
  const bare = path.join(root, 'remote.git')
  const origin = 'https://mcp.example.test'
  const owner = crypto.randomBytes(32).toString('base64url')
  const git = (cwd: string, ...args: string[]) => execFileSync('/usr/bin/git', args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: '/usr/bin:/bin', HOME: root, GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Full Access', GIT_AUTHOR_EMAIL: 'fa@example.test',
      GIT_COMMITTER_NAME: 'Full Access', GIT_COMMITTER_EMAIL: 'fa@example.test' },
  }).trim()
  let app: Awaited<ReturnType<typeof startRemoteCodingServer>> | undefined
  try {
    git(root, 'init', '--bare', '--initial-branch=main', bare)
    await fs.mkdir(seed)
    git(seed, 'init', '--initial-branch=main')
    await fs.writeFile(path.join(seed, 'note.txt'), 'full access\n')
    git(seed, 'add', 'note.txt')
    git(seed, 'commit', '-m', 'seed')
    git(seed, 'push', bare, 'HEAD:refs/heads/main')

    // The same isolated profile, but the sandbox is explicitly disabled.
    await assert.rejects(startRemoteCodingServer(loadConfig({
      deploymentProfile: 'isolated', execBackend: 'local', allowUnsandboxedExec: false, oauthAdminPassword: owner,
      githubToken: 'fixture', allowedRepos: [repo], dataDir: path.join(root, 'a'),
      workspaceDir: path.join(root, 'aw'), publicBaseUrl: origin,
      oauthRedirectUri: 'https://gemini.google.com/oauth-redirect',
    })), /ALLOW_UNSANDBOXED_EXEC/)

    app = await startRemoteCodingServer(loadConfig({
      host: '127.0.0.1', port: 0, publicBaseUrl: origin, authMode: 'oauth21',
      deploymentProfile: 'isolated', execBackend: 'local', allowUnsandboxedExec: true, oauthAdminPassword: owner,
      githubToken: 'fixture-unused', githubApiBaseUrl: 'https://api.github.com',
      allowedRepos: [repo], allowProtectedBranchPush: false,
      dataDir: path.join(root, 'control'), workspaceDir: path.join(root, 'workspaces'),
      oauthRedirectUri: 'https://gemini.google.com/oauth-redirect',
      ...liveHarnesses,
    }), { testLocalRemotes: new Map([[repo, bare]]) })

    const base = app.baseUrl
    const health = await (await fetch(`${base}/healthz`)).json() as Record<string, unknown>
    assert.equal(health.exec_backend, 'local')
    assert.equal(health.isolation, 'none')
    assert.equal(health.deployment_profile, 'isolated')

    const callback = 'https://gemini.google.com/oauth-redirect'
    const register = await fetch(`${base}/oauth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ redirect_uris: [callback], token_endpoint_auth_method: 'client_secret_basic' }) })
    assert.equal(register.status, 201)
    const { client_id, client_secret } = await register.json() as { client_id: string; client_secret: string }
    const verifier = crypto.randomBytes(32).toString('base64url')
    const consent = await fetch(`${base}/oauth/authorize?${new URLSearchParams({ client_id, redirect_uri: callback, response_type: 'code', code_challenge_method: 'S256', code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), scope: 'mcp:read mcp:write' })}`)
    const consentId = /name="consent_id" value="([^"]+)"/.exec(await consent.text())![1]
    const approve = await fetch(`${base}/oauth/authorize`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ consent_id: consentId, password: owner }) })
    const code = new URL(approve.headers.get('location')!).searchParams.get('code')!
    const token = await (await fetch(`${base}/oauth/token`, { method: 'POST', headers: { Authorization: `Basic ${Buffer.from(`${client_id}:${client_secret}`).toString('base64')}` }, body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: callback, code_verifier: verifier }) })).json() as { access_token: string }
    const call = async <T>(method: string, params: object, endpoint = '/mcp'): Promise<T> => {
      const res = await fetch(`${base}${endpoint}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token.access_token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      })
      assert.equal(res.status, 200)
      return (await res.json() as { result: T }).result
    }
    const rpc = (name: string, args: object, endpoint?: string) =>
      call<{ isError?: boolean; content: { text: string }[] }>('tools/call', { name, arguments: args }, endpoint)

    const created = await rpc('open_workspace', { repository: repo, task: 'full access smoke' })
    assert.equal(created.isError, undefined, created.content[0].text)
    const { workspace_id, branch } = JSON.parse(created.content[0].text)
    assert.match((await rpc('read', { workspace_id, file_path: 'note.txt' })).content[0].text, /full access/)
    const job = await rpc('exec', { workspace_id, command: 'echo host-network-ok && test -z "${GITHUB_TOKEN:-}" && id -un' })
    assert.match(job.content[0].text, /status: succeeded/)
    assert.match(job.content[0].text, /host-network-ok/)
    // Full access now offers the allowlisted dependency proxy instead of refusing the mode.
    const depsJob = await rpc('exec', { workspace_id, command: 'true', network: 'dependencies' })
    assert.equal(depsJob.isError, undefined, depsJob.content[0].text)
    assert.match(depsJob.content[0].text, /status: succeeded/)

    const checkout = path.join(root, 'workspaces', workspace_id, 'checkout')
    const blob = Buffer.from(Array.from({ length: 256 }, (_, byte) => byte))
    await fs.writeFile(path.join(checkout, 'bytes.bin'), blob)
    git(checkout, 'add', 'bytes.bin')
    git(checkout, 'commit', '-m', 'add binary fixture')
    const commit = git(checkout, 'rev-parse', 'HEAD')

    const push = await rpc('push_branch', { workspace_id, branch })
    assert.equal(push.isError, undefined, push.content[0].text)
    assert.equal(git(bare, 'rev-parse', `refs/heads/${branch}`), commit)
    assert.deepEqual(execFileSync('/usr/bin/git', ['show', `refs/heads/${branch}:bytes.bin`], { cwd: bare }), blob)
    assert.equal(git(bare, 'rev-parse', 'refs/heads/main'), git(seed, 'rev-parse', 'HEAD'))

    if (liveHarnesses) {
      assert.deepEqual(health.enabled_runtime_providers, ['native', 'pi', 'codex', 'dsh'])
      for (const [id, uniqueTool, absentTool] of [['pi', 'find', 'batch_edit'], ['codex', 'exec_command', 'exec'], ['dsh', 'batch_edit', 'exec_command']]) {
        const catalog = await call<{ tools: { name: string }[] }>('tools/list', {}, `/mcp/${id}`)
        const names = catalog.tools.map((tool) => tool.name)
        assert.ok(names.includes(uniqueTool) && !names.includes(absentTool))
        assert.ok(names.includes('push_branch') && !names.some((name) => /^(pi|codex|dsh)_/.test(name)))
      }
      const dshOpened = await rpc('open_workspace', { repository: repo, task: 'DSH smoke' }, '/mcp/dsh')
      assert.equal(dshOpened.isError, undefined, dshOpened.content[0].text)
      const ws = JSON.parse(dshOpened.content[0].text) as { workspace_id: string; branch: string; runtime_provider: string }
      assert.equal(ws.runtime_provider, 'dsh')
      const dsh = (name: string, args: object) => rpc(name, { workspace_id: ws.workspace_id, ...args }, '/mcp/dsh')
      const dshRead = await dsh('read', { file_path: 'note.txt' })
      assert.equal(dshRead.isError, undefined, dshRead.content[0].text)
      assert.match(dshRead.content[0].text, /full access/)
      const dshEdit = await dsh('batch_edit', { file_path: 'note.txt', edits: [{ old_string: 'full access', new_string: 'Pareto bridge' }] })
      assert.equal(dshEdit.isError, undefined, dshEdit.content[0].text)
      const dshExec = await dsh('bash', { command: 'git -c user.name=Fixture -c user.email=fixture@example.test commit -am "Pareto smoke" && git rev-parse HEAD', description: 'Commit the test fixture', timeoutMs: 10000 })
      assert.equal(dshExec.isError, undefined, dshExec.content[0].text)
      const dshPush = await rpc('push_branch', { workspace_id: ws.workspace_id }, '/mcp/dsh')
      assert.equal(dshPush.isError, undefined, dshPush.content[0].text)
      assert.equal(git(bare, 'show', `refs/heads/${ws.branch}:note.txt`), 'Pareto bridge')
      assert.equal(git(bare, 'show', 'refs/heads/main:note.txt'), 'full access')
    }
  } finally {
    await app?.close()
    await fs.rm(root, { recursive: true, force: true })
  }
})
