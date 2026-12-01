import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { validManualRedirect } from '../src/auth/client-registry.js'
import {
  CLIENT_PRESETS,
  enabledHarnessProvidersFromValues,
  renderClientExport,
  resolveClientPreset,
} from '../src/cli/client.js'
import { detectDistro, formatInstallHint, installCommandFor } from '../src/cli/deps.js'
import {
  applyDevDefaults,
  initDevEnvFile,
  loadDotEnvFile,
  parseDotEnv,
} from '../src/cli/dev.js'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const cliPath = path.join(repoRoot, 'bin', 'rcm.mjs')

let tmpRoot = ''

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rcm-ux-test-'))
})

after(() => {
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true })
})

function rcm(args: string[], extraEnv: NodeJS.ProcessEnv = {}, cwd = repoRoot) {
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    env: { ...process.env, RCM_CLI_ROOT: repoRoot, NO_COLOR: '1', ...extraEnv },
    encoding: 'utf8',
    timeout: 60_000,
  })
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  }
}

test('deps: detectDistro identifies Debian, Ubuntu, Fedora, Rocky, Arch, Alpine, macOS and fallback', () => {
  const ubuntu = detectDistro({
    platform: 'linux',
    osReleaseText: 'ID=ubuntu\nID_LIKE=debian\nPRETTY_NAME="Ubuntu 24.04 LTS"\n',
  })
  assert.equal(ubuntu.family, 'debian')
  assert.equal(ubuntu.label, 'Ubuntu 24.04 LTS')

  const rocky = detectDistro({
    platform: 'linux',
    osReleaseText: 'ID="rocky"\nID_LIKE="rhel centos fedora"\nPRETTY_NAME="Rocky Linux 9.4"\n',
  })
  assert.equal(rocky.family, 'fedora')

  const arch = detectDistro({
    platform: 'linux',
    osReleaseText: 'ID=arch\nPRETTY_NAME="Arch Linux"\n',
  })
  assert.equal(arch.family, 'arch')

  const alpine = detectDistro({
    platform: 'linux',
    osReleaseText: 'ID=alpine\nPRETTY_NAME="Alpine Linux v3.20"\n',
  })
  assert.equal(alpine.family, 'alpine')

  const macos = detectDistro({ platform: 'darwin', osReleaseText: null })
  assert.equal(macos.family, 'macos')

  const unknown = detectDistro({ platform: 'linux', osReleaseText: null })
  assert.equal(unknown.family, 'unknown')
})

test('deps: installCommandFor and formatInstallHint generate distro-specific commands and deduplicate aliases', () => {
  const debianCmd = installCommandFor(['git', 'rg', 'ripgrep', 'bwrap', 'bubblewrap'], {
    platform: 'linux',
    osReleaseText: 'ID=debian\nPRETTY_NAME="Debian 12"\n',
  })
  assert.equal(debianCmd, 'sudo apt-get update && sudo apt-get install -y git ripgrep bubblewrap')

  const fedoraCmd = installCommandFor(['git', 'rg', 'caddy'], {
    platform: 'linux',
    osReleaseText: 'ID=fedora\nPRETTY_NAME="Fedora 41"\n',
  })
  assert.equal(fedoraCmd, 'sudo dnf install -y git ripgrep caddy')

  const archCmd = installCommandFor(['node', 'cloudflared'], {
    platform: 'linux',
    osReleaseText: 'ID=arch\nPRETTY_NAME="Arch Linux"\n',
  })
  assert.equal(archCmd, 'sudo pacman -S --needed nodejs cloudflared')

  const alpineCmd = installCommandFor(['curl', 'tar', 'bwrap'], {
    platform: 'linux',
    osReleaseText: 'ID=alpine\nPRETTY_NAME="Alpine 3.20"\n',
  })
  assert.equal(alpineCmd, 'sudo apk add curl tar bubblewrap')

  const macHint = formatInstallHint(['git', 'rg', 'bwrap'], { platform: 'darwin' })
  assert.match(macHint, /brew install git ripgrep/)
  assert.match(macHint, /Linux-only/)
})

test('dev: parseDotEnv handles comments, blank lines, quotes, escapes and export prefix', () => {
  const parsed = parseDotEnv([
    '# top comment',
    '',
    'PORT=3200 # inline comment',
    'export HOST=127.0.0.1',
    'SINGLE=\'hello # not a comment\'',
    'DOUBLE="line1\\nline2 \\"quoted\\""',
    'EMPTY=',
    'INVALID-KEY=ignored',
  ].join('\n'))

  assert.deepEqual(parsed, {
    PORT: '3200',
    HOST: '127.0.0.1',
    SINGLE: 'hello # not a comment',
    DOUBLE: 'line1\nline2 "quoted"',
    EMPTY: '',
  })
})

