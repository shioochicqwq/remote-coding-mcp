import { chmodSync, lstatSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import type { Server } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertModelBrokerSocketPath, isWindowsNamedPipe } from './model-broker.js'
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
  const explicitSocket = args.socket ?? env.MODEL_BROKER_SOCKET
  const useSystemd = !args.socket && env.LISTEN_PID === String(process.pid) && env.LISTEN_FDS === '1'

  if (!useSystemd && !explicitSocket) {
    throw new Error('Provide --socket <path>, MODEL_BROKER_SOCKET, or systemd socket activation (LISTEN_FDS=1).')
  }

  const keys = resolveModelBrokerCredentials(args, env)
  const server = createUpstreamModelServer(keys, options.requestFetch)

  if (useSystemd) {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen({ fd: 3 }, () => {
        server.off('error', reject)
        resolve()
      })
    })
    return {
      server,
      mode: 'systemd',
      socketPath: null,
      close: async () => {
        await new Promise<void>((resolve) => {
          server.close(() => resolve())
          server.closeAllConnections()
        })
      },
    }
  }

  const socketPath = explicitSocket!
  assertModelBrokerSocketPath(socketPath)
  const namedPipe = isWindowsNamedPipe(socketPath)

  if (!namedPipe) {
    mkdirSync(path.dirname(socketPath), { recursive: true })
    try {
      const stat = lstatSync(socketPath)
      if (!stat.isSocket()) {
        throw new Error(`Refusing to overwrite non-socket file at ${socketPath}`)
      }
      unlinkSync(socketPath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, () => {
      server.off('error', reject)
      if (!namedPipe && platform !== 'win32') {
        try {
          chmodSync(socketPath, 0o600)
        } catch {
          // ignore if platform does not support chmod on socket
        }
      }
      resolve()
    })
  })

  return {
    server,
    mode: 'socket',
    socketPath,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
      if (!namedPipe) {
        try {
          const stat = lstatSync(socketPath)
          if (stat.isSocket()) unlinkSync(socketPath)
        } catch {
          // already removed
        }
      }
    },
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

const isEntryPoint = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (isEntryPoint) {
  void main()
}
