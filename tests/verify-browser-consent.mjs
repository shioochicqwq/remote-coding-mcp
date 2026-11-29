// Optional Chromium smoke test using only isolated loopback servers and disposable credentials.
// Run npm run build, then CHROME_PATH=<existing Chromium> node tests/verify-browser-consent.mjs.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../dist/src/config.js'
import { startRemoteCodingServer } from '../dist/src/server.js'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-browser-'))
const callback = http.createServer((req, res) => {
  const uri = new URL(req.url, 'http://localhost')
  res.end(uri.searchParams.has('code') && uri.searchParams.get('state') === 'browser-check'
    ? 'Callback received' : 'Missing callback data')
})
let app
let chromium
try {
  await new Promise(resolve => callback.listen(0, '127.0.0.1', resolve))
  const password = crypto.randomBytes(32).toString('base64url')
  const config = loadConfig({ host: '127.0.0.1', port: 0, dataDir: root, authMode: 'oauth21',
    deploymentProfile: 'preview', allowedRepos: [], githubToken: '', oauthAdminPassword: password,
    allowProtectedBranchPush: false, publicBaseUrl: 'http://127.0.0.1:3100' })
  const initial = await startRemoteCodingServer(config)
  const { port, baseUrl: origin } = initial
  await initial.close()
  app = await startRemoteCodingServer({ ...config, port, publicBaseUrl: origin })
  const callbackUri = `http://127.0.0.1:${callback.address().port}/callback`
  const enrollment = await fetch(`${origin}/oauth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [callbackUri] }),
  })
  assert.equal(enrollment.status, 201)
  const { client_id } = await enrollment.json()
  const auth = new URLSearchParams({ client_id, redirect_uri: callbackUri, response_type: 'code',
    state: 'browser-check', code_challenge_method: 'S256',
    code_challenge: crypto.createHash('sha256').update(crypto.randomBytes(32)).digest('base64url') })

  chromium = spawn(process.env.CHROME_PATH || 'chromium', ['--headless', '--disable-background-networking',
    '--disable-component-update', '--no-first-run', '--no-default-browser-check', '--remote-debugging-pipe',
    `--user-data-dir=${root}/chromium`, 'about:blank'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] })
  const pending = new Map()
  const logs = []
  let id = 0
  let buffer = ''
  chromium.on('error', err => {
    for (const completion of pending.values()) completion.reject(err)
  })
  chromium.stdio[3].on('error', () => {})
  chromium.stdio[4].on('data', chunk => {
    buffer += chunk
    for (let i; (i = buffer.indexOf('\0')) >= 0;) {
      const msg = JSON.parse(buffer.slice(0, i))
      buffer = buffer.slice(i + 1)
      if (msg.id) {
        const completion = pending.get(msg.id)
        if (msg.error) completion?.reject(new Error(msg.error.message))
        else completion?.resolve(msg.result)
      } else if (msg.method === 'Log.entryAdded') logs.push(msg.params.entry.text)
    }
  })
  function call(method, params = {}, sessionId) {
    const requestId = ++id
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(requestId)
        reject(new Error(`Browser timeout: ${method}`))
      }, 4000)
      function settle(end, value) {
        clearTimeout(timer)
        pending.delete(requestId)
        end(value)
      }
      pending.set(requestId, { resolve: value => settle(resolve, value), reject: error => settle(reject, error) })
      chromium.stdio[3].write(JSON.stringify({ id: requestId, method, params, sessionId }) + '\0')
    })
  }
  const { targetInfos } = await call('Target.getTargets')
  const { sessionId } = await call('Target.attachToTarget', { targetId: targetInfos.find(t => t.type === 'page').targetId, flatten: true })
  await call('Log.enable', {}, sessionId)
  await call('Page.navigate', { url: `${origin}/oauth/authorize?${auth}` }, sessionId)
  const expression = `(() => {
    const form = document.querySelector('form');
    if (form && !window.__submitted) {
      window.__submitted = true;
      form.elements.password.value = ${JSON.stringify(password)};
      form.requestSubmit();
      return 'SUBMITTED';
    }
    return document.body?.innerText.includes('Callback received') ? 'CALLBACK' : 'WAIT';
  })()`
  let submitted = false
  let reached = false
  for (let i = 0; i < 40; i++) {
    const reply = await call('Runtime.evaluate', { expression, returnByValue: true }, sessionId).catch(() => null)
    if (reply?.result?.value === 'SUBMITTED') submitted = true
    if (reply?.result?.value === 'CALLBACK') {
      reached = true
      break
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  const cspBlock = logs.some(log => log.includes('form-action'))
  console.log(JSON.stringify({ submitted, reached, cspBlock }))
  assert.equal(submitted, true, 'The consent form was not submitted')
  assert.equal(reached, true, 'The cross-origin OAuth callback was not reached')
  assert.equal(cspBlock, false, 'CSP blocked the registered callback')
} finally {
  if (chromium && chromium.exitCode === null && chromium.signalCode === null) {
    const ended = new Promise(resolve => chromium.once('exit', resolve))
    chromium.kill()
    await Promise.race([ended, new Promise(resolve => setTimeout(resolve, 500))])
  }
  await app?.close()
  if (callback.listening) await new Promise(resolve => callback.close(resolve))
  await fs.rm(root, { recursive: true, force: true })
}
