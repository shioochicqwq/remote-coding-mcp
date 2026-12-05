#!/usr/bin/env node
// Operator-only smoke. Use a synthetic OAuth client and fixture, never existing user files.
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'

const [base, credentialFile, workspaceId, workerUid, controlDir, keyFile] = process.argv.slice(2)
const client = JSON.parse(await readFile(credentialFile, 'utf8'))
const verifier = randomBytes(32).toString('base64url')
const challenge = createHash('sha256').update(verifier).digest('base64url')
const query = new URLSearchParams({ client_id: client.client_id, redirect_uri: client.redirect_uri,
  response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256' })
const authorization = await fetch(`${base}/oauth/authorize?${query}`, { redirect: 'manual', signal: AbortSignal.timeout(10000) })
assert.equal(authorization.status, 302, 'OAuth authorize')
await authorization.body?.cancel()
const code = new URL(authorization.headers.get('location')).searchParams.get('code')
const tokenResponse = await fetch(`${base}/oauth/token`, { method: 'POST', signal: AbortSignal.timeout(10000), body: new URLSearchParams({
  grant_type: 'authorization_code', code, code_verifier: verifier, client_id: client.client_id,
  client_secret: client.client_secret, redirect_uri: client.redirect_uri,
}) })
assert.equal(tokenResponse.status, 200, 'OAuth exchange')
const { access_token: token } = await tokenResponse.json()
let id = 0
async function rpc(method, params, endpoint = '/mcp') {
  const response = await fetch(base + endpoint, { method: 'POST', signal: AbortSignal.timeout(20000), headers: {
    Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
  }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) })
  assert.equal(response.status, 200, `${endpoint} ${method}`)
  const { result } = await response.json()
  assert.ok(result, `${endpoint} ${method} returns a result`)
  return result
}
async function tool(name, args = {}) {
  const result = await rpc('tools/call', { name, arguments: args })
  assert.ok(!result.isError, `tool ${name} completed`)
  return result.content[0].text
}
for (const route of ['/mcp', '/mcp/pi', '/mcp/codex', '/mcp/dsh']) {
  const result = await rpc('tools/list', {}, route)
  assert.ok(result.tools.some(tool => tool.name === 'agent_submit'), `${route} includes delegation`)
}
const caps = JSON.parse(await tool('agent_capabilities'))
assert.equal(caps.isolation, 'rcm_full_access_worker')
assert.equal(caps.harnesses[0]?.id, 'dsh')
console.log('OAuth and all four runtime tool catalogs passed')
if (workspaceId) {
  assert.match(workspaceId, /^ws_[a-f0-9]{24}$/)
  assert.match(workerUid, /^\d+$/)
  assert.match(controlDir, /^\/[a-zA-Z0-9/._-]+$/)
  assert.match(keyFile, /^\/[a-zA-Z0-9/._-]+$/)
  const local = await tool('exec', { workspace_id: workspaceId, sync_wait_ms: 4000,
    command: `echo uid=$(id -u); test -r /etc/os-release && echo os-release-ok; test ! -r '${controlDir}' && echo control-denied; test ! -r '${keyFile}' && echo key-denied; test "$(id -u)" = ${workerUid} && printf 'worker-boundary-ok\n'` })
  assert.match(local, /exit_code: 0/, local)
  assert.match(local, new RegExp('uid=' + workerUid), local)
  assert.match(local, /control-denied/, local)
  assert.match(local, /key-denied/, local)
  assert.match(local, /worker-boundary-ok/, local)
  const note = await tool('read', { workspace_id: workspaceId, file_path: 'note.txt' })
  assert.match(note, /fixture/)
  const task = JSON.parse(await tool('agent_submit', {
    workspace_id: workspaceId, timeout_ms: 240000, client_request_id: 'coexist-smoke-' + randomBytes(12).toString('hex'),
    prompt: 'Read note.txt, change its only line to exactly worker-coexist-verified, and use grep -qx worker-coexist-verified note.txt to verify it. Report the test. Do not publish.',
  }))
  let cursor = 0
  const end = Date.now() + 260000
  for (;;) {
    const status = JSON.parse(await tool('agent_status', { task_id: task.task_id, cursor, wait_ms: 3000 }))
    cursor = status.next_cursor
    if (!['queued','running'].includes(status.status)) {
      assert.equal(status.status, 'completed', `agent ${status.status}: ${status.failure ?? 'no failure detail'}`)
      assert.equal(status.exit_code, 0)
      break
    }
    assert.ok(Date.now() < end, 'agent settled within test budget')
  }
  const checked = await tool('exec', { workspace_id: workspaceId, sync_wait_ms: 2500, command: 'grep -qx worker-coexist-verified note.txt' })
  assert.match(checked, /exit_code: 0/)
  console.log('Separate ordinary exec UID, denied credential paths, Full Access DSH and independent verification passed')
}
