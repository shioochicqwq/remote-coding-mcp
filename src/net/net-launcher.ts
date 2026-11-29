import { type ChildProcess, spawn } from 'node:child_process'
import os from 'node:os'

/**
 * In-sandbox launcher for `network: 'dependencies'` jobs.
 *
 * argv layout (after the script path):
 *   <bridgeModulePath> <mountedSocketPath> <command> [args...]
 *
 * It starts the loopback bridge in-process, then runs the requested command as a child with the
 * inherited stdio, and finally closes the bridge. It does not exec: exec would drop the bridge.
 * Any failure to start the bridge fails closed — the command is never run.
 *
 * The launcher runs with the trusted Node mount, outside the workspace, and only ever sees the
 * in-sandbox mount path (`/runtime/egress.sock`), never the host DATA_DIR path.
 */
const MAX_PATH_LENGTH = 4096
const SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP']

function fail(reason: string): never {
  process.stderr.write(`[rcm-egress] ${reason}\n`)
  process.exit(1)
}

function absolute(value: string | undefined, label: string): string {
  if (!value || value.length > MAX_PATH_LENGTH || !value.startsWith('/') || value.includes('\0')) {
    fail(`${label} must be an absolute sandbox path`)
  }
  return value
}

async function startBridge(modulePath: string, socketPath: string): Promise<import('./net-bridge.js').EgressBridgeHandle> {
  let module: typeof import('./net-bridge.js')
  try {
    module = (await import(modulePath)) as typeof import('./net-bridge.js')
  } catch {
    fail('the dependency proxy bridge could not be loaded')
  }
  try {
    return await module.startEgressBridge({ socketPath, host: '127.0.0.1' })
  } catch {
    fail('the dependency proxy bridge could not start')
  }
}

async function main(): Promise<void> {
  const [bridgeModule, socketPath, command, ...args] = process.argv.slice(2)
  const trustedModule = absolute(bridgeModule, 'the dependency bridge module')
  const mountedSocket = absolute(socketPath, 'the dependency proxy socket')
  if (!trustedModule.startsWith('/runtime/')) fail('the dependency bridge module must come from the runtime mount')
  const realCommand = absolute(command, 'the command')

  const bridge = await startBridge(trustedModule, mountedSocket)

  const child: ChildProcess = spawn(realCommand, args, { stdio: 'inherit', env: process.env })
  let finished = false
  const finish = (code: number): void => {
    if (finished) return
    finished = true
    void bridge.close().then(() => process.exit(code), () => process.exit(code))
  }
  for (const signal of SIGNALS) {
    process.on(signal, () => {
      try {
        child.kill(signal)
      } catch {
        // The child may already be gone; the exit handler still reports the status.
      }
    })
  }
  child.once('error', () => {
    fail('the requested command could not be started')
  })
  child.once('close', (code, signal) => {
    if (code !== null) {
      finish(code)
      return
    }
    const number = signal ? (os.constants.signals[signal] ?? 0) : 0
    finish(number > 0 ? 128 + number : 1)
  })
}

await main()
