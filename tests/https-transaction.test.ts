import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { applyConfigSection } from '../src/cli/config-cmd.js'
import { layoutFromFlags } from '../src/cli/flags.js'
import { applyConfigureHttpsStep, runConfigureHttpsStep } from '../src/cli/https-setup.js'
import { readEnvFile } from '../src/cli/layout.js'
import { renderCaddyConfig } from '../src/cli/proxy.js'
import type { Output, PromptChoice, RunResult } from '../src/cli/util.js'

const previousIssuer = 'https://old.example.test'
const requestedIssuer = 'https://new.example.test'
const originalEnv = `# keep this comment\nPUBLIC_BASE_URL=${previousIssuer}\nPORT=39199\nCUSTOM_SETTING=keep\n`
const ok: RunResult = { code: 0, stdout: '', stderr: '', timedOut: false }
const failed: RunResult = { ...ok, code: 1, stderr: 'simulated proxy error' }

function fixture(t: TestContext) {
  const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'rcm-https-test-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const layout = layoutFromFlags({ prefix: path.join(base, 'opt'), etc: path.join(base, 'etc'), var: path.join(base, 'var') })
  const importDir = path.join(base, 'caddy', 'conf.d')
  const caddyfilePath = path.join(base, 'caddy', 'Caddyfile')
  const target = path.join(importDir, 'remote-coding-mcp.caddy')
  const originalCaddyfile = 'import conf.d/*.caddy\n'
  fs.mkdirSync(layout.etc, { mode: 0o700 })
  fs.mkdirSync(importDir, { recursive: true, mode: 0o755 })
  fs.writeFileSync(layout.envFile, originalEnv, { mode: 0o600 })
  fs.writeFileSync(caddyfilePath, originalCaddyfile, { mode: 0o644 })
  const lines: string[] = []
  const output: Output = {
    json: false,
    line(text = '') { lines.push(text) },
    note(text) { lines.push(text) },
    warn(text) { lines.push(text) },
    error(text) { lines.push(text) },
    jsonOut() {},
  }
  return {
    base, layout, importDir, caddyfilePath, target, originalCaddyfile, lines, output,
    isDarwin: false, whichFn: (cmd: string) => cmd === 'caddy' ? '/fake/caddy' : null,
  }
}

function prompt(method: 'caddy' | 'cloudflared', confirmed: boolean) {
  return {
    async ask() { return 'new.example.test' },
    async askSecret() { return assert.fail('Unexpected secret prompt') },
    async askYesNo() { return confirmed },
    async choose<T extends string>(_prompt: string, choices: readonly PromptChoice<T>[]): Promise<T> {
      return choices.find((choice) => choice.value === method)!.value
    },
  }
}

const unexpectedRun = async (): Promise<RunResult> => assert.fail('Unexpected proxy command')
const unexpectedVerify = async () => assert.fail('Unexpected endpoint verification')

test('HTTPS collection defers the requested Caddy change; successful apply publishes and validates it', async (t) => {
  const f = fixture(t)
  const commands: string[] = []
  const plan = await runConfigureHttpsStep({
    ...f, port: 39199, prompter: prompt('caddy', true),
    runFn: async (_cmd, args) => {
      commands.push(args[0]!)
      assert.equal(fs.readFileSync(f.target, 'utf8'), renderCaddyConfig('new.example.test', 39199))
      assert.deepEqual(fs.readdirSync(f.importDir), [path.basename(f.target)])
      return ok
    },
  })
  assert.equal(plan.publicUrl, requestedIssuer)
  assert.deepEqual(fs.readdirSync(f.importDir), [])
  assert.deepEqual(commands, [])
  assert.equal(fs.readFileSync(f.layout.envFile, 'utf8'), originalEnv)
  const result = await applyConfigureHttpsStep(plan, f)
  assert.equal(result.status, 'applied')
  assert.equal(result.snippetPath, f.target)
  assert.deepEqual(commands, ['validate', 'reload'])
  assert.equal(fs.readFileSync(f.caddyfilePath, 'utf8'), f.originalCaddyfile)
})

