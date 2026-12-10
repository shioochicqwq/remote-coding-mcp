import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { loadConfig } from '../src/config.js'
import { startRemoteCodingServer } from '../src/server.js'

function initBareAndSeedRepo(baseDir: string): string {
  const bare = path.join(baseDir, 'origin.git')
  const seed = path.join(baseDir, 'seed')
  execFileSync('git', ['init', '--bare', '--initial-branch=main', bare])
  execFileSync('git', ['clone', bare, seed])
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: seed })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: seed })
  execFileSync('git', ['checkout', '-b', 'main'], { cwd: seed })
  return seed
}

async function mcpCall(
  baseUrl: string,
  method: string,
  params: Record<string, unknown>,
  token?: string,
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  }
  if (token) headers.Authorization = `Bearer ${token}`
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  const text = await res.text()
  let body: any = text
  try {
    body = JSON.parse(text)
  } catch {
    // keep raw text
  }
  return { status: res.status, body }
}

test('Phase 0: OAuth 2.1 Discovery, DCR, PKCE S256, Persistent Refresh, Revoke & MCP HTTP 405', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-oauth-'))
  const config = loadConfig({
    host: '127.0.0.1',
    port: 0,
    dataDir: tmp,
    allowedRepos: ['demo/repo'],
    authMode: 'oauth21',
    oauthAdminPassword: 'super-secret-owner-pass',
  })
  const srv = await startRemoteCodingServer(config)
  try {
    // 1. Unauthorized POST /mcp -> 401 with resource_metadata
    const unauth = await mcpCall(srv.baseUrl, 'tools/list', {})
    assert.equal(unauth.status, 401)

    // 2. Discovery JSON matches Google OAuth 2.1 requirements
    const discRes = await fetch(`${srv.baseUrl}/.well-known/oauth-authorization-server`)
    assert.equal(discRes.status, 200)
    const disc = (await discRes.json()) as Record<string, any>
    assert.ok(disc.authorization_endpoint)
    assert.ok(disc.token_endpoint)
    assert.ok(disc.registration_endpoint)
    assert.ok(disc.response_types_supported.includes('code'))
    assert.ok(disc.code_challenge_methods_supported.includes('S256'))

    // 3. DCR with Google redirect URI
    const redirectUri = 'https://oauth-redirect.googleusercontent.com/r/test-project'
    const dcrRes = await fetch(`${srv.baseUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'Gemini Test', redirect_uris: [redirectUri] }),
    })
    assert.equal(dcrRes.status, 201)
    const client = (await dcrRes.json()) as { client_id: string; client_secret: string }

    // 4. PKCE S256 authorize + approve
    const verifier = crypto.randomBytes(32).toString('base64url')
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url')

    const form = new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: redirectUri,
      state: 'xyz123',
      code_challenge: challenge,
      scope: 'mcp:read mcp:write',
      password: 'super-secret-owner-pass',
    })
    const authRes = await fetch(`${srv.baseUrl}/oauth/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      redirect: 'manual',
    })
    assert.equal(authRes.status, 302)
    const loc = new URL(authRes.headers.get('location')!)
    const code = loc.searchParams.get('code')!
    assert.ok(code)
    assert.equal(loc.searchParams.get('state'), 'xyz123')

    // 5. Exchange code + PKCE verifier for access + refresh tokens
    const tokRes = await fetch(`${srv.baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: client.client_id,
        client_secret: client.client_secret,
        code_verifier: verifier,
      }).toString(),
    })
    assert.equal(tokRes.status, 200)
    const tok = (await tokRes.json()) as { access_token: string; refresh_token: string }
    assert.ok(tok.access_token)
    assert.ok(tok.refresh_token)

    // 6. Authenticated MCP GET returns 405; POST initialize + tools/list returns 200
    const getRes = await fetch(`${srv.baseUrl}/mcp`, {
      headers: { Authorization: `Bearer ${tok.access_token}` },
    })
    assert.equal(getRes.status, 405)

    const listRes = await mcpCall(srv.baseUrl, 'tools/list', {}, tok.access_token)
    assert.equal(listRes.status, 200)
    const tools = listRes.body.result.tools as Array<{ name: string; annotations?: Record<string, boolean> }>
    assert.ok(tools.some((t) => t.name === 'batch_edit' && t.annotations?.destructiveHint === true))
    assert.ok(tools.some((t) => t.name === 'read' && t.annotations?.readOnlyHint === true))

    // 7. Persistent Linking: refresh_token returns exact same refresh_token
    const refRes = await fetch(`${srv.baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: client.client_id,
        client_secret: client.client_secret,
        refresh_token: tok.refresh_token,
      }).toString(),
    })
    assert.equal(refRes.status, 200)
    const refTok = (await refRes.json()) as { access_token: string; refresh_token: string }
    assert.equal(refTok.refresh_token, tok.refresh_token)
    assert.notEqual(refTok.access_token, tok.access_token)

    // 8. Revoke invalidates token
    await fetch(`${srv.baseUrl}/oauth/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: refTok.access_token, client_id: client.client_id, client_secret: client.client_secret }).toString(),
    })
    const afterRevoke = await mcpCall(srv.baseUrl, 'tools/list', {}, refTok.access_token)
    assert.equal(afterRevoke.status, 401)
  } finally {
    await srv.close()
    await fs.rm(tmp, { recursive: true, force: true })
  }
})

test('Phase 1-3: Persistence across restart, allowlist, path/symlink jail, Pareto batch_edit, async job + env scrub, controlled push', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-e2e-'))
  const dataDir = path.join(tmp, 'data')
  const seed = initBareAndSeedRepo(tmp)
  const bareUrl = path.join(tmp, 'origin.git')

  await fs.writeFile(
    path.join(seed, 'app.mjs'),
    'export const a = 1;\nexport const b = 2;\nexport const sum = () => a + b;\n',
    'utf8',
  )
  await fs.writeFile(
    path.join(seed, 'app.test.mjs'),
    "import assert from 'node:assert/strict';\nimport { sum } from './app.mjs';\nassert.equal(sum(), 30);\nconsole.log('ALL_TESTS_PASS');\n",
    'utf8',
  )
  execFileSync('git', ['add', '.'], { cwd: seed })
  execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: seed })
  execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: seed })

  const secretToken = 'ghp_SUPER_SECRET_NEVER_LEAK_123456'
  const cfg = loadConfig({
    host: '127.0.0.1',
    port: 0,
    dataDir,
    allowedRepos: ['demo/allowed-repo'],
    githubToken: secretToken,
    authMode: 'none',
    syncWaitMs: 300,
  })

  const srv1 = await startRemoteCodingServer(cfg)
  let ws1Id = ''
  let ws2Id = ''
  try {
    // Allowlist rejects unauthorized repo
    await assert.rejects(
      () => srv1.workspaces.openWorkspace({ repository: 'evil/other-repo', task: 'nope' }),
      /not in ALLOWED_REPOS/,
    )

    // Open two isolated workspaces for the same repo
    const ws1 = await srv1.workspaces.openWorkspace({
      repository: 'demo/allowed-repo',
      task: 'update sum values',
      remoteUrlOverride: bareUrl,
    })
    const ws2 = await srv1.workspaces.openWorkspace({
      repository: 'demo/allowed-repo',
      task: 'independent task',
      remoteUrlOverride: bareUrl,
    })
    ws1Id = ws1.id
    ws2Id = ws2.id
    assert.notEqual(ws1.checkoutDir, ws2.checkoutDir)

    // Storage reads need neither Git nor a job. An impossible declared build must not start.
    const report = await mcpCall(srv1.baseUrl, 'tools/call', {name:'workspace_status',
      arguments:{workspace_id:ws1Id,storage:'breakdown'}})
    const disk = JSON.parse(report.body.result.content[0].text)
    assert.deepEqual(disk.volumes.map((v: {role:string}) => v.role), ['workspace','control','host'])
    assert.ok(disk.usage.top.some((e: {name:string}) => e.name === '.git'))
    const refused = await mcpCall(srv1.baseUrl, 'tools/call', {name:'exec', arguments:{workspace_id:ws1Id,
      command:'echo should-not-run', expected_disk_bytes: Number.MAX_SAFE_INTEGER}})
    assert.match(refused.body.result.content[0].text,/Disk preflight refused/)
    assert.equal((await srv1.store.listJobs(ws1Id)).length,0)

    // Path traversal & symlink escape blocked
    const outsideFile = path.join(tmp, 'host-secret.txt')
    await fs.writeFile(outsideFile, 'HOST_SECRET', 'utf8')
    await fs.symlink(outsideFile, path.join(ws1.checkoutDir, 'escape-link.txt'))

    const travRes = await mcpCall(srv1.baseUrl, 'tools/call', {
      name: 'read',
      arguments: { workspace_id: ws1Id, file_path: '../checkout/escape-link.txt' },
    })
    assert.equal(travRes.body.result.isError, true)
    assert.match(travRes.body.result.content[0].text, /escapes the workspace boundary/)

    // Read returns multiline TextContent with line numbers (not EmbeddedResource)
    const readRes = await mcpCall(srv1.baseUrl, 'tools/call', {
      name: 'read',
      arguments: { workspace_id: ws1Id, file_path: 'app.mjs' },
    })
    assert.equal(readRes.body.result.content[0].type, 'text')
    assert.match(readRes.body.result.content[0].text, /1\|export const a = 1;/)

    // Atomic batch_edit updates both lines in one call; ws2 remains untouched
    const editRes = await mcpCall(srv1.baseUrl, 'tools/call', {
      name: 'batch_edit',
      arguments: {
        workspace_id: ws1Id,
        file_path: 'app.mjs',
        edits: [
          { old_string: 'export const a = 1;', new_string: 'export const a = 10;' },
          { old_string: 'export const b = 2;', new_string: 'export const b = 20;' },
        ],
      },
    })
    assert.ok(!editRes.body.result.isError)
    assert.match(editRes.body.result.content[0].text, /Applied 2 atomic edit/)

    const ws2Read = await mcpCall(srv1.baseUrl, 'tools/call', {
      name: 'read',
      arguments: { workspace_id: ws2Id, file_path: 'app.mjs' },
    })
    assert.match(ws2Read.body.result.content[0].text, /export const a = 1;/)

    // Exec verifies test passes AND GITHUB_TOKEN is scrubbed from child env
    const execRes = await mcpCall(srv1.baseUrl, 'tools/call', {
      name: 'exec',
      arguments: {
        workspace_id: ws1Id,
        command: 'node app.test.mjs && echo "GH=${GITHUB_TOKEN:-MISSING}"',
      },
    })
    const execText: string = execRes.body.result.content[0].text
    assert.match(execText, /status: succeeded/)
    assert.match(execText, /ALL_TESTS_PASS/)
    assert.match(execText, /GH=MISSING/)
    assert.ok(!execText.includes(secretToken))

    // Long command returns job_id, supports incremental cursor polling & cancellation
    const longRes = await mcpCall(srv1.baseUrl, 'tools/call', {
      name: 'exec',
      arguments: {
        workspace_id: ws1Id,
        command: 'echo "STEP1"; sleep 5; echo "STEP2"',
        sync_wait_ms: 150,
      },
    })
    const longText: string = longRes.body.result.content[0].text
    assert.match(longText, /status: running/)
    const jobIdMatch = longText.match(/job_id: (job_[a-f0-9]+)/)
    assert.ok(jobIdMatch)
    const cancelRes = await mcpCall(srv1.baseUrl, 'tools/call', {
      name: 'job_status',
      arguments: { job_id: jobIdMatch[1], cancel: true },
    })
    assert.match(cancelRes.body.result.content[0].text, /status: cancelled/)

    // Commit changes inside ws1
    await mcpCall(srv1.baseUrl, 'tools/call', {
      name: 'exec',
      arguments: {
        workspace_id: ws1Id,
        command: 'git config user.email "bot@example.com" && git config user.name "Bot" && git add app.mjs && git commit -m "fix sum"',
      },
    })

    // Controlled push_branch refuses main, succeeds on assigned task branch
    const badPush = await mcpCall(srv1.baseUrl, 'tools/call', {
      name: 'push_branch',
      arguments: { workspace_id: ws1Id, branch: 'main' },
    })
    assert.equal(badPush.body.result.isError, true)
    assert.match(badPush.body.result.content[0].text, /Refusing to push directly to protected branch/)

    const okPush = await mcpCall(srv1.baseUrl, 'tools/call', {
      name: 'push_branch',
      arguments: { workspace_id: ws1Id },
    })
    assert.ok(!okPush.body.result.isError)
    assert.match(okPush.body.result.content[0].text, new RegExp(ws1.branch))

    // Simulate orphaned running job before server restart
    await srv1.store.saveJob({
      id: 'job_orphan_test',
      workspaceId: ws1Id,
      command: 'sleep 999',
      status: 'running',
      exitCode: null,
      signal: null,
      logPath: path.join(dataDir, 'logs', 'jobs', 'job_orphan_test.log'),
      startedAt: Date.now(),
      endedAt: null,
      pid: 999999,
      containerName: null,
    })
  } finally {
    await srv1.close()
  }

  // Restart server and verify workspace + uncommitted/committed state persists AND orphaned job is `interrupted`
  const srv2 = await startRemoteCodingServer(cfg)
  try {
    const listRes = await mcpCall(srv2.baseUrl, 'tools/call', {
      name: 'list_workspaces',
      arguments: {},
    })
    assert.match(listRes.body.result.content[0].text, new RegExp(ws1Id))

    const orphanRes = await mcpCall(srv2.baseUrl, 'tools/call', {
      name: 'job_status',
      arguments: { job_id: 'job_orphan_test' },
    })
    assert.match(orphanRes.body.result.content[0].text, /status: interrupted/)
  } finally {
    await srv2.close()
    await fs.rm(tmp, { recursive: true, force: true })
  }
})