test('dev: loadDotEnvFile fills unset keys without overwriting existing environment variables', () => {
  const envFile = path.join(tmpRoot, 'sample.env')
  fs.writeFileSync(envFile, 'PORT=4100\nALLOWED_REPOS=owner/repo\nCUSTOM_KEY=from_file\n', 'utf8')
  const target: NodeJS.ProcessEnv = { PORT: '9999' }
  const loaded = loadDotEnvFile(envFile, target)
  assert.equal(loaded.loaded, true)
  assert.equal(target.PORT, '9999')
  assert.equal(target.ALLOWED_REPOS, 'owner/repo')
  assert.equal(target.CUSTOM_KEY, 'from_file')
  assert.deepEqual(loaded.skippedKeys, ['PORT'])
  assert.deepEqual(loaded.loadedKeys.sort(), ['ALLOWED_REPOS', 'CUSTOM_KEY'])
})

test('dev: initDevEnvFile creates starter .env and refuses to overwrite without --force', () => {
  const envFile = path.join(tmpRoot, 'dev-init', '.env')
  const created = initDevEnvFile(envFile, { port: 3155 })
  assert.equal(created.created, true)
  const content = fs.readFileSync(envFile, 'utf8')
  assert.match(content, /^DEPLOYMENT_PROFILE=development$/m)
  assert.match(content, /^AUTH_MODE=none$/m)
  assert.match(content, /^EXEC_BACKEND=local$/m)
  assert.match(content, /^PORT=3155$/m)

  assert.throws(() => initDevEnvFile(envFile), /already exists/)

  initDevEnvFile(envFile, { force: true, port: 3166 })
  assert.match(fs.readFileSync(envFile, 'utf8'), /^PORT=3166$/m)
})

test('dev: applyDevDefaults populates safe defaults and maps AUTH_MODE=dev to none', () => {
  const envObj: NodeJS.ProcessEnv = { AUTH_MODE: 'dev' }
  applyDevDefaults(envObj, { port: 3188, cwd: tmpRoot })
  assert.equal(envObj.DEPLOYMENT_PROFILE, 'development')
  assert.equal(envObj.AUTH_MODE, 'none')
  assert.equal(envObj.EXEC_BACKEND, 'local')
  assert.equal(envObj.HOST, '127.0.0.1')
  assert.equal(envObj.PORT, '3188')
  assert.equal(envObj.DATA_DIR, path.join(tmpRoot, '.rcm-dev-data'))
  assert.equal(envObj.ALLOWED_REPOS, '*')
})

test('dev CLI: rcm dev --init creates .env via CLI and --help prints usage', () => {
  const workDir = path.join(tmpRoot, 'cli-dev')
  fs.mkdirSync(workDir, { recursive: true })
  const help = rcm(['dev', '--help'], {}, workDir)
  assert.equal(help.status, 0, help.stderr)
  assert.match(help.stdout, /Usage: rcm dev/)

  const init = rcm(['dev', '--init', '--port', '3177'], {}, workDir)
  assert.equal(init.status, 0, init.stderr)
  const written = fs.readFileSync(path.join(workDir, '.env'), 'utf8')
  assert.match(written, /^PORT=3177$/m)

  const duplicate = rcm(['dev', '--init'], {}, workDir)
  assert.notEqual(duplicate.status, 0)
  assert.match(duplicate.stderr, /already exists/)
})

test('client: built-in presets all pass validManualRedirect and renderClientExport supports all formats', () => {
  for (const preset of Object.values(CLIENT_PRESETS)) {
    assert.equal(validManualRedirect(preset.redirectUri), true, `preset ${preset.id} redirect URI must be valid`)
    assert.equal(resolveClientPreset(preset.id).redirectUri, preset.redirectUri)
  }

  assert.deepEqual(
    enabledHarnessProvidersFromValues({ RUNTIME_PROVIDER: 'native', DSH_INSTALL_PATH: '/opt/dsh' }),
    ['native', 'dsh'],
  )
  assert.deepEqual(
    enabledHarnessProvidersFromValues({ ENABLED_RUNTIME_PROVIDERS: 'pi,codex' }),
    ['native', 'pi', 'codex'],
  )

  const baseInput = {
    clientId: 'rcm_0123456789abcdef01234567',
    clientName: 'My Agent',
    redirectUri: 'https://claude.ai/api/mcp/auth_callback',
    clientSecret: 'secret-value-123',
    endpoint: 'https://mcp.example.com/mcp/dsh',
  }

  const jsonOut = JSON.parse(renderClientExport({ ...baseInput, format: 'json' })) as {
    endpoint: string
    oauth: { client_id: string; client_secret: string }
  }
  assert.equal(jsonOut.endpoint, 'https://mcp.example.com/mcp/dsh')
  assert.equal(jsonOut.oauth.client_secret, 'secret-value-123')

  const geminiOut = JSON.parse(renderClientExport({ ...baseInput, format: 'gemini' })) as {
    mcpServers: Record<string, { httpUrl: string; oauth: { clientId: string } }>
  }
  assert.equal(geminiOut.mcpServers['my-agent'].httpUrl, 'https://mcp.example.com/mcp/dsh')

  const claudeOut = JSON.parse(renderClientExport({ ...baseInput, format: 'claude' })) as {
    mcpServers: Record<string, { type: string; url: string }>
  }
  assert.equal(claudeOut.mcpServers['my-agent'].type, 'http')

  const cursorOut = JSON.parse(renderClientExport({ ...baseInput, format: 'cursor' })) as {
    mcpServers: Record<string, { url: string; auth: { CLIENT_SECRET: string } }>
  }
  assert.equal(cursorOut.mcpServers['my-agent'].auth.CLIENT_SECRET, 'secret-value-123')

  const codexOut = renderClientExport({ ...baseInput, format: 'codex' })
  assert.match(codexOut, /\[mcp_servers\.my-agent\]/)
  assert.match(codexOut, /oauth_client_secret = "secret-value-123"/)
})

