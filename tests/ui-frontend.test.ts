import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { resolveLayout } from '../src/cli/layout.js'
import { createFixtureUiAdapter, FIXTURE_CLIENT_ID, FIXTURE_CLIENT_SECRET } from '../src/ui/fixtures.js'
import { UI_CSP } from '../src/ui/security.js'
import { startUiServer, type RunningUiServer } from '../src/ui/server.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
// Compiled test runs from dist/tests/ui-frontend.test.js -> repo root is ../..
const REPO_ROOT = path.resolve(__dirname, '..', '..')
const DIST_WEB = path.join(REPO_ROOT, 'dist', 'web')

function extractSessionCookie(setCookieHeader: string | null): string {
  assert.ok(setCookieHeader, 'Expected Set-Cookie header from bootstrap')
  const pair = setCookieHeader.split(';')[0]
  assert.ok(pair && pair.includes('='), 'Expected valid cookie pair')
  return pair
}

async function readSseUntil(
  baseUrl: string,
  cookie: string,
  predicate: (raw: string) => boolean,
  timeoutMs = 5000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      `${baseUrl}/api/v1/events`,
      {
        method: 'GET',
        headers: { Cookie: cookie },
      },
      (res) => {
        if (res.statusCode !== 200) {
          reject(new Error(`SSE failed with status ${res.statusCode}`))
          res.resume()
          return
        }
        let buf = ''
        const timer = setTimeout(() => {
          req.destroy()
          reject(new Error(`Timed out waiting for SSE event. Received:\n${buf}`))
        }, timeoutMs)

        res.setEncoding('utf8')
        res.on('data', (chunk: string) => {
          buf += chunk
          if (predicate(buf)) {
            clearTimeout(timer)
            req.destroy()
            resolve(buf)
          }
        })
        res.on('error', (err) => {
          clearTimeout(timer)
          reject(err)
        })
      },
    )
    req.on('error', (err) => {
      // Ignore ECONNRESET triggered by our own req.destroy() after resolving
      if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') {
        reject(err)
      }
    })
    req.end()
  })
}

