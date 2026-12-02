import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { layoutFromFlags } from '../src/cli/flags.js'
import { applyConfigureHttpsStep, runConfigureHttpsStep } from '../src/cli/https-setup.js'
import { mergeEnvText, parseEnvText } from '../src/cli/layout.js'
import { checkServiceUserAccess, resolveEnabledRuntimeProviders } from '../src/cli/runtime.js'
import { activateSetupOrigin } from '../src/cli/setup.js'
import { runConnectGithubStep, runGhAuthLoginAsUser, runSelectRuntimeStep, runtimeEnvOverrides, runtimeEnvRemoveKeys } from '../src/cli/setup-steps.js'
import type { MultiSelectOption } from '../src/cli/prompts.js'
import type { Output, PromptChoice, RunResult } from '../src/cli/util.js'
import type { RuntimeProbe } from '../src/runtime/provider.js'

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'rcm-wizard-recovery-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const layout = layoutFromFlags({ prefix: path.join(dir, 'opt'), etc: path.join(dir, 'etc'), var: path.join(dir, 'var') })
  fs.mkdirSync(layout.etc, { mode: 0o700 })
  const warnings: string[] = []
  const output: Output = {
    json: false, line() {}, note() {}, warn(msg) { warnings.push(msg) }, error() {}, jsonOut() {},
  }
  return { dir, layout, output, warnings }
}

const ok: RunResult = { code: 0, stdout: '', stderr: '', timedOut: false }
const unavailable = async () => assert.fail('Unexpected prompt or command')

for (const mode of ['keep', 'select-repos']) {
  test(`GitHub repository selection (${mode}) keeps existing entries missing from discovery`, async (t) => {
    const { layout, output } = fixture(t)
    const result = await runConnectGithubStep({
      layout, output, existingRepos: 'org/visible,org/not-in-first-page',
      discovery: { explicitFile: { path: '/test/token', token: 'synthetic-token' }, stored: null, envToken: null, ghAvailable: false, ghCurrent: { available: false, loggedIn: false, token: null, asUser: null }, ghSudoUser: null, sudoUser: null },
      verifyToken: async () => ({ status: 'valid' }),
      fetchRepos: async () => ({ ok: true, repos: ['org/visible', 'org/new'] }),
      prompter: {
        ask: unavailable, askSecret: unavailable, askYesNo: unavailable,
        async choose<T extends string>(_msg: string, choices: readonly PromptChoice<T>[], defaultValue?: T) {
          assert.equal(defaultValue, 'keep')
          return choices.find((choice) => choice.value === mode)!.value
        },
        async multiSelect<T extends string>(_msg: string, choices: readonly MultiSelectOption<T>[]) {
          assert.equal(mode, 'select-repos')
          assert.ok(choices.find((choice) => choice.value === 'org/not-in-first-page')?.checked)
          return choices.filter((choice) => choice.checked).map((choice) => choice.value)
        },
      },
    })
    assert.deepEqual(result.repos, ['org/visible', 'org/not-in-first-page'])
  })
}

test('privileged gh login uses the non-root account PTY and does not inherit credential variables', async () => {
  const result = await runGhAuthLoginAsUser({
    sudoUser: 'alice', isRootFn: () => true, lookupUserFn: () => ({ name: 'alice', uid: 1000, gid: 1000 }),
    ghPath: '/usr/bin/gh', runuserPath: '/usr/sbin/runuser',
    env: { TERM: 'xterm', GITHUB_TOKEN: 'fixture', GH_TOKEN: 'fixture', OAUTH_ADMIN_PASSWORD: 'fixture', HOME: '/root', NODE_OPTIONS: 'fixture', PATH: '/untrusted' },
    runFn: async (command, args, options) => {
      assert.equal(command, '/usr/sbin/runuser')
      assert.deepEqual(args, ['--pty', '-u', 'alice', '--', '/usr/bin/gh', 'auth', 'login'])
      assert.deepEqual(options.env, { PATH: '/usr/local/bin:/usr/bin:/bin', TERM: 'xterm' })
      return ok
    },
  })
  assert.equal(result.ok, true)
})

test('runtime selection rejects a detected or manual path the service cannot access', async (t) => {
  const { output, warnings } = fixture(t)
  const probes: RuntimeProbe[] = [{
    id: 'codex', available: true, status: 'experimental', version: null, installPath: '/home/alice/bin/codex',
    isolationModes: ['full-access'], supportedModes: ['native'], warnings: [],
  }]
  const checked: string[] = []
  let attempts = 0
  const selection = await runSelectRuntimeStep({
    output, probes, deploymentProfile: 'isolated', execBackend: 'local', fullAccess: true, protectHome: true,
    inspectPath: () => true,
    checkServiceUserAccessFn: async (target, opts) => {
      checked.push(target)
      assert.equal(opts?.protectHome, true)
      assert.equal(opts?.executable, true)
      return { accessible: false, reason: 'test denial', checkedAsUser: 'remote-coding-mcp' }
    },
    prompter: {
      ask: async () => '/opt/manual/codex', askYesNo: unavailable, choose: unavailable,
      async multiSelect<T extends string>(_msg: string, choices: readonly MultiSelectOption<T>[]) {
        assert.equal(choices.find((choice) => choice.value === 'codex')?.checked, false)
        attempts += 1
        return choices.filter((choice) => choice.value === 'native' || (attempts === 1 && choice.value === 'codex')).map((choice) => choice.value)
      },
    },
  })
  assert.deepEqual(checked, ['/home/alice/bin/codex', '/opt/manual/codex'])
  assert.deepEqual(selection.enabledProviders, ['native'])
  assert.ok(warnings.some((line) => line.includes('permission check failed')))
})