test('client CLI: --preset, dedicated endpoints, and client export work end-to-end', () => {
  const base = path.join(tmpRoot, 'client-e2e')
  const etcDir = path.join(base, 'etc')
  const clientsDir = path.join(etcDir, 'clients')
  const secretsDir = path.join(base, 'secrets')
  fs.mkdirSync(clientsDir, { recursive: true, mode: 0o750 })
  fs.chmodSync(clientsDir, 0o2750)
  fs.mkdirSync(secretsDir, { recursive: true, mode: 0o700 })
  fs.writeFileSync(
    path.join(etcDir, 'isolated.env'),
    [
      'PUBLIC_BASE_URL=https://mcp.example.com',
      `OAUTH_CLIENT_REGISTRY=${clientsDir}`,
      'ENABLED_RUNTIME_PROVIDERS=native,pi,dsh',
    ].join('\n') + '\n',
    { mode: 0o600 },
  )

  const cliEnv: NodeJS.ProcessEnv = {
    RCM_PREFIX: path.join(base, 'opt'),
    RCM_ETC: etcDir,
    RCM_VAR: path.join(base, 'var'),
  }

  const secretFile = path.join(secretsDir, 'gemini.json')
  const created = rcm(['client', 'create', 'Gemini Preset', '--preset', 'gemini', '--out', secretFile], cliEnv)
  assert.equal(created.status, 0, created.stderr)
  assert.match(created.stdout, /https:\/\/gemini\.google\.com\/oauth\/callback/)
  assert.match(created.stdout, /https:\/\/mcp\.example\.com\/mcp\/native/)
  assert.match(created.stdout, /https:\/\/mcp\.example\.com\/mcp\/pi/)
  assert.match(created.stdout, /https:\/\/mcp\.example\.com\/mcp\/dsh/)

  const secretRecord = JSON.parse(fs.readFileSync(secretFile, 'utf8')) as {
    client_id: string
    client_secret: string
  }

  // Export without --secret-file uses placeholder and warns on stderr
  const exportedPlaceholder = rcm(
    ['client', 'export', 'Gemini Preset', '--format', 'claude', '--harness', 'dsh'],
    cliEnv,
  )
  assert.equal(exportedPlaceholder.status, 0, exportedPlaceholder.stderr)
  assert.match(exportedPlaceholder.stderr, /<YOUR_CLIENT_SECRET>/)
  const parsedPlaceholder = JSON.parse(exportedPlaceholder.stdout) as {
    mcpServers: Record<string, { url: string; oauth: { clientId: string; clientSecret: string } }>
  }
  assert.equal(parsedPlaceholder.mcpServers['gemini-preset'].url, 'https://mcp.example.com/mcp/dsh')
  assert.equal(parsedPlaceholder.mcpServers['gemini-preset'].oauth.clientId, secretRecord.client_id)
  assert.equal(parsedPlaceholder.mcpServers['gemini-preset'].oauth.clientSecret, '<YOUR_CLIENT_SECRET>')

  // Export with --secret-file fills real secret
  const exportedReal = rcm(
    ['client', 'export', secretRecord.client_id, '--format', 'json', '--secret-file', secretFile],
    cliEnv,
  )
  assert.equal(exportedReal.status, 0, exportedReal.stderr)
  const parsedReal = JSON.parse(exportedReal.stdout) as {
    endpoint: string
    oauth: { client_id: string; client_secret: string }
  }
  assert.equal(parsedReal.endpoint, 'https://mcp.example.com/mcp')
  assert.equal(parsedReal.oauth.client_secret, secretRecord.client_secret)

  // Explicit redirect-uri overrides --preset
  const overrideFile = path.join(secretsDir, 'claude-override.json')
  const createdOverride = rcm(
    ['client', 'create', 'Claude Custom', 'https://custom.example.com/cb', '--preset', 'claude', '--out', overrideFile, '--json'],
    cliEnv,
  )
  assert.equal(createdOverride.status, 0, createdOverride.stderr)
  const overrideJson = JSON.parse(createdOverride.stdout) as { redirect_uri: string; preset: string; endpoints: Record<string, string> }
  assert.equal(overrideJson.redirect_uri, 'https://custom.example.com/cb')
  assert.equal(overrideJson.preset, 'claude')
  assert.equal(overrideJson.endpoints.dsh, 'https://mcp.example.com/mcp/dsh')
})
