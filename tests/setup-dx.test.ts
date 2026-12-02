import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { layoutFromFlags } from '../src/cli/flags.js'
import { validateSandboxedRuntimeConfig } from '../src/cli/setup.js'
import {
  detectSudoUser,
  discoverGithubCredentials,
  evaluateRuntimeChoices,
  probeGhCliAuth,
  resolveLoopbackPort,
  runConnectGithubStep,
  runSelectRuntimeStep,
  runtimeEnvOverrides,
  verifyGithubToken,
} from '../src/cli/setup-steps.js'
import type { Output, PromptChoice, RunOptions, RunResult } from '../src/cli/util.js'
import type { RuntimeProbe } from '../src/runtime/provider.js'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const installerPath = path.join(repoRoot, 'scripts', 'install.sh')

function createMemoryOutput(): { output: Output; lines: string[]; warns: string[]; errors: string[] } {
  const lines: string[] = []
  const warns: string[] = []
  const errors: string[] = []
  const output: Output = {
    json: false,
    line(text = '') { lines.push(text) },
    note(text: string) { lines.push(text) },
    warn(text: string) { warns.push(text) },
    error(text: string) { errors.push(text) },
    jsonOut() {},
  }
  return { output, lines, warns, errors }
}

function makeTempLayout() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rcm-dx-test-'))
  const layout = layoutFromFlags({
    prefix: path.join(base, 'opt'),
    etc: path.join(base, 'etc'),
    var: path.join(base, 'var'),
  })
  fs.mkdirSync(layout.etc, { recursive: true, mode: 0o700 })
  return { base, layout }
}

// ---------------------------------------------------------------------------
// 1. Port conflict detection & suggestion (never stops other services)
// ---------------------------------------------------------------------------

test('resolveLoopbackPort suggests the next free loopback port on conflict and reuses RCM-owned ports', async () => {
  // Real TCP server holding a loopback port
  const blocker = net.createServer()
  await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve()))
  const addr = blocker.address()
  assert.ok(addr && typeof addr !== 'string')
  const occupiedPort = addr.port

  try {
    // Non-RCM service occupies preferredPort -> suggests a different free port
    const conflict = await resolveLoopbackPort(occupiedPort, {
      isOwnedByRcm: async () => false,
    })
    assert.equal(conflict.conflict, true)
    assert.equal(conflict.inUseByRcm, false)
    assert.ok(conflict.suggestedPort !== null && conflict.suggestedPort > occupiedPort)
    assert.equal(conflict.port, conflict.suggestedPort)

    // RCM itself occupies preferredPort -> idempotently reuses it without conflict
    const owned = await resolveLoopbackPort(occupiedPort, {
      isOwnedByRcm: async () => true,
    })
    assert.equal(owned.conflict, false)
    assert.equal(owned.inUseByRcm, true)
    assert.equal(owned.port, occupiedPort)
    assert.equal(owned.suggestedPort, null)
  } finally {
    await new Promise<void>((resolve) => blocker.close(() => resolve()))
  }
})

// ---------------------------------------------------------------------------
// 2. sudo-aware GitHub discovery, confirmation, hidden token input & API check
// ---------------------------------------------------------------------------

test('detectSudoUser identifies non-root SUDO_USER only when running as root', () => {
  assert.equal(detectSudoUser({ SUDO_USER: 'alice' }, () => true), 'alice')
  assert.equal(detectSudoUser({ SUDO_USER: 'alice' }, () => false), null)
  assert.equal(detectSudoUser({ SUDO_USER: 'root' }, () => true), null)
  assert.equal(detectSudoUser({ SUDO_USER: '../bad' }, () => true), null)
})