test('runtime checklist removes unchecked path-implied providers but keeps the selected legacy path', () => {
  const prior = 'RUNTIME_PROVIDER=pi\nRUNTIME_TOOL_MODE=native\nRUNTIME_INSTALL_PATH=/opt/pi\nENABLED_RUNTIME_PROVIDERS=native,pi,codex,dsh\nCODEX_INSTALL_PATH=/opt/codex\nDSH_INSTALL_PATH=/opt/dsh\nKEEP=yes\n'
  const selection = { provider: 'native', mode: 'compatible', enabledProviders: ['native', 'pi'], replaceEnabledProviders: true,
    installPath: null, fullAccess: true, switchedToFullAccess: false } as const
  const config = { ...selection, enabledProviders: [...selection.enabledProviders] }
  const merged = parseEnvText(mergeEnvText(prior, runtimeEnvOverrides(config, parseEnvText(prior)), runtimeEnvRemoveKeys(config)).text)
  assert.deepEqual(resolveEnabledRuntimeProviders(merged), ['native', 'pi'])
  assert.equal(merged.PI_INSTALL_PATH, '/opt/pi')
  for (const key of ['RUNTIME_INSTALL_PATH', 'CODEX_INSTALL_PATH', 'DSH_INSTALL_PATH']) assert.equal(merged[key], undefined)
  assert.equal(merged.KEEP, 'yes')
})

test('runtime access respects ProtectHome and checks executable permissions', async (t) => {
  const { dir } = fixture(t)
  fs.chmodSync(dir, 0o755)
  const target = path.join(dir, 'codex')
  fs.writeFileSync(target, 'fixture', { mode: 0o644 })
  assert.equal((await checkServiceUserAccess(target, { isRootFn: () => false, executable: true })).accessible, false)
  if (process.platform !== 'linux' || !process.env.HOME?.startsWith('/home/') || !fs.existsSync(process.env.HOME)) return
  const alias = path.join(dir, 'home-alias')
  fs.symlinkSync(process.env.HOME, alias)
  assert.match((await checkServiceUserAccess(alias, { protectHome: true })).reason ?? '', /ProtectHome/)
})

for (const existing of ['https://old.example.test:8443', 'http://127.0.0.1:31999', 'http://[::1]:31999']) {
  test(`HTTPS wizard retains existing origin ${existing}`, async (t) => {
    const { layout, output } = fixture(t)
    const plan = await runConfigureHttpsStep({
      layout, output, port: 3101, existingPublicUrl: existing, isDarwin: false, whichFn: () => null,
      dnsLookupFn: async () => [{ address: '203.0.113.1' }], runFn: unavailable,
      prompter: {
        async ask(_msg, suggested) { assert.equal(suggested, existing); return '' }, askYesNo: unavailable,
        async choose<T extends string>(_msg: string, choices: readonly PromptChoice<T>[], defaultValue?: T) {
          assert.equal(defaultValue, 'existing')
          assert.equal(choices.some((choice) => choice.value === 'cloudflared'), false)
          return defaultValue!
        },
      },
    })
    assert.equal(plan.publicUrl, existing)
  })
}

for (const rollbackHealthy of [true, false]) {
  test(`endpoint reconfiguration restores the original env after failed activation (rollback healthy=${rollbackHealthy})`, async (t) => {
    const { layout, output } = fixture(t)
    const previousOrigin = 'https://old.example.test:8443'
    const nextOrigin = 'https://new.example.test'
    const original = `# exact prior text\nPUBLIC_BASE_URL=${previousOrigin}\nLOCAL_SETTING=keep\n`
    fs.writeFileSync(layout.envFile, original, { mode: 0o600 })
    let restarts = 0
    const result = await applyConfigureHttpsStep({
      method: 'existing', publicUrl: nextOrigin, domain: 'new.example.test', notes: [],
      action: { kind: 'instructions', lines: [] },
    }, { output, activateOrigin: (url) => activateSetupOrigin({
      envFile: layout.envFile, previousOrigin, nextOrigin: url,
      async restartAndCheck() {
        if (++restarts === 1) {
          assert.equal(parseEnvText(fs.readFileSync(layout.envFile, 'utf8')).PUBLIC_BASE_URL, nextOrigin)
          throw new Error('new configuration unhealthy')
        }
        assert.equal(fs.readFileSync(layout.envFile, 'utf8'), original)
        if (!rollbackHealthy) throw new Error('rollback unhealthy')
      },
    }) })
    assert.equal(restarts, 2)
    assert.equal(result.status, 'failed')
    assert.match(result.status === 'failed' ? result.error : '', rollbackHealthy ? /confirmed local health/ : /Rollback could not be confirmed/)
    assert.equal(fs.readFileSync(layout.envFile, 'utf8'), original)
    const backups = fs.readdirSync(layout.etc).filter((entry) => entry.endsWith('.before-endpoint-change.bak'))
    assert.equal(backups.length, 1)
    const backup = path.join(layout.etc, backups[0]!)
    assert.equal(fs.statSync(backup).mode & 0o777, 0o600)
    assert.equal(fs.readFileSync(backup, 'utf8'), original)
  })
}
