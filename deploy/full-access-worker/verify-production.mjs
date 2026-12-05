#!/usr/bin/env node
// Read-only production verification for the coexistence rollout. It never runs
// user commands or model turns; it checks auth, catalogs and declared isolation.
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'

const [base, credentialFile, expectedVersion, expectedCommit] = process.argv.slice(2)
if (!/^https?:\/\/[^/]+$/.test(base ?? '')) throw new Error('Public origin required.')
const client = JSON.parse(await readFile(credentialFile, 'utf8'))
const verifier = randomBytes(32).toString('base64url')
const challenge = createHash('sha256').update(verifier).digest('base64url')
const query = new URLSearchParams({ client_id: client.client_id, redirect_uri: client.redirect_uri, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256' })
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
const health = await (await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(8000) })).json()
assert.equal(health.version, expectedVersion, 'version')
if (expectedCommit) assert.equal(health.source_commit, expectedCommit, 'source commit')
assert.equal(health.exec_backend, 'local')
assert.equal(health.full_access_worker_identity, 'separate')
assert.equal(health.agent_delegation?.isolation, 'full-access')
assert.deepEqual([...health.enabled_runtime_providers].sort(), ['codex', 'dsh', 'native', 'pi'])
for (const route of ['/mcp', '/mcp/pi', '/mcp/codex', '/mcp/dsh']) {
  const result = await rpc('tools/list', {}, route)
  const names = result.tools.map(tool => tool.name)
  // Every catalog carries the delegation tools; only the native catalog has exec.
  assert.ok(names.includes('agent_submit'), `${route} has agent_submit`)
  if (route === '/mcp') assert.ok(names.includes('exec'), '/mcp has exec')
  assert.ok(!names.includes('call_model'), `${route} must not expose the retired inference tool`)
}
const caps = JSON.parse((await rpc('tools/call', { name: 'agent_capabilities', arguments: {} })).content[0].text)
assert.equal(caps.isolation, 'rcm_full_access_worker')
assert.equal(caps.harnesses[0]?.id, 'dsh')
assert.equal(caps.interactive_approval, false)
console.log('Production verification passed:', JSON.stringify({ version: health.version, providers: health.enabled_runtime_providers, models: caps.harnesses[0].models }))