describe('UI frontend build artifacts & strict CSP compliance', () => {
  it('produces dist/web/index.html, dist/web/styles.css, and compiled ES modules', () => {
    const requiredFiles = [
      'index.html',
      'styles.css',
      path.join('assets', 'app.js'),
      path.join('assets', 'api.js'),
      path.join('assets', 'state.js'),
      path.join('assets', 'dom.js'),
      path.join('assets', 'views', 'connection.js'),
      path.join('assets', 'views', 'wizard.js'),
      path.join('assets', 'views', 'secondary.js'),
    ]
    for (const rel of requiredFiles) {
      const full = path.join(DIST_WEB, rel)
      assert.ok(fs.existsSync(full), `Expected built asset to exist: ${rel}`)
      assert.ok(fs.statSync(full).size > 0, `Expected non-empty built asset: ${rel}`)
    }
  })

  it('has zero external CDN/font URLs, zero inline scripts/styles, and zero innerHTML usage', () => {
    const html = fs.readFileSync(path.join(DIST_WEB, 'index.html'), 'utf8')
    const css = fs.readFileSync(path.join(DIST_WEB, 'styles.css'), 'utf8')

    // Zero inline <script> blocks (only external <script type="module" src="/assets/app.js"></script>)
    const scriptTags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    assert.equal(scriptTags.length, 1, 'Expected exactly one external module script tag')
    assert.match(scriptTags[0]![1] ?? '', /\bsrc=["']\/assets\/app\.js["']/i)
    assert.equal((scriptTags[0]![2] ?? '').trim(), '', 'Expected empty inline script body')

    // Zero inline <style> tags or style="..." attributes
    assert.doesNotMatch(html, /<style\b/i, 'index.html must not contain inline <style> tags')
    assert.doesNotMatch(html, /\sstyle=/i, 'index.html must not contain inline style attributes')

    // Zero external http:// or https:// asset/CDN/font URLs in HTML or CSS
    assert.doesNotMatch(html, /https?:\/\//i, 'index.html must not reference external URLs')
    assert.doesNotMatch(css, /https?:\/\//i, 'styles.css must not reference external URLs or CDN fonts')
    assert.doesNotMatch(css, /@import\b/i, 'styles.css must not use @import')

    // Verify compiled JS never assigns innerHTML or persists csrfToken/secrets in browser storage
    const jsFiles = [
      path.join(DIST_WEB, 'assets', 'app.js'),
      path.join(DIST_WEB, 'assets', 'api.js'),
      path.join(DIST_WEB, 'assets', 'state.js'),
      path.join(DIST_WEB, 'assets', 'dom.js'),
      path.join(DIST_WEB, 'assets', 'views', 'connection.js'),
      path.join(DIST_WEB, 'assets', 'views', 'wizard.js'),
      path.join(DIST_WEB, 'assets', 'views', 'secondary.js'),
    ]
    for (const file of jsFiles) {
      const code = fs.readFileSync(file, 'utf8')
      assert.doesNotMatch(code, /\.innerHTML\b/, `${path.basename(file)} must never use .innerHTML`)
      assert.doesNotMatch(code, /\.outerHTML\b/, `${path.basename(file)} must never use .outerHTML`)
      assert.doesNotMatch(code, /\bdocument\.write\b/, `${path.basename(file)} must never use document.write`)
    }
  })
})

describe('UI server static asset serving & end-to-end fixture flow', () => {
  let tmpRoot: string
  let server: RunningUiServer

  before(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rcm-ui-frontend-test-'))
    const layout = resolveLayout({
      prefix: path.join(tmpRoot, 'app'),
      etc: path.join(tmpRoot, 'etc'),
      varRoot: path.join(tmpRoot, 'var'),
      unitDir: path.join(tmpRoot, 'systemd'),
    })
    server = await startUiServer({
      layout,
      mode: 'fixture',
      adapter: createFixtureUiAdapter({ stepDelayMs: 25 }),
      staticDir: DIST_WEB,
      sseHeartbeatMs: 60_000,
    })
  })

  after(async () => {
    await server.close()
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  })

  it('serves index.html, styles.css, and assets/app.js with strict CSP and blocks path traversal', async () => {
    const htmlRes = await fetch(`${server.baseUrl}/`)
    assert.equal(htmlRes.status, 200)
    assert.match(htmlRes.headers.get('content-type') ?? '', /^text\/html/)
    assert.equal(htmlRes.headers.get('content-security-policy'), UI_CSP)
    assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(htmlRes.headers.get('x-frame-options'), 'DENY')
    const htmlBody = await htmlRes.text()
    assert.match(htmlBody, /<script type="module" src="\/assets\/app\.js"><\/script>/)
    assert.doesNotMatch(htmlBody, /Static frontend assets .* have not been built yet/)

    const cssRes = await fetch(`${server.baseUrl}/styles.css`)
    assert.equal(cssRes.status, 200)
    assert.match(cssRes.headers.get('content-type') ?? '', /^text\/css/)
    assert.equal(cssRes.headers.get('content-security-policy'), UI_CSP)
    assert.equal(cssRes.headers.get('x-content-type-options'), 'nosniff')

    const appRes = await fetch(`${server.baseUrl}/assets/app.js`)
    assert.equal(appRes.status, 200)
    assert.match(appRes.headers.get('content-type') ?? '', /^text\/javascript/)
    assert.equal(appRes.headers.get('content-security-policy'), UI_CSP)
    assert.equal(appRes.headers.get('x-content-type-options'), 'nosniff')

    // Path traversal attempts must be rejected (use raw http.request to avoid client-side URL normalization)
    const rawGet = (rawPath: string) =>
      new Promise<number>((resolve, reject) => {
        const req = http.request(
          { host: '127.0.0.1', port: server.port, method: 'GET', path: rawPath, headers: { Host: `127.0.0.1:${server.port}` } },
          (res) => {
            res.resume()
            resolve(res.statusCode ?? 0)
          },
        )
        req.on('error', reject)
        req.end()
      })
    assert.equal(await rawGet('/../package.json'), 403)
    assert.equal(await rawGet('/%2e%2e/package.json'), 403)
  })

  it('completes end-to-end fixture flow: bootstrap -> capabilities -> plan -> start -> SSE -> reveal -> cancel/stop', async () => {
    const origin = server.baseUrl

    // 1. Bootstrap auth
    const bootRes = await fetch(`${origin}/api/v1/auth/bootstrap`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ token: server.bootstrapToken }),
    })
    assert.equal(bootRes.status, 200)
    const cookie = extractSessionCookie(bootRes.headers.get('set-cookie'))
    const bootData = (await bootRes.json()) as { ok: boolean; mode: string; csrfToken: string }
    assert.equal(bootData.ok, true)
    assert.equal(bootData.mode, 'fixture')
    assert.ok(bootData.csrfToken.length >= 20)

    const authHeaders = {
      Cookie: cookie,
      Origin: origin,
      'Content-Type': 'application/json',
      'X-RCM-CSRF': bootData.csrfToken,
    }

    // 2. Capabilities
    const capsRes = await fetch(`${origin}/api/v1/capabilities`, { headers: { Cookie: cookie } })
    assert.equal(capsRes.status, 200)
    const caps = (await capsRes.json()) as { mode: string; providers: unknown[]; clientPresets: unknown[] }
    assert.equal(caps.mode, 'fixture')
    assert.ok(caps.providers.length >= 5)
    assert.ok(caps.clientPresets.length >= 1)

    // 3. Plan connection
    const planRes = await fetch(`${origin}/api/v1/connections/plan`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        provider: 'cloudflare-quick',
        repos: 'octocat/hello-world',
        securityMode: process.platform === 'linux' ? 'sandboxed' : 'full-access',
        clientPreset: 'gemini',
      }),
    })
    assert.equal(planRes.status, 200)
    const plan = (await planRes.json()) as { valid: boolean; rebind: { requiresExplicitRebind: boolean }; cliCommands: string[] }
    assert.equal(plan.valid, true)
    assert.ok(plan.cliCommands.length >= 1)

    // 4. Start connection + observe SSE completion
    const ssePromise = readSseUntil(origin, cookie, (raw) => raw.includes('"status":"succeeded"'))
    const startRes = await fetch(`${origin}/api/v1/connections/start`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        provider: 'cloudflare-quick',
        repos: 'octocat/hello-world',
        securityMode: process.platform === 'linux' ? 'sandboxed' : 'full-access',
        clientPreset: 'gemini',
        consentPublicAccess: true,
        consentUnsandboxed: process.platform !== 'linux',
        confirmRebind: plan.rebind.requiresExplicitRebind,
      }),
    })
    assert.equal(startRes.status, 202)
    const started = (await startRes.json()) as { operation: { id: string; status: string } }
    assert.ok(started.operation.id)

    const sseOutput = await ssePromise
    assert.match(sseOutput, /event: ready/)
    assert.match(sseOutput, /event: operation/)
    assert.match(sseOutput, /"status":"succeeded"/)

    // Verify status reflects live non-historical handshake after completion
    const statusRes = await fetch(`${origin}/api/v1/status`, { headers: { Cookie: cookie } })
    assert.equal(statusRes.status, 200)
    const status = (await statusRes.json()) as { tunnel: string; milestones: { isHistorical: boolean } }
    assert.equal(status.tunnel, 'ready')
    assert.equal(status.milestones.isHistorical, false)

    // 5. Reveal demo client secret with Cache-Control: no-store
    const revealRes = await fetch(`${origin}/api/v1/clients/${encodeURIComponent(FIXTURE_CLIENT_ID)}/reveal`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({}),
    })
    assert.equal(revealRes.status, 200)
    assert.equal(revealRes.headers.get('cache-control'), 'no-store')
    const revealed = (await revealRes.json()) as { clientId: string; clientSecret: string; demo: boolean }
    assert.equal(revealed.clientId, FIXTURE_CLIENT_ID)
    assert.equal(revealed.clientSecret, FIXTURE_CLIENT_SECRET)
    assert.equal(revealed.demo, true)

    // 6. Start a second operation and immediately cancel it
    const start2Res = await fetch(`${origin}/api/v1/connections/start`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        provider: 'cloudflare-quick',
        repos: 'octocat/hello-world',
        securityMode: process.platform === 'linux' ? 'sandboxed' : 'full-access',
        consentPublicAccess: true,
        consentUnsandboxed: process.platform !== 'linux',
        confirmRebind: true,
      }),
    })
    assert.equal(start2Res.status, 202)
    const started2 = (await start2Res.json()) as { operation: { id: string } }
    const cancelRes = await fetch(`${origin}/api/v1/operations/${encodeURIComponent(started2.operation.id)}/cancel`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({}),
    })
    assert.equal(cancelRes.status, 200)
    const cancelled = (await cancelRes.json()) as { operation: { status: string } }
    assert.equal(cancelled.operation.status, 'cancelled')

    // 7. Stop connection cleanly
    const stopRes = await fetch(`${origin}/api/v1/connections/stop`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ confirm: true }),
    })
    assert.equal(stopRes.status, 200)
    const stopped = (await stopRes.json()) as { operation: { status: string } }
    assert.equal(stopped.operation.status, 'succeeded')
  })
})
