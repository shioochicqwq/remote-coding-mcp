import fs from 'node:fs'
import { assertWindowsPrivateFile, assertWindowsPrivatePaths, takeWindowsForegroundLock } from '../platform/windows-acl.js'
import { booleanFlag, parseFlags, unknownPositionals } from './args.js'
import { LAYOUT_FLAGS, layoutFromFlags } from './flags.js'
import { readEnvFile } from './layout.js'
import { CliError, isRoot } from './util.js'

/** Foreground service for native Termux; never silently switches to development auth. */
export async function runServe(argv: readonly string[]): Promise<number> {
  const parsed = parseFlags(argv, { ...LAYOUT_FLAGS, help: 'boolean' })
  if (booleanFlag(parsed.flags, 'help')) {
    console.log('Usage: rcm serve [--prefix DIR] [--etc DIR] [--var DIR]')
    return 0
  }
  if (parsed.positional.length) unknownPositionals('serve', parsed.positional)
  const windows = process.platform === 'win32'
  if ((!windows && process.platform !== 'android') || isRoot()) throw new CliError('rcm serve is for native Termux or experimental non-elevated Windows.')
  const layout = layoutFromFlags(parsed.flags)
  let release: (() => void) | undefined
  if (windows) {
    assertWindowsPrivatePaths([layout.etc, layout.varRoot, layout.dataDir, layout.workspaceDir, layout.clientsDir])
    for (const filename of [layout.envFile, layout.githubTokenFile, layout.ownerPasswordFile]) assertWindowsPrivateFile(filename)
    release = takeWindowsForegroundLock(layout.varRoot)
  }
  try {
    const values = readEnvFile(layout.envFile)
    if (values.DEPLOYMENT_PROFILE !== 'isolated' || values.AUTH_MODE !== 'oauth21' ||
        values.EXEC_BACKEND !== 'local' || values.ALLOW_UNSANDBOXED_EXEC !== '1') {
      throw new CliError('Run rcm setup --full-access first; foreground service requires configured OAuth and explicit full access.')
    }
    if (windows && (values.ALLOW_WINDOWS_OAUTH !== '1' || values.DATA_DIR !== layout.dataDir ||
        values.WORKSPACE_DIR !== layout.workspaceDir || values.OAUTH_CLIENT_REGISTRY !== layout.clientsDir)) {
      throw new CliError('Run rcm setup --experimental-windows --full-access with the same layout first.')
    }
    for (const [key, value] of Object.entries(values)) process.env[key] = value
    delete process.env.CREDENTIALS_DIRECTORY
    // Do not inherit a protected-branch override or alternate GitHub API from the shell.
    process.env.ALLOW_PROTECTED_BRANCH_PUSH = '0'
    process.env.GITHUB_API_BASE_URL = 'https://api.github.com'
    const githubToken = fs.readFileSync(layout.githubTokenFile, 'utf8').trim()
    const oauthAdminPassword = fs.readFileSync(layout.ownerPasswordFile, 'utf8').trim()
    if (!githubToken || oauthAdminPassword.length < 32) throw new CliError('Missing or invalid configured credentials; re-run setup.')
    delete process.env.GITHUB_TOKEN
    delete process.env.OAUTH_ADMIN_PASSWORD
    const { loadConfig } = await import('../config.js')
    const { startRemoteCodingServer } = await import('../server.js')
    const running = await startRemoteCodingServer(loadConfig({ githubToken, oauthAdminPassword,
      ...(windows ? { allowWindowsOAuth: true, runtimeProvider: 'native' as const, runtimeToolMode: 'compatible' as const, enabledRuntimeProviders: ['native' as const], runtimeInstallPath: '', runtimeInstallPaths: {}, modelBrokerSocket: '' } : {}),
    }))
    console.log('WARNING: Jobs share the current OS account, files and network; no execution sandbox.')
    console.log(`RCM listening on ${running.baseUrl}/mcp (Ctrl+C to stop)`)
    await new Promise<void>((resolve, reject) => {
      let stopping = false
      const stop = () => {
        if (stopping) return
        stopping = true
        process.removeListener('SIGINT', stop)
        process.removeListener('SIGTERM', stop)
        running.close().then(resolve, reject)
      }
      process.on('SIGINT', stop)
      process.on('SIGTERM', stop)
    })
    return 0
  } finally { release?.() }
}
