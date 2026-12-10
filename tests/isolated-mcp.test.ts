import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { loadConfig } from '../src/config.js'
import { startRemoteCodingServer } from '../src/server.js'

const repo = 'demo/isolated-fixture'

test('isolated MCP keeps all 18 tools and confines a coding workflow to its authorized workspace', {
  skip: process.env.RCM_TEST_BWRAP !== '1', timeout: 30_000,
}, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-isolated-'))
  const seed = path.join(root, 'seed')
  const bare = path.join(root, 'remote.git')
  const origin = 'https://mcp.example.test'
  const owner = crypto.randomBytes(32).toString('base64url')
  const protectedMarker = path.join(root, 'control-only.txt')
  const sharedRuntime = path.join(root, 'fixture-dsh-v1')
  await fs.mkdir(sharedRuntime,{mode:0o755})
  await fs.writeFile(path.join(sharedRuntime,'version.txt'),'fixture-v1',{mode:0o644})
  await fs.writeFile(protectedMarker, 'private test marker')
  await fs.mkdir(seed)
  const git = (cwd: string, ...args: string[]) => execFileSync('/usr/bin/git', args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: '/usr/bin:/bin', HOME: root, GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'MCP Test', GIT_AUTHOR_EMAIL: 'mcp@example.test',
      GIT_COMMITTER_NAME: 'MCP Test', GIT_COMMITTER_EMAIL: 'mcp@example.test' },
  }).trim()
  let app: Awaited<ReturnType<typeof startRemoteCodingServer>> | undefined
  try {
    git(root, 'init', '--bare', '--initial-branch=main', bare)
    git(seed, 'init', '--initial-branch=main')
    await fs.writeFile(path.join(seed, 'sample.txt'), 'start\n')
    git(seed, 'add', 'sample.txt')
    git(seed, 'commit', '-m', 'seed')
    git(seed, 'push', bare, 'HEAD:refs/heads/main')
    const config = loadConfig({
      host: '127.0.0.1', port: 0, publicBaseUrl: origin, authMode: 'oauth21', oauthAdminPassword: owner,
      deploymentProfile: 'isolated', execBackend: 'sandbox', githubToken: 'fixture-unused-token',
      githubApiBaseUrl: 'https://api.github.com', allowedRepos: ['*'], allowProtectedBranchPush: false,
      oauthRedirectUri: 'https://gemini.google.com/oauth-redirect',
      sharedRuntimeArtifacts: {dsh:sharedRuntime},
      dataDir: path.join(root, 'control'), workspaceDir: path.join(root, 'workspaces'),
    })
    const options = { testLocalRemotes: new Map([[repo, bare]]) }
    app = await startRemoteCodingServer(config, options)
    let base = app.baseUrl
    async function post(route: string, body: string | URLSearchParams, expected: number, headers: Record<string, string> = {}) {
      const response = await fetch(base + route, { method: 'POST', headers, body, redirect: 'manual' })
      assert.equal(response.status, expected)
      return response
    }
    async function authorize(scope: string) {
      const callback = 'https://gemini.google.com/oauth-redirect'
      const registration = await post('/oauth/register', JSON.stringify({ redirect_uris: [callback], token_endpoint_auth_method: 'client_secret_basic' }), 201,
        { 'Content-Type': 'application/json' })
      const { client_id, client_secret } = await registration.json() as { client_id: string; client_secret: string }
      const verifier = crypto.randomBytes(32).toString('base64url')
      const form = await fetch(`${base}/oauth/authorize?${new URLSearchParams({ client_id, scope,
        redirect_uri: callback, code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256', response_type: 'code' })}`)
      assert.equal(form.status, 200)
      const consent_id = /name="consent_id" value="([^"]+)"/.exec(await form.text())![1]
      const consent = await post('/oauth/authorize', new URLSearchParams({ consent_id, password: owner }), 302)
      const code = new URL(consent.headers.get('location')!).searchParams.get('code')!
      await post('/oauth/authorize', new URLSearchParams({ consent_id, password: owner }), 400)
      const grant = await post('/oauth/token', new URLSearchParams({ grant_type: 'authorization_code',
        code, redirect_uri: callback, code_verifier: verifier }), 200,
        { Authorization: `Basic ${Buffer.from(`${client_id}:${client_secret}`).toString('base64')}` })
      return (await grant.json() as { access_token: string }).access_token
    }
    const token = await authorize('mcp:read mcp:write')
    const second = await authorize('mcp:read mcp:write')
    const readOnly = await authorize('mcp:read')
    async function rpc(method: string, params: object, access = token) {
      return await (await post('/mcp', JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), 200, {
        'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${access}`,
      })).json() as { result: { tools?: { name: string }[]; isError?: boolean; content: { text: string }[] } }
    }
    const allTools = (await rpc('tools/list', {})).result.tools!.map(t => t.name)
    assert.equal(allTools.length, 18)
    for (const name of ['exec', 'push_branch', 'github_create_pr', 'batch_edit']) assert.ok(allTools.includes(name))
    const readTools = (await rpc('tools/list', {}, readOnly)).result.tools!.map(t => t.name)
    assert.ok(readTools.includes('read') && !readTools.includes('exec') && !readTools.includes('push_branch'))
    const call = async (name: string, args: object, access?: string) => (await rpc('tools/call', { name, arguments: args }, access)).result
    const created = await call('open_workspace', { repository: repo, task: 'bounded smoke' })
    assert.equal(created.isError, undefined, created.content[0].text)
    const { workspace_id, branch } = JSON.parse(created.content[0].text)
    assert.equal((await call('read', { workspace_id, file_path: 'sample.txt' }, second)).isError, true)
    assert.deepEqual(JSON.parse((await call('list_workspaces', {}, second)).content[0].text).workspaces, [])
    assert.equal((await call('workspace_status',{workspace_id,storage:'capacity'},second)).isError,true)
    const disk = await call('workspace_status',{workspace_id,storage:'breakdown'})
    assert.equal(disk.isError,undefined,disk.content[0].text)
    assert.ok(JSON.parse(disk.content[0].text).usage.top.some((e: {name:string}) => e.name === 'sample.txt'))
    const args = { workspace_id, file_path: 'sample.txt' }
    assert.match((await call('read', { ...args, limit_lines: 1 })).content[0].text, /1\|start\nnext_offset_line: 2/)
    const conflict = await call('batch_edit', { ...args, edits: [{ old_string: 'absent context', new_string: 'changed' }] })
    assert.equal(conflict.isError, true)
    assert.match(conflict.content[0].text, /error_code: EDIT_OP_NOT_FOUND\nedit_number: 1/)
    assert.equal((await call('batch_edit', { ...args, edits: [{ old_string: 'start', new_string: 'changed' }] })).isError, undefined)
    assert.match((await call('grep', { workspace_id, pattern: 'changed', literal: true })).content[0].text, /changed/)
    const runtimeJob = await call('exec', {workspace_id, command:
      'test "$(cat "$RCM_DSH_ARTIFACTS/version.txt")" = fixture-v1 && ' +
      'node -e \'const fs=require("node:fs");try {fs.writeFileSync(process.env.RCM_DSH_ARTIFACTS+"/version.txt","changed");process.exitCode=1}catch(e){if(e.code!=="EROFS")throw e; console.log("artifact is read-only")}\''})
    assert.match(runtimeJob.content[0].text,/status: succeeded/)
    assert.match(runtimeJob.content[0].text,/artifact is read-only/)
    assert.equal(await fs.readFile(path.join(sharedRuntime,'version.txt'),'utf8'),'fixture-v1')
    const command = `test ! -e '${protectedMarker}' && test -z "\${GITHUB_TOKEN:-}" && git -c user.name='MCP Test' -c user.email=mcp@example.test commit -am done`
    const job = await call('exec', { workspace_id, command, max_output_bytes: 512 })
    assert.match(job.content[0].text, /status: succeeded\nexit_code: 0\nnext_cursor: \d+\nhas_more: false\noutput_capped: false/)
    const jobId = /job_id: (\w+)/.exec(job.content[0].text)![1]
    assert.equal((await call('job_status', { job_id: jobId }, second)).isError, true)
    assert.match((await call('workspace_status', { workspace_id })).content[0].text, /done/)
    const push = await call('push_branch', { workspace_id, branch })
    assert.equal(push.isError, undefined, push.content[0].text)
    assert.equal(git(bare, 'show', `refs/heads/${branch}:sample.txt`), 'changed')
    assert.equal(git(bare, 'show', 'refs/heads/main:sample.txt'), 'start')

    // Restart with existing state, already-issued OAuth clients, a completed job and a published checkout.
    await app.close()
    app = await startRemoteCodingServer(config, options)
    base = app.baseUrl
    assert.match((await call('read', { ...args, limit_lines:1 })).content[0].text,/changed/)
    assert.match((await call('job_status', {job_id:jobId})).content[0].text,/status: succeeded/)
    assert.equal((await call('job_status', {job_id:jobId},second)).isError,true)
    assert.equal((await call('workspace_status', {workspace_id,storage:'capacity'})).isError,undefined)
  } finally {
    await app?.close()
    await fs.rm(root, { recursive: true, force: true })
  }
})
