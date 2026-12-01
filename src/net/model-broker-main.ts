import { chmodSync, fstatSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import type { Server } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertModelBrokerSocketPath } from './model-broker.js'
import { createUpstreamModelServer, type ModelCredentials } from './upstream-models.js'

const KEY_PATTERN = /^[\x21-\x7e]{16,1024}$/

export interface ParsedBrokerArgs {
  socket?: string
  deepseekKeyFile?: string
  openaiKeyFile?: string
}

export function parseModelBrokerArgs(argv: readonly string[]): ParsedBrokerArgs {
  const parsed: ParsedBrokerArgs = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`)
      i += 1
      return argv[i]
    }
    if (arg === '--socket') {
      parsed.socket = next()
    } else if (arg.startsWith('--socket=')) {
      parsed.socket = arg.slice('--socket='.length)
    } else if (arg === '--deepseek-key-file') {
      parsed.deepseekKeyFile = next()
    } else if (arg.startsWith('--deepseek-key-file=')) {
      parsed.deepseekKeyFile = arg.slice('--deepseek-key-file='.length)
    } else if (arg === '--openai-key-file' || arg === '--cpa-key-file') {
      parsed.openaiKeyFile = next()
    } else if (arg.startsWith('--openai-key-file=')) {
      parsed.openaiKeyFile = arg.slice('--openai-key-file='.length)
    } else if (arg.startsWith('--cpa-key-file=')) {
      parsed.openaiKeyFile = arg.slice('--cpa-key-file='.length)
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  return parsed
}

function readKeyFile(filePath: string): string {
  const value = readFileSync(filePath, 'utf8').trimEnd()
  if (!KEY_PATTERN.test(value)) throw new Error('Invalid credential')
  return value
}

function validateKeyValue(value: string): string {
  const trimmed = value.trimEnd()
  if (!KEY_PATTERN.test(trimmed)) throw new Error('Invalid credential')
  return trimmed
}

export function resolveModelBrokerCredentials(
  args: ParsedBrokerArgs,
  env: NodeJS.ProcessEnv = process.env,
): ModelCredentials {
  const credDir = env.CREDENTIALS_DIRECTORY
  const validCredDir = credDir && path.isAbsolute(credDir) ? credDir : null

  let deepseek: string | undefined
  if (args.deepseekKeyFile) {
    deepseek = readKeyFile(args.deepseekKeyFile)
  } else if (validCredDir) {
    try {
      deepseek = readKeyFile(path.join(validCredDir, 'deepseek-api-key'))
    } catch {
      // fall through to env
    }
  }
  if (!deepseek) {
    const fromEnv = env.DEEPSEEK_API_KEY ?? env.RCM_DEEPSEEK_API_KEY
    if (fromEnv) deepseek = validateKeyValue(fromEnv)
  }

  let cpa: string | undefined
  if (args.openaiKeyFile) {
    cpa = readKeyFile(args.openaiKeyFile)
  } else if (validCredDir) {
    try {
      cpa = readKeyFile(path.join(validCredDir, 'cpa-api-key'))
    } catch {
      // fall through to env
    }
  }
  if (!cpa) {
    const fromEnv = env.CPA_API_KEY ?? env.OPENAI_API_KEY ?? env.RCM_CPA_API_KEY
    if (fromEnv) cpa = validateKeyValue(fromEnv)
  }

  if (!deepseek || !cpa) {
    throw new Error('Missing model broker credentials.')
  }
  return { deepseek, cpa }
}

function resolveSystemdCredentials(args: ParsedBrokerArgs, env: NodeJS.ProcessEnv): ModelCredentials {
  const dir = env.CREDENTIALS_DIRECTORY
  if (!dir || !path.isAbsolute(dir) || args.deepseekKeyFile !== undefined || args.openaiKeyFile !== undefined) {
    throw new Error('Systemd activation requires credentials from CREDENTIALS_DIRECTORY only.')
  }
  return {
    deepseek: readKeyFile(path.join(dir, 'deepseek-api-key')),
    cpa: readKeyFile(path.join(dir, 'cpa-api-key')),
  }
}

function privateSocketPath(configured: string): string {
  const uid = process.getuid?.()
  if (uid === undefined || path.normalize(configured) !== configured || configured.endsWith(path.sep)) {
    throw new Error('Standalone broker requires a normalized Unix socket path.')
  }
  const dir = path.dirname(configured)
  if (realpathSync.native(dir) !== dir) {
    throw new Error('Standalone broker socket directory must use its canonical path, without symlinks.')
  }
  const stat = lstatSync(dir)
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o777) !== 0o700) {
    throw new Error('Standalone broker requires a private (0700) socket directory owned by its user.')
  }
  // An untrusted writer to any ancestor could otherwise replace the private directory.
  // Sticky shared directories, such as /tmp, protect entries owned by root or by us.
  for (let ancestor = path.dirname(dir); ; ancestor = path.dirname(ancestor)) {
    const parent = lstatSync(ancestor)
    if (!parent.isDirectory() || (parent.uid !== uid && parent.uid !== 0) ||
        ((parent.mode & 0o022) !== 0 && (parent.mode & 0o1000) === 0)) {
      throw new Error('Standalone broker socket directory has an untrusted ancestor.')
    }
    if (path.dirname(ancestor) === ancestor) break
  }
  return path.join(dir, path.basename(configured))
}

function closeBrokerServer(server: Server): Promise<void> {
  return new Promise<void>((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections()
  })
}

export interface StartedModelBroker {
  server: Server
  mode: 'systemd' | 'socket'
  socketPath: string | null
  close(): Promise<void>
}

export async function startModelBroker(options: {
  argv?: readonly string[]
  env?: NodeJS.ProcessEnv
  requestFetch?: typeof fetch
  platform?: NodeJS.Platform
} = {}): Promise<StartedModelBroker> {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const args = parseModelBrokerArgs(options.argv ?? [])
  const activationRequested = env.LISTEN_PID !== undefined || env.LISTEN_FDS !== undefined
  let socketPath: string | null = null
  let keys: ModelCredentials

  if (activationRequested) {
    if (platform !== 'linux' || env.LISTEN_PID !== String(process.pid) || env.LISTEN_FDS !== '1' || args.socket !== undefined) {
      throw new Error('Invalid systemd socket activation configuration.')
    }
    keys = resolveSystemdCredentials(args, env)
    if (!fstatSync(3).isSocket()) throw new Error('Systemd activation requires a Unix socket.')
  } else {
    const explicitSocket = args.socket ?? env.MODEL_BROKER_SOCKET
    if (!explicitSocket) {
      throw new Error('Provide --socket <path>, MODEL_BROKER_SOCKET, or systemd socket activation (LISTEN_FDS=1).')
    }
    assertModelBrokerSocketPath(explicitSocket, platform)
    socketPath = privateSocketPath(explicitSocket)
    keys = resolveModelBrokerCredentials(args, env)
  }

  const server = createUpstreamModelServer(keys, options.requestFetch)
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      const onListening = () => {
        server.off('error', reject)
        try {
          if (socketPath === null) {
            // Node reports an address object for TCP. An inherited Unix socket has no
            // Node-managed path and reports null (a directly bound Unix socket reports a string).
            const address = server.address()
            if (address !== null && typeof address === 'object') {
              throw new Error('Systemd activation requires a Unix socket.')
            }
          } else {
            chmodSync(socketPath, 0o600)
          }
          resolve()
        } catch (err) {
          reject(err)
        }
      }
      // Refuse existing paths (including stale sockets); let Node clean up only a socket it created.
      if (socketPath === null) server.listen({ fd: 3 }, onListening)
      else server.listen(socketPath, onListening)
    })
  } catch (err) {
    if (server.listening) await closeBrokerServer(server)
    throw err
  }
  return {
    server,
    mode: activationRequested ? 'systemd' : 'socket',
    socketPath,
    close: () => closeBrokerServer(server),
  }
}

async function main(): Promise<void> {
  try {
    const started = await startModelBroker({ argv: process.argv.slice(2) })
    started.server.on('error', () => {
      console.error(
        started.mode === 'systemd'
          ? 'Model broker could not listen on its systemd socket.'
          : 'Model broker socket error.',
      )
      process.exitCode = 1
    })
    const stop = () => {
      void started.close()
    }
    process.once('SIGTERM', stop)
    process.once('SIGINT', stop)
  } catch {
    console.error('Model broker startup configuration or credentials are invalid.')
    process.exitCode = 1
  }
}

function isEntryPoint(argvPath: string | undefined): boolean {
  if (!argvPath) return false
  try {
    return realpathSync.native(argvPath) === realpathSync.native(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isEntryPoint(process.argv[1])) {
  void main()
}