test('HTTPS recovery restores and reloads the prior Caddy snippet if backend origin activation fails', async (t) => {
  const f = fixture(t)
  const previous = renderCaddyConfig('old.example.test', 39199)
  fs.writeFileSync(f.target, previous, { mode: 0o640 })
  const commands: string[] = []
  const plan = await runConfigureHttpsStep({
    ...f, port: 39199, prompter: prompt('caddy', true),
    runFn: async (_cmd, args) => {
      commands.push(args[0]!)
      assert.equal(fs.readFileSync(f.target, 'utf8'), commands.length === 3 ? previous : renderCaddyConfig('new.example.test', 39199))
      return ok
    },
  })
  const result = await applyConfigureHttpsStep(plan, {
    output: f.output,
    async activateOrigin(origin) {
      assert.equal(origin, requestedIssuer)
      throw new Error('simulated backend activation failure')
    },
  })
  assert.equal(result.status, 'failed')
  assert.match(result.status === 'failed' ? result.error : '', /backend activation failure.*Reverted the Caddy snippet/)
  assert.deepEqual(commands, ['validate', 'reload', 'reload'])
  assert.equal(fs.readFileSync(f.target, 'utf8'), previous)
  assert.equal(fs.statSync(f.target).mode & 0o777, 0o640)
})

test('HTTPS collection does not write a Cloudflare template before apply', async (t) => {
  const f = fixture(t)
  const template = path.join(f.layout.etc, 'cloudflared-remote-coding-mcp.yml')
  const plan = await runConfigureHttpsStep({
    ...f, port: 39199, prompter: prompt('cloudflared', true), runFn: unexpectedRun,
  })
  assert.equal(fs.existsSync(template), false)
  const result = await applyConfigureHttpsStep(plan, f)
  assert.equal(result.status, 'manual')
  assert.equal(result.snippetPath, template)
  assert.match(fs.readFileSync(template, 'utf8'), /hostname: new\.example\.test/)
})

test('config endpoint reports validation failure, removes the new snippet, and preserves the issuer', async (t) => {
  const f = fixture(t)
  const commands: string[] = []
  await assert.rejects(() => applyConfigSection('endpoint', {
    ...f, prompter: prompt('caddy', true), verifyPublicEndpointFn: unexpectedVerify,
    runFn: async (_cmd, args) => {
      commands.push(args[0]!)
      assert.equal(args[0], 'validate')
      return failed
    },
  }), /caddy validate failed.*Reverted the Caddy snippet.*not reloaded/i)
  assert.deepEqual(commands, ['validate'])
  assert.deepEqual(fs.readdirSync(f.importDir), [])
  assert.equal(fs.readFileSync(f.caddyfilePath, 'utf8'), f.originalCaddyfile)
  assert.equal(fs.readFileSync(f.layout.envFile, 'utf8'), originalEnv)
})

test('config endpoint restores the prior snippet and issuer when Caddy reload fails', async (t) => {
  const f = fixture(t)
  const previous = Buffer.from(renderCaddyConfig('old.example.test', 39199))
  fs.writeFileSync(f.target, previous, { mode: 0o640 })
  const before = fs.statSync(f.target)
  const commands: string[] = []
  await assert.rejects(() => applyConfigSection('endpoint', {
    ...f, prompter: prompt('caddy', true), verifyPublicEndpointFn: unexpectedVerify,
    runFn: async (_cmd, args) => {
      commands.push(args[0]!)
      if (commands.length === 1) return ok
      if (commands.length === 2) {
        assert.match(fs.readFileSync(f.target, 'utf8'), /new\.example\.test/)
        return failed
      }
      assert.deepEqual(fs.readFileSync(f.target), previous)
      throw new Error('simulated rollback reload exception')
    },
  }), /Caddy reload failed.*Reverted the Caddy snippet on disk.*restoring the running configuration could not be confirmed/i)
  assert.deepEqual(commands, ['validate', 'reload', 'reload'])
  assert.deepEqual(fs.readFileSync(f.target), previous)
  assert.deepEqual(fs.readdirSync(f.importDir), [path.basename(f.target)])
  assert.equal(fs.readFileSync(f.layout.envFile, 'utf8'), originalEnv)
  const after = fs.statSync(f.target)
  assert.deepEqual([after.uid, after.gid, after.mode], [before.uid, before.gid, before.mode])
})

test('config endpoint refuses to overwrite an operator-managed Caddy snippet', async (t) => {
  const f = fixture(t)
  const operatorSnippet = '# local policy\nold.example.test {\n    respond "ok"\n}\n'
  fs.writeFileSync(f.target, operatorSnippet, { mode: 0o644 })
  await assert.rejects(() => applyConfigSection('endpoint', {
    ...f, prompter: prompt('caddy', true), runFn: unexpectedRun, verifyPublicEndpointFn: unexpectedVerify,
  }), /Refusing to replace a file not managed by rcm/)
  assert.equal(fs.readFileSync(f.target, 'utf8'), operatorSnippet)
  assert.equal(fs.readFileSync(f.layout.envFile, 'utf8'), originalEnv)
})

