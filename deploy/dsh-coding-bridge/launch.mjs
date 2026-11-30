import { constants, accessSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const PROFILE = 'rcm-coding-mcp'
const BRIDGE = 'dsh-coding-mcp-bridge'
const PARETO = 'dsh-preset-pareto'
const RUNTIME_VERSION = '0.2.3-alpha.2'
const PARETO_VERSION = '0.2.1'
const manifest = (path) => JSON.parse(readFileSync(path, 'utf8'))

function absoluteEnv(name) {
  const value = process.env[name]
  if (!value || !isAbsolute(value)) throw new Error(`${name} must be an absolute path`)
  return value
}

function start() {
  const args = process.argv.slice(2)
  if (args[0] !== '--profile' || args[1] !== PROFILE ||
      (args.length !== 2 && (args.length !== 4 || args[2] !== '--preset' || args[3] !== 'pareto'))) {
    throw new Error(`usage: launch --profile ${PROFILE} [--preset pareto]`)
  }
  if (process.platform !== 'linux' || typeof process.execve !== 'function') {
    throw new Error('bridge requires Linux and the Node version supported by DSH')
  }
  const homeInput = absoluteEnv('DSH_HOME')
  const home = realpathSync(homeInput)
  const homeStat = lstatSync(homeInput)
  if (!homeStat.isDirectory() || homeStat.uid !== process.getuid() ||
      (homeStat.mode & 0o777) !== 0o700 || readdirSync(home).length !== 0) {
    throw new Error('DSH_HOME must be a fresh, empty, private (0700) directory owned by the bridge user')
  }
  const workspace = realpathSync(absoluteEnv('DSH_WORKSPACE'))
  if (!statSync(workspace).isDirectory() || realpathSync(process.cwd()) !== workspace) {
    throw new Error('DSH_WORKSPACE must be the existing working directory of the bridge')
  }
  const fromWorkspace = relative(workspace, home)
  if (fromWorkspace === '' || (fromWorkspace !== '..' && !fromWorkspace.startsWith(`..${sep}`) && !isAbsolute(fromWorkspace))) {
    throw new Error('DSH_HOME must be outside DSH_WORKSPACE')
  }

  const cli = realpathSync(absoluteEnv('DSH_CLI_PATH'))
  accessSync(cli, constants.R_OK)
  const dshDir = dirname(dirname(cli))
  const dsh = manifest(join(dshDir, 'package.json'))
  if (dsh.name !== '@deepseek-ai/dsh' || dsh.version !== RUNTIME_VERSION || cli !== join(dshDir, 'lib', 'bin.js')) {
    throw new Error(`DSH_CLI_PATH must point at @deepseek-ai/dsh@${RUNTIME_VERSION}/lib/bin.js`)
  }
  const pareto = realpathSync(absoluteEnv('DSH_PARETO_PATH'))
  const paretoManifest = manifest(join(pareto, 'package.json'))
  if (!statSync(pareto).isDirectory() || paretoManifest.name !== PARETO || paretoManifest.version !== PARETO_VERSION ||
      paretoManifest.exports?.['./batch-edit'] !== './src/batch-edit-tool.mjs') {
    throw new Error(`DSH_PARETO_PATH must point at the reviewed ${PARETO}@${PARETO_VERSION} package`)
  }

  const bundle = realpathSync(dirname(fileURLToPath(import.meta.url)))
  const profile = join(home, 'profiles', PROFILE)
  const modules = join(profile, 'node_modules')
  mkdirSync(modules, { recursive: true, mode: 0o700 })
  symlinkSync(bundle, join(modules, BRIDGE), 'dir')
  symlinkSync(pareto, join(modules, PARETO), 'dir')
  writeFileSync(join(profile, 'package.json'), JSON.stringify({
    name: `dsh-profile-${PROFILE}`,
    private: true,
    dependencies: { [BRIDGE]: `file:${bundle}`, [PARETO]: `file:${pareto}` },
    dsh: { profile: { bundles: [BRIDGE] } },
  }, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  const tmp = join(home, 'tmp')
  mkdirSync(tmp, { mode: 0o700 })

  // DSH loads its invoking directory's .env. Boot from the fresh private home,
  // not from a checkout; the Agent's cwd is set explicitly to the workspace.
  process.chdir(home)
  process.execve(process.execPath, [process.execPath, cli, '--profile', PROFILE], {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    LANG: 'C.UTF-8',
    HOME: home,
    TMPDIR: tmp,
    XDG_CONFIG_HOME: join(home, 'config'),
    XDG_CACHE_HOME: join(home, 'cache'),
    XDG_DATA_HOME: join(home, 'data'),
    DSH_HOME: home,
    DSH_WORKSPACE: workspace,
    DSH_TELEMETRY_DISABLED: '1',
  })
}

try {
  start()
} catch (error) {
  process.stderr.write(`dsh-coding-mcp-bridge: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
}