test('discoverGithubCredentials probes SUDO_USER gh auth separately via runuser', async () => {
  const { base, layout } = makeTempLayout()
  try {
    const calls: Array<{ cmd: string; args: readonly string[]; env?: NodeJS.ProcessEnv }> = []
    const fakeRun = async (cmd: string, args: readonly string[], opts?: RunOptions): Promise<RunResult> => {
      calls.push({ cmd, args, env: opts?.env })
      if (cmd === '/usr/sbin/runuser' && args.includes('alice')) {
        return { code: 0, stdout: 'gho_sudo_user_token_12345\n', stderr: '', timedOut: false }
      }
      return { code: 1, stdout: '', stderr: 'not logged in', timedOut: false }
    }

    const discovery = await discoverGithubCredentials(layout, {
      env: {
        SUDO_USER: 'alice', PATH: '/home/alice/bin', HOME: '/home/alice',
        GH_CONFIG_DIR: '/home/alice/.config/gh', GITHUB_TOKEN: 'test-environment-credential',
        OAUTH_ADMIN_PASSWORD: 'test-admin-credential', NODE_OPTIONS: '--no-warnings',
      },
      isRootFn: () => true,
      ghPath: '/usr/bin/gh',
      runuserPath: '/usr/sbin/runuser',
      runFn: fakeRun,
    })

    assert.equal(discovery.sudoUser, 'alice')
    assert.equal(discovery.ghCurrent.loggedIn, false)
    assert.equal(discovery.ghSudoUser?.loggedIn, true)
    assert.equal(discovery.ghSudoUser?.token, 'gho_sudo_user_token_12345')
    assert.equal(discovery.ghSudoUser?.asUser, 'alice')
    assert.equal(calls.length, 2)
    assert.equal(calls[0]?.cmd, '/usr/bin/gh')
    assert.notEqual(calls[0]?.env?.HOME, '/home/alice')
    assert.deepEqual(calls[1]?.args, ['-u', 'alice', '--', '/usr/bin/gh', 'auth', 'token'])
    assert.equal(calls[1]?.cmd, '/usr/sbin/runuser')
    assert.deepEqual(calls[1]?.env, { PATH: '/usr/local/bin:/usr/bin:/bin', GH_PROMPT_DISABLED: '1' })
    for (const call of calls) {
      for (const key of ['GITHUB_TOKEN', 'OAUTH_ADMIN_PASSWORD', 'NODE_OPTIONS', 'GH_CONFIG_DIR']) {
        assert.equal(call.env?.[key], undefined)
      }
    }
    assert.equal(discovery.envToken, 'test-environment-credential')
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
})

test('explicit GitHub token file does not inspect alternative accounts', async (t) => {
  const { base, layout } = makeTempLayout()
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const file = path.join(base, 'github-token')
  fs.writeFileSync(file, 'test-explicit-credential\n', { mode: 0o600 })
  const discovery = await discoverGithubCredentials(layout, {
    explicitFile: file,
    env: { SUDO_USER: 'alice', GITHUB_TOKEN: 'test-environment-credential' },
    isRootFn: () => true,
    ghPath: '/usr/bin/gh',
    runuserPath: '/usr/sbin/runuser',
    runFn: async () => assert.fail('explicit-file mode must not launch gh or runuser'),
  })
  assert.deepEqual(discovery.explicitFile, { path: file, token: 'test-explicit-credential' })
  assert.equal(discovery.envToken, null)
  assert.equal(discovery.ghSudoUser, null)
  assert.equal(discovery.ghCurrent.loggedIn, false)
})

test('current non-root gh auth preserves account configuration without passing parent credentials', async () => {
  const probe = await probeGhCliAuth({
    env: { HOME: '/home/alice', GH_CONFIG_DIR: '/home/alice/gh', GH_HOST: 'github.com', OAUTH_ADMIN_PASSWORD: 'test-admin' },
    ghPath: '/usr/bin/gh',
    isRootFn: () => false,
    runFn: async (command, args, options) => {
      assert.equal(command, '/usr/bin/gh')
      assert.deepEqual(args, ['auth', 'token'])
      assert.equal(options?.env?.HOME, '/home/alice')
      assert.equal(options?.env?.GH_CONFIG_DIR, '/home/alice/gh')
      assert.equal(options?.env?.GH_HOST, 'github.com')
      assert.equal(options?.env?.OAUTH_ADMIN_PASSWORD, undefined)
      return { code: 0, stdout: 'test-account-credential\n', stderr: '', timedOut: false }
    },
  })
  assert.equal(probe.loggedIn, true)
  assert.equal(probe.token, 'test-account-credential')
})

test('runConnectGithubStep requires confirmation for SUDO_USER gh import, retries on invalid hidden token, and enforces explicit owner/repo', async () => {
  const { base, layout } = makeTempLayout()
  try {
    const { output, warns } = createMemoryOutput()
    const chooseAnswers = ['gh-sudo', 'manual-token', 'manual-token']
    const yesNoAnswers = [false] // decline importing SUDO_USER token
    const secretAnswers = ['ghp_invalid_token_0000', 'ghp_valid_token_9999']
    const askAnswers = ['invalid-repo', 'octocat/hello-world']
    let askDefaultSeen: string | undefined = 'SENTINEL'

    const prompter = {
      async choose<T extends string>(_q: string, _choices: readonly PromptChoice<T>[]): Promise<T> {
        return chooseAnswers.shift() as T
      },
      async askYesNo(): Promise<boolean> {
        return yesNoAnswers.shift() ?? false
      },
      async askSecret(): Promise<string> {
        return secretAnswers.shift() ?? ''
      },
      async ask(_q: string, def?: string): Promise<string> {
        askDefaultSeen = def
        return askAnswers.shift() ?? ''
      },
    }

    const result = await runConnectGithubStep({
      layout,
      prompter,
      output,
      discovery: {
        explicitFile: null,
        stored: null,
        envToken: null,
        ghAvailable: true,
        ghCurrent: { available: true, loggedIn: false, token: null, asUser: null },
        ghSudoUser: { available: true, loggedIn: true, token: 'gho_sudo_token', asUser: 'alice' },
        sudoUser: 'alice',
      },
      verifyToken: async (tok) =>
        tok === 'ghp_valid_token_9999'
          ? { status: 'valid', login: 'octocat' }
          : { status: 'invalid', reason: 'GitHub API rejected the token (HTTP 401).' },
    })

    assert.equal(result.token, 'ghp_valid_token_9999')
    assert.equal(result.source, 'prompt')
    assert.deepEqual(result.repos, ['octocat/hello-world'])
    assert.equal(askDefaultSeen, undefined, 'fresh setup must not default allowed repos to "*"')
    assert.ok(warns.some((w) => /rejected|invalid/i.test(w)))
    // Token must never leak into output or warnings
    const combinedLogs = [...warns].join('\n')
    assert.equal(combinedLogs.includes('ghp_valid_token_9999'), false)
    assert.equal(combinedLogs.includes('gho_sudo_token'), false)
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
})

test('verifyGithubToken distinguishes valid (200), invalid (401), and unreachable errors', async () => {
  const valid = await verifyGithubToken('tok', {
    httpRequestFn: async () => ({ status: 200, headers: {}, body: JSON.stringify({ login: 'devuser' }) }),
  })
  assert.deepEqual(valid, { status: 'valid', login: 'devuser' })

  const invalid = await verifyGithubToken('tok', {
    httpRequestFn: async () => ({ status: 401, headers: {}, body: '{"message":"Bad credentials"}' }),
  })
  assert.equal(invalid.status, 'invalid')

  const unreachable = await verifyGithubToken('tok', {
    httpRequestFn: async () => {
      throw new Error('ECONNREFUSED')
    },
  })
  assert.equal(unreachable.status, 'unreachable')
})

// ---------------------------------------------------------------------------
// 3. Runtime compatibility matrix & no silent downgrade to full-access
// ---------------------------------------------------------------------------

test('evaluateRuntimeChoices reports accurate statuses for Native, Pi, Codex, and DSH under sandbox vs full-access', () => {
  const probes: RuntimeProbe[] = [
    {
      id: 'native',
      available: true,
      status: 'ready',
      version: '0.3.0',
      installPath: null,
      supportedModes: ['compatible', 'native'],
      isolationModes: ['sandbox', 'full-access', 'development'],
      warnings: [],
    },
    {
      id: 'pi',
      available: true,
      status: 'ready',
      version: '1.2.3',
      installPath: '/usr/local/lib/node_modules/@mariozechner/pi-coding-agent',
      supportedModes: ['native'],
      isolationModes: ['development', 'full-access'],
      warnings: [],
    },
    {
      id: 'codex',
      available: false,
      status: 'unavailable',
      version: null,
      installPath: null,
      supportedModes: ['native'],
      isolationModes: ['development', 'full-access'],
      reason: 'codex binary not detected on PATH.',
      warnings: [],
    },
    {
      id: 'dsh',
      available: true,
      status: 'ready',
      version: '0.5.0',
      installPath: '/opt/dsh/bin/dsh-bridge',
      supportedModes: ['native'],
      isolationModes: ['development', 'full-access'],
      warnings: [],
    },
  ]

  const sandboxed = evaluateRuntimeChoices({
    probes,
    deploymentProfile: 'isolated',
    execBackend: 'sandbox',
    fullAccess: false,
  })
  assert.equal(sandboxed[0].statusText, 'Built-in · Recommended')
  assert.equal(sandboxed[0].compatibleInCurrentMode, true)
  assert.equal(sandboxed[1].id, 'pi')
  assert.equal(sandboxed[1].statusText, 'Unavailable in current sandbox mode')
  assert.equal(sandboxed[1].compatibleInCurrentMode, false)
  assert.equal(sandboxed[1].requiresFullAccess, true)
  assert.equal(sandboxed[2].id, 'codex')
  assert.equal(sandboxed[2].statusText, 'Not installed')
  assert.equal(sandboxed[3].id, 'dsh')
  assert.equal(sandboxed[3].statusText, 'Unavailable in current sandbox mode')

  const fullAccess = evaluateRuntimeChoices({
    probes,
    deploymentProfile: 'isolated',
    execBackend: 'local',
    fullAccess: true,
  })
  assert.equal(fullAccess[1].statusText, 'Detected v1.2.3')
  assert.equal(fullAccess[1].compatibleInCurrentMode, true)
  assert.equal(fullAccess[3].statusText, 'Detected v0.5.0')
  assert.equal(fullAccess[3].compatibleInCurrentMode, true)
})

test('runSelectRuntimeStep never silently switches to full-access when user declines confirmation', async () => {
  const { output, warns } = createMemoryOutput()
  const probes: RuntimeProbe[] = [
    {
      id: 'native',
      available: true,
      status: 'ready',
      version: '0.3.0',
      installPath: null,
      supportedModes: ['compatible', 'native'],
      isolationModes: ['sandbox', 'full-access', 'development'],
      warnings: [],
    },
    {
      id: 'pi',
      available: true,
      status: 'ready',
      version: '1.2.3',
      installPath: '/opt/pi/index.js',
      supportedModes: ['native'],
      isolationModes: ['development', 'full-access'],
      warnings: [],
    },
  ]

  // User first picks Pi while in sandbox mode, declines full-access confirmation, then picks Native
  const chooseAnswers = ['pi', 'native']
  const yesNoAnswers = [false]
  const prompter = {
    async choose<T extends string>(_q: string, _choices: readonly PromptChoice<T>[]): Promise<T> {
      return chooseAnswers.shift() as T
    },
    async askYesNo(): Promise<boolean> {
      return yesNoAnswers.shift() ?? false
    },
    async ask(): Promise<string> {
      return ''
    },
  }

  const selection = await runSelectRuntimeStep({
    prompter,
    output,
    deploymentProfile: 'isolated',
    execBackend: 'sandbox',
    fullAccess: false,
    probes,
  })

  assert.equal(selection.provider, 'native')
  assert.equal(selection.fullAccess, false)
  assert.equal(selection.switchedToFullAccess, false)
  assert.deepEqual(runtimeEnvOverrides(selection), {})
  assert.ok(warns.some((w) => /sandbox/i.test(w)))
})

test('runSelectRuntimeStep honors --sandboxed flag and blocks switching to full-access', async () => {
  const { output, warns } = createMemoryOutput()
  const probes: RuntimeProbe[] = [
    {
      id: 'native',
      available: true,
      status: 'ready',
      version: '0.3.0',
      installPath: null,
      supportedModes: ['compatible', 'native'],
      isolationModes: ['sandbox', 'full-access', 'development'],
      warnings: [],
    },
    {
      id: 'pi',
      available: true,
      status: 'ready',
      version: '1.2.3',
      installPath: '/opt/pi/index.js',
      supportedModes: ['native'],
      isolationModes: ['development', 'full-access'],
      warnings: [],
    },
  ]

  let askedYesNo = false
  const chooseAnswers = ['pi', 'native']
  const prompter = {
    async choose<T extends string>(_q: string, _choices: readonly PromptChoice<T>[]): Promise<T> {
      return chooseAnswers.shift() as T
    },
    async askYesNo(): Promise<boolean> {
      askedYesNo = true
      return true
    },
    async ask(): Promise<string> {
      return ''
    },
  }

  const selection = await runSelectRuntimeStep({
    prompter,
    output,
    deploymentProfile: 'isolated',
    execBackend: 'sandbox',
    fullAccess: false,
    explicitSandboxedFlag: true,
    probes,
  })

  assert.equal(askedYesNo, false, '--sandboxed must not even prompt to downgrade')
  assert.equal(selection.provider, 'native')
  assert.equal(selection.fullAccess, false)
  assert.ok(warns.some((w) => /--sandboxed/i.test(w)))
})

test('full-access consent is discarded for each abandoned or invalid runtime candidate', async () => {
  for (const manualPath of ['', 'relative-entry.js', '/nonexistent/pi/dist/index.js']) {
    const { output } = createMemoryOutput()
    const choices = ['pi', 'codex', 'native']
    const confirmationQuestions: string[] = []
    const selection = await runSelectRuntimeStep({
      prompter: {
        async choose<T extends string>(): Promise<T> { return choices.shift() as T },
        async askYesNo(question) {
          confirmationQuestions.push(question)
          return confirmationQuestions.length === 1
        },
        async ask() { return manualPath },
      },
      output,
      deploymentProfile: 'isolated',
      execBackend: 'sandbox',
      fullAccess: false,
      probes: [],
      inspectPath: () => false,
    })
    assert.equal(selection.provider, 'native')
    assert.equal(selection.fullAccess, false)
    assert.equal(selection.switchedToFullAccess, false)
    assert.equal(confirmationQuestions.length, 2)
    assert.match(confirmationQuestions[0]!, /Pi/)
    assert.match(confirmationQuestions[1]!, /Codex/)
  }
})

test('setup selects runtime paths without requiring runtime code to be executable by setup', async (t) => {
  const { base } = makeTempLayout()
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const launcher = path.join(base, 'codex.mjs')
  // The service must traverse the fixture directory, but setup must not launch its code.
  fs.chmodSync(base, 0o755)
  // Inert fixture: present and readable but not a working runtime.
  fs.writeFileSync(launcher, '// Launcher placeholder; readiness is not tested by setup.\n')
  for (const manual of [false, true]) {
    const { output, lines } = createMemoryOutput()
    const selection = await runSelectRuntimeStep({
      prompter: {
        async choose<T extends string>(): Promise<T> { return 'codex' as T },
        async askYesNo() { return true },
        async ask() { assert.equal(manual, true); return launcher },
      },
      output,
      deploymentProfile: 'isolated',
      execBackend: 'sandbox',
      fullAccess: false,
      ...(manual ? { probes: [] } : { existingEnvValues: { CODEX_INSTALL_PATH: launcher } }),
    })
    assert.equal(selection.installPath, launcher)
    assert.equal(selection.fullAccess, true)
    assert.equal(selection.switchedToFullAccess, true)
    assert.ok(lines.some((line) => /checks installation paths only/.test(line)))
  }
})

test('sandboxed setup rejects external defaults, explicit providers and path-implied providers', () => {
  const cases: Array<[Record<string, string>, RegExp]> = [
    [{ RUNTIME_PROVIDER: 'pi', RUNTIME_INSTALL_PATH: '/opt/pi' }, /pi:/i],
    [{ ENABLED_RUNTIME_PROVIDERS: 'native,codex' }, /codex:/i],
    [{ RUNTIME_PROVIDER: 'native', ENABLED_RUNTIME_PROVIDERS: 'native', DSH_INSTALL_PATH: '/opt/dsh/bridge' }, /dsh:/i],
  ]
  assert.doesNotThrow(() => validateSandboxedRuntimeConfig({ RUNTIME_PROVIDER: 'native', ENABLED_RUNTIME_PROVIDERS: 'native' }))
  for (const [values, message] of cases) {
    assert.throws(() => validateSandboxedRuntimeConfig(values), message)
  }
})

test('noninteractive --sandboxed refuses incompatible configuration before persisting changes', (t) => {
  const { base, layout } = makeTempLayout()
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const previous = 'EXEC_BACKEND=local\nALLOW_UNSANDBOXED_EXEC=1\nENABLED_RUNTIME_PROVIDERS=native\nPI_INSTALL_PATH=/opt/pi\n'
  fs.writeFileSync(layout.envFile, previous, { mode: 0o600 })
  const result = spawnSync(process.execPath, [path.join(repoRoot, 'bin', 'rcm.mjs'), 'setup',
    '--non-interactive', '--no-service', '--sandboxed', '--yes', '--json',
    '--prefix', layout.prefix, '--etc', layout.etc, '--var', layout.varRoot,
    '--port', '3101', '--public-url', 'http://127.0.0.1:3101', '--repos', 'octocat/hello-world',
  ], { encoding: 'utf8' })
  assert.equal(result.status, 1, result.stderr)
  const failure = JSON.parse(result.stdout)
  assert.match(failure.error, /cannot configure sandboxed mode.*pi:/i)
  assert.match(failure.hint, /no providers were disabled/i)
  assert.equal(fs.readFileSync(layout.envFile, 'utf8'), previous)
  assert.equal(fs.existsSync(layout.prefix), false)
  assert.equal(fs.existsSync(layout.varRoot), false)
  assert.equal(fs.existsSync(layout.ownerPasswordFile), false)
})

// ---------------------------------------------------------------------------
// 4. scripts/install.sh syntax check (sh -n & bash -n) and CLI flags
// ---------------------------------------------------------------------------

test('scripts/install.sh passes POSIX sh -n and bash -n syntax checks and exposes --no-setup', () => {
  const shCheck = spawnSync('sh', ['-n', installerPath], { encoding: 'utf8' })
  assert.equal(shCheck.status, 0, `sh -n failed: ${shCheck.stderr}`)

  const bashCheck = spawnSync('bash', ['-n', installerPath], { encoding: 'utf8' })
  assert.equal(bashCheck.status, 0, `bash -n failed: ${bashCheck.stderr}`)

  const help = spawnSync('sh', [installerPath, '--help'], { encoding: 'utf8' })
  assert.equal(help.status, 0, help.stderr)
  assert.match(help.stdout, /--tarball/)
  assert.match(help.stdout, /--version/)
  assert.match(help.stdout, /--prefix/)
  assert.match(help.stdout, /--non-interactive/)
  assert.match(help.stdout, /--no-setup/)
})