test('config endpoint changes a manual issuer only after explicit confirmation', async (t) => {
  const f = fixture(t)
  const options = { ...f, runFn: unexpectedRun, verifyPublicEndpointFn: unexpectedVerify }
  const cancelled = await applyConfigSection('endpoint', { ...options, prompter: prompt('caddy', false) })
  assert.equal(cancelled.changed, false)
  assert.equal(fs.readFileSync(f.layout.envFile, 'utf8'), originalEnv)
  let confirmations = 0
  const result = await applyConfigSection('endpoint', {
    ...options,
    prompter: { ...prompt('caddy', false), async askYesNo() { return ++confirmations === 2 } },
    verifyPublicEndpointFn: async (origin) => ({
      origin, ok: false, reachable: false, tlsValid: null, health: null, checks: [],
      summary: 'Proxy not configured yet', nextSteps: [],
    }),
  })
  assert.equal(confirmations, 2)
  assert.equal(result.changed, true)
  assert.deepEqual(readEnvFile(f.layout.envFile), { PUBLIC_BASE_URL: requestedIssuer, PORT: '39199', CUSTOM_SETTING: 'keep' })
  assert.deepEqual(fs.readdirSync(f.importDir), [])
  assert.ok(f.lines.some((line) => line.includes('proxy configuration is manual')))
})

test('config runtime switches default without dropping explicit providers or the previous default path', async (t) => {
  const f = fixture(t)
  const oldPath = path.join(f.base, 'old-pi-sdk')
  const codexPath = path.join(f.base, 'new-codex.mjs')
  fs.chmodSync(f.base, 0o755) // The test launcher must be traversable by the service identity.
  fs.writeFileSync(codexPath, '// Inspected as a regular file; never executed.\n')
  fs.writeFileSync(f.layout.envFile, originalEnv + [
    'DEPLOYMENT_PROFILE=isolated', 'EXEC_BACKEND=local', 'ALLOW_UNSANDBOXED_EXEC=1',
    'RUNTIME_PROVIDER=pi', 'RUNTIME_TOOL_MODE=native',
    `RUNTIME_INSTALL_PATH=${oldPath}`, 'ENABLED_RUNTIME_PROVIDERS=dsh', '',
  ].join('\n'))
  const { changed } = await applyConfigSection('runtime', {
    ...f, runFn: unexpectedRun,
    prompter: {
      async ask() { return codexPath },
      async askSecret() { return assert.fail('Unexpected prompt') },
      async askYesNo() { return false },
      async choose<T extends string>(_prompt: string, choices: readonly PromptChoice<T>[]): Promise<T> {
        return choices.find((choice) => choice.value === 'codex')!.value
      },
    },
  })
  assert.equal(changed, true)
  const env = readEnvFile(f.layout.envFile)
  assert.equal(env.RUNTIME_PROVIDER, 'codex')
  // Discovery may already resolve an installed codex from PATH; either way the selected path is
  // written consistently to both keys.
  const codexInstall = env.CODEX_INSTALL_PATH
  assert.ok(codexInstall && path.isAbsolute(codexInstall))
  assert.equal(env.RUNTIME_INSTALL_PATH, codexInstall)
  assert.equal(env.PI_INSTALL_PATH, oldPath)
  assert.deepEqual(new Set(env.ENABLED_RUNTIME_PROVIDERS!.split(',')), new Set(['native', 'dsh', 'pi', 'codex']))
})

test('macOS config rejects unsupported LaunchAgent mutations without prompting or writing', async (t) => {
  const f = fixture(t)
  for (const section of ['github', 'repos', 'endpoint', 'runtime'] as const) {
    await assert.rejects(() => applyConfigSection(section, {
      ...f, isDarwin: true, runFn: unexpectedRun, verifyPublicEndpointFn: unexpectedVerify,
      prompter: {
        async ask() { return assert.fail('Unexpected prompt') },
        async askSecret() { return assert.fail('Unexpected prompt') },
        async askYesNo() { return assert.fail('Unexpected prompt') },
        async choose() { return assert.fail('Unexpected prompt') },
      },
    }), /does not apply changes to the macOS LaunchAgent/)
  }
  assert.equal(fs.readFileSync(f.layout.envFile, 'utf8'), originalEnv)
})
