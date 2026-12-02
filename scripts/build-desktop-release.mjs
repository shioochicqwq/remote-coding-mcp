// Native portable archive; no Electron, bundled browser or administrator install.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const platform = process.platform
if (!['darwin', 'win32'].includes(platform)) throw new Error('Build desktop archives on their native OS.')
if (!['x64', 'arm64'].includes(process.arch)) throw new Error('Unsupported desktop architecture.')
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const config = fs.readFileSync(path.join(root, 'dist', 'src', 'config.js'), 'utf8')
if (!/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(pkg.version) || !config.includes("SERVICE_VERSION = '" + pkg.version + "'")) throw new Error('Build/version mismatch.')
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'rcm-desktop-release-'))
const stage = path.join(work, 'package')
const extracted = path.join(work, 'smoke')
const output = path.join(root, 'release-artifacts')
const artifact = 'remote-coding-mcp-' + pkg.version + '-' + platform + '-' + process.arch + (platform === 'win32' ? '.zip' : '.tar.gz')
try {
  fs.mkdirSync(stage)
  fs.mkdirSync(path.join(stage, 'dist'))
  for (const entry of ['dist/src', 'dist/web', 'bin', 'docs', 'package.json', 'package-lock.json', 'README.md', 'README.en.md', 'LICENSE', 'SECURITY.md']) {
    fs.cpSync(path.join(root, entry), path.join(stage, entry), { recursive: true })
  }
  const npm = process.env.npm_execpath
  if (!npm || !path.isAbsolute(npm) || !npm.endsWith('.js')) throw new Error('Run via npm run build:desktop.')
  const npmrc = path.join(work, 'npmrc')
  fs.writeFileSync(npmrc, 'ignore-scripts=true\n')
  execFileSync(process.execPath, [npm, 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: stage, stdio: 'inherit', env: { ...process.env, npm_config_userconfig: npmrc, npm_config_allow_scripts: '' },
  })
  fs.rmSync(path.join(stage, 'node_modules', '.bin'), { recursive: true, force: true })
  fs.rmSync(path.join(stage, 'node_modules', '.cache'), { recursive: true, force: true })
  fs.writeFileSync(path.join(stage, 'rcm'), '#!/bin/sh\nset -eu\nROOT="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"\nexport RCM_CLI_ROOT="$ROOT"\nexec node "$ROOT/bin/rcm.mjs" "$@"\n', { mode: 0o755 })
  if (platform === 'win32') fs.writeFileSync(path.join(stage, 'rcm.cmd'), '@echo off\r\nsetlocal DisableDelayedExpansion\r\nset "RCM_CLI_ROOT=%~dp0"\r\nnode "%~dp0bin\\rcm.mjs" %*\r\nexit /b %errorlevel%\r\n')
  fs.writeFileSync(path.join(stage, 'MANIFEST'), [
    'name=remote-coding-mcp', 'version=' + pkg.version, 'platform=' + platform,
    'arch=' + process.arch, 'node_bundled=false', 'node_required=>=20.19.0', '',
  ].join('\n'))
  function inspect(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name)
      const rel = path.relative(stage, target).split(path.sep).join('/')
      if (entry.isSymbolicLink() || /(?:^|\/)(?:\.git|\.npm|\.npmrc|\.env|github-token|isolated-owner-password|id_rsa|id_ed25519)(?:\/|$)|\.(?:pem|key|log|env)$/i.test(rel)) throw new Error('Forbidden release path: ' + rel)
      if (entry.isDirectory()) inspect(target)
    }
  }
  inspect(stage)
  fs.mkdirSync(output, { recursive: true })
  const tar = platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : '/usr/bin/tar'
  const archive = path.join(output, artifact)
  execFileSync(tar, platform === 'win32' ? ['-a', '-cf', archive, '-C', stage, '.'] : ['-czf', archive, '-C', stage, '.'], { stdio: 'inherit' })
  fs.mkdirSync(extracted)
  execFileSync(tar, ['-xf', archive, '-C', extracted], { stdio: 'inherit' })
  for (const entry of ['index.html', 'styles.css', 'assets/app.js']) {
    if (!fs.statSync(path.join(extracted, 'dist', 'web', entry)).isFile()) throw new Error('Missing WebUI asset: ' + entry)
  }
  const version = execFileSync(process.execPath, [path.join(extracted, 'bin', 'rcm.mjs'), 'version', '--json'], { cwd: extracted, encoding: 'utf8', env: { ...process.env, RCM_CLI_ROOT: extracted } })
  if (JSON.parse(version).version !== pkg.version) throw new Error('Extracted CLI version mismatch.')
  const sha = createHash('sha256').update(fs.readFileSync(archive)).digest('hex')
  fs.writeFileSync(archive + '.sha256', sha + '  ' + artifact + '\n')
  console.log('Packaged and checked ' + archive)
} finally {
  fs.rmSync(work, { recursive: true, force: true })
}
