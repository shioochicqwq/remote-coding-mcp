import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { fstatSync } from 'node:fs'
import { createConnection, createServer, type Socket } from 'node:net'
import { constants } from 'node:os'
import type { Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import {
  assertWorkerSocket, decodeWorkerLaunch, encodeWorkerFrame, readWorkerFrames, WorkerFrame,
  workerCanonicalDirectory, workerWithin, WORKER_HEADER_TIMEOUT_MS, WORKER_JOB_TIMEOUT_MS, WORKER_LAUNCH_ENV,
  WORKER_MAX_FRAME_DATA, WORKER_MAX_SESSIONS, WORKER_MAX_STREAM_BYTES, WORKER_MAX_STREAM_FRAMES, WORKER_SOCKET_ENV,
} from './worker-rpc.js'

const TERMINAL_GRACE_MS = 3_000
const FAILURE_EXIT = 125

function send(socket: Socket, type: WorkerFrame, payload?: Buffer): boolean {
  return !socket.destroyed && socket.writable && socket.write(encodeWorkerFrame(type, payload))
}

function exitStatus(code: number | null, signal: NodeJS.Signals | null): number {
  return code ?? (signal === null ? 1 : 128 + constants.signals[signal])
}

function killGroup(pid?: number): void {
  if (pid === undefined || pid <= 0) return
  // Each child is the leader of a fresh Linux session/process group. The daemon
  // can reap the direct child, not arbitrary descendants (or deliberate setsid
  // escapes). The service's independent cgroup is the shutdown fallback.
  try { process.kill(-pid, 'SIGKILL') } catch { /* already gone */ }
}

function servePeer(socket: Socket, roots: readonly string[]): { stop(): void; done: Promise<void> } {
  let child: ChildProcessWithoutNullStreams | undefined
  let childClosed: Promise<void> | undefined
  let state: 'launch' | 'running' | 'stopping' | 'terminal' = 'launch'
  let cancelled = false
  let disconnected = false
  let failure = false
  let stdinEnded = false
  let stdinWaiting = false
  let stdinBytes = 0
  let stdinFrames = 0
  let outputBytes = 0
  let outputFrames = 0
  let launchTimer: NodeJS.Timeout | undefined
  let jobTimer: NodeJS.Timeout | undefined
  let flushTimer: NodeJS.Timeout | undefined

  function terminal(code: number): void {
    if (state === 'terminal') return
    state = 'terminal'
    clearTimeout(launchTimer)
    clearTimeout(jobTimer)
    if (disconnected || socket.destroyed || !socket.writable) socket.destroy()
    else {
      socket.end(failure ? encodeWorkerFrame(WorkerFrame.Failure) : encodeWorkerFrame(WorkerFrame.Exit, Buffer.from([code])))
      flushTimer = setTimeout(() => socket.destroy(), TERMINAL_GRACE_MS)
    }
  }

  function stop(): void {
    if (state === 'stopping' || state === 'terminal') return
    state = 'stopping'
    if (!child) terminal(FAILURE_EXIT)
    else {
      killGroup(child.pid)
      child.stdin.destroy()
      // A failed/cancelled peer may not be reading. Don't wait on buffered
      // pipes, but keep the slot until libuv has reaped the direct child.
      child.stdout.destroy()
      child.stderr.destroy()
    }
  }

  function fail(): void {
    failure = true
    stop()
  }

  function disconnect(): void {
    disconnected = true
    stop()
    socket.destroy()
  }

  const closed = new Promise<void>(resolve => socket.once('close', resolve))
  socket.on('error', disconnect)
  socket.on('end', disconnect)
  socket.once('close', disconnect)
  launchTimer = setTimeout(fail, WORKER_HEADER_TIMEOUT_MS)

  const receive = async () => {
    try {
      for await (const { type, payload } of readWorkerFrames(socket)) {
        if (state === 'terminal') break
        if (state === 'launch') {
          if (type !== WorkerFrame.Launch) throw new Error()
          const request = decodeWorkerLaunch(payload)
          const cwd = workerCanonicalDirectory(request.cwd)
          if (!roots.some(root => workerWithin(root, cwd))) throw new Error()
          clearTimeout(launchTimer)
          const launched = spawn(request.file, request.args, {
            cwd, env: request.env, shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
          })
          child = launched
          state = 'running'
          // The control service owns cancellation/deadlines for delegated Agent turns.
          if (request.lifetime !== 'managed') jobTimer = setTimeout(fail, WORKER_JOB_TIMEOUT_MS)
          childClosed = new Promise(resolve => launched.once('close', (code, signal) => {
            terminal(cancelled ? exitStatus(null, 'SIGTERM') : exitStatus(code, signal))
            resolve()
          }))
          launched.once('spawn', () => { if (state === 'running') send(socket, WorkerFrame.Ready) })
          launched.once('error', fail)
          launched.once('exit', () => killGroup(launched.pid))
          // A command may close stdin while continuing to write output.
          launched.stdin.on('error', () => {})
          const forward = (kind: WorkerFrame) => (data: Buffer) => {
            if (state !== 'running') return
            outputBytes += data.length
            if (outputBytes > WORKER_MAX_STREAM_BYTES) { fail(); return }
            for (let offset = 0; offset < data.length; offset += WORKER_MAX_FRAME_DATA) {
              if (++outputFrames > WORKER_MAX_STREAM_FRAMES) { fail(); return }
              if (!send(socket, kind, data.subarray(offset, offset + WORKER_MAX_FRAME_DATA))) {
                launched.stdout.pause()
                launched.stderr.pause()
              }
            }
          }
          launched.stdout.on('data', forward(WorkerFrame.Stdout)).on('error', fail)
          launched.stderr.on('data', forward(WorkerFrame.Stderr)).on('error', fail)
          socket.on('drain', () => {
            if (state !== 'running') return
            launched.stdout.resume()
            launched.stderr.resume()
          })
          continue
        }
        if (state === 'stopping') continue
        if (type === WorkerFrame.Cancel) {
          cancelled = true
          stop()
        } else if (type === WorkerFrame.StdinEnd && !stdinEnded && !stdinWaiting) {
          stdinEnded = true
          if (child?.stdin.writable) child.stdin.end()
        } else if (type === WorkerFrame.Stdin && !stdinEnded && !stdinWaiting) {
          stdinBytes += payload.length
          if (stdinBytes > WORKER_MAX_STREAM_BYTES || ++stdinFrames > WORKER_MAX_STREAM_FRAMES) throw new Error()
          // Only one frame can be awaiting delivery; keep reading the socket so
          // cancellation can overtake a write blocked on the child's stdin.
          stdinWaiting = true
          const ack = () => {
            stdinWaiting = false
            if (state === 'running') send(socket, WorkerFrame.StdinAck)
          }
          if (child?.stdin.writable) child.stdin.write(payload, ack)
          else ack()
        } else throw new Error()
      }
    } catch {
      fail()
    }
  }
  const done = (async () => {
    try {
      await Promise.all([receive(), closed])
      await childClosed
    } finally {
      clearTimeout(flushTimer)
    }
  })()
  return { stop: disconnect, done }
}

function daemonRoots(argv: readonly string[]): string[] {
  let workspace: string | undefined
  let scratch: string | undefined
  for (let i = 0; i < argv.length; i += 2) {
    const value = argv[i + 1]
    if (!value) throw new Error()
    if (argv[i] === '--workspace-root' && workspace === undefined) workspace = value
    else if (argv[i] === '--scratch-root' && scratch === undefined) scratch = value
    else throw new Error()
  }
  const scratchEnv = process.env.RCM_WORKER_SCRATCH_DIR
  if (!workspace || (scratch !== undefined && scratchEnv !== undefined && scratch !== scratchEnv)) throw new Error()
  scratch ??= scratchEnv
  const roots = [workerCanonicalDirectory(workspace)]
  if (scratch !== undefined) {
    scratch = workerCanonicalDirectory(scratch)
    if (workerWithin(workspace, scratch) || workerWithin(scratch, workspace)) throw new Error()
    roots.push(scratch)
  }
  return roots
}

async function daemonMain(argv: readonly string[]): Promise<void> {
  const privatePids = argv.includes('--private-pids')
  const listenPid = process.env.LISTEN_PID ?? ''
  // systemd sets LISTEN_PID in the manager's namespace. In explicitly
  // configured PrivatePIDs mode this process is PID 1 in its own namespace,
  // and the manager PID may not be visible via the service's /proc.
  const activationPidOk = privatePids ? process.pid === 1 && /^[1-9][0-9]{0,9}$/u.test(listenPid) : listenPid === String(process.pid)
  if (process.platform !== 'linux' || !process.getuid?.() || !process.geteuid?.() ||
      !activationPidOk || process.env.LISTEN_FDS !== '1' ||
      (privatePids && process.env.LISTEN_FDNAMES !== 'rcm-worker') || !fstatSync(3).isSocket()) throw new Error()
  const privatePidsIndex = argv.indexOf('--private-pids')
  const roots = daemonRoots(privatePids ? [...argv.slice(0, privatePidsIndex), ...argv.slice(privatePidsIndex + 1)] : argv)
  delete process.env.LISTEN_PID
  delete process.env.LISTEN_FDS
  delete process.env.LISTEN_FDNAMES

  const sessions = new Set<ReturnType<typeof servePeer>>()
  let serving = false
  const server = createServer({ allowHalfOpen: true }, socket => {
    if (!serving || sessions.size >= WORKER_MAX_SESSIONS) { socket.destroy(); return }
    const session = servePeer(socket, roots)
    sessions.add(session)
    void session.done.finally(() => sessions.delete(session))
  })
  function stop(): void {
    serving = false
    server.close()
    for (const session of sessions) session.stop()
  }
  const onError = () => {
    process.exitCode = 1
    process.stderr.write('Worker daemon stopped unexpectedly.\n')
    stop()
  }
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen({ fd: 3 }, () => {
      server.off('error', reject)
      server.on('error', onError)
      // libuv reports TCP as an address object and an inherited Unix pipe as
      // null. The systemd manager is trusted to supply the protected socket.
      if (server.address() !== null) { server.close(); reject(new Error()); return }
      serving = true
      resolve()
    })
  })
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  await new Promise<void>(resolve => server.once('close', resolve))
  await Promise.all([...sessions].map(session => session.done))
  process.off('SIGTERM', stop)
  process.off('SIGINT', stop)
}

async function shimMain(): Promise<number> {
  const launch = process.env[WORKER_LAUNCH_ENV]
  const endpoint = process.env[WORKER_SOCKET_ENV]
  delete process.env[WORKER_LAUNCH_ENV]
  delete process.env[WORKER_SOCKET_ENV]
  if (!launch || !endpoint) throw new Error()
  const request = decodeWorkerLaunch(launch)
  assertWorkerSocket(endpoint)
  const socket = createConnection(endpoint)
  let cancellation: NodeJS.Signals | undefined
  let releaseOutput: (() => void) | undefined
  const abandonOutput = () => releaseOutput?.()
  function writeOutput(stream: Writable, payload: Buffer): Promise<void> {
    return new Promise((resolve, reject) => {
      // At most one write can be waiting. A shared pending Promise.race
      // would retain a continuation for every output frame until shutdown.
      releaseOutput = resolve
      stream.write(payload, err => {
        releaseOutput = undefined
        if (err) reject(err)
        else resolve()
      })
    })
  }
  let requestSent = false
  let receivedReady = false
  let stdinWaiting = false
  let stdinEnded = false
  let stdinDone = false
  let pending: Buffer | undefined
  let sentBytes = 0
  let sentFrames = 0
  let receivedBytes = 0
  let receivedFrames = 0
  let exit: number | undefined
  let cancelTimer: NodeJS.Timeout | undefined

  const destroy = () => {
    abandonOutput()
    socket.destroy()
  }
  function cancel(signal: NodeJS.Signals): void {
    if (cancellation) return
    cancellation = signal
    abandonOutput()
    process.stdin.pause()
    if (requestSent) send(socket, WorkerFrame.Cancel)
    cancelTimer = setTimeout(destroy, TERMINAL_GRACE_MS)
  }
  const onTerm = () => cancel('SIGTERM')
  const onInt = () => cancel('SIGINT')
  const onHup = () => cancel('SIGHUP')
  process.on('SIGTERM', onTerm)
  process.on('SIGINT', onInt)
  process.on('SIGHUP', onHup)
  socket.on('error', destroy)
  socket.once('close', abandonOutput)
  process.stdin.on('error', destroy)
  process.stdout.on('error', destroy)
  process.stderr.on('error', destroy)
  process.stdin.pause()

  function feed(): void {
    if (!receivedReady || stdinWaiting || stdinDone || cancellation || exit !== undefined) return
    if (pending?.length) {
      const payload = pending.subarray(0, WORKER_MAX_FRAME_DATA)
      pending = pending.length === payload.length ? undefined : pending.subarray(payload.length)
      sentBytes += payload.length
      if (sentBytes > WORKER_MAX_STREAM_BYTES || ++sentFrames > WORKER_MAX_STREAM_FRAMES) { destroy(); return }
      stdinWaiting = true
      send(socket, WorkerFrame.Stdin, payload)
    } else if (stdinEnded) {
      stdinDone = true
      send(socket, WorkerFrame.StdinEnd)
    } else process.stdin.resume()
  }
  function onInput(data: Buffer): void {
    process.stdin.pause()
    pending = data
    feed()
  }
  function onInputEnd(): void { stdinEnded = true; feed() }
  process.stdin.on('data', onInput)
  process.stdin.once('end', onInputEnd)
  socket.once('connect', () => {
    requestSent = true
    send(socket, WorkerFrame.Launch, Buffer.from(launch))
    if (cancellation) send(socket, WorkerFrame.Cancel)
  })
  const startup = setTimeout(destroy, WORKER_HEADER_TIMEOUT_MS + TERMINAL_GRACE_MS)
  const lifetime = request.lifetime === 'managed' ? undefined :
    setTimeout(destroy, WORKER_JOB_TIMEOUT_MS + WORKER_HEADER_TIMEOUT_MS + TERMINAL_GRACE_MS)
  try {
    for await (const { type, payload } of readWorkerFrames(socket)) {
      if (exit !== undefined) throw new Error()
      if (type === WorkerFrame.Ready && !receivedReady) {
        receivedReady = true
        clearTimeout(startup)
        feed()
      } else if (type === WorkerFrame.StdinAck && stdinWaiting && receivedReady) {
        stdinWaiting = false
        feed()
      } else if ((type === WorkerFrame.Stdout || type === WorkerFrame.Stderr) && receivedReady) {
        receivedBytes += payload.length
        if (receivedBytes > WORKER_MAX_STREAM_BYTES || ++receivedFrames > WORKER_MAX_STREAM_FRAMES) throw new Error()
        if (!cancellation && !socket.destroyed) await writeOutput(type === WorkerFrame.Stdout ? process.stdout : process.stderr, payload)
      } else if (type === WorkerFrame.Exit && (receivedReady || cancellation)) {
        exit = payload[0]
        process.stdin.pause()
      } else throw new Error()
    }
    if (exit === undefined) throw new Error()
    return cancellation ? exitStatus(null, cancellation) : exit
  } finally {
    destroy()
    clearTimeout(startup)
    clearTimeout(lifetime)
    clearTimeout(cancelTimer)
    process.stdin.pause()
    process.stdin.off('data', onInput)
    process.stdin.off('end', onInputEnd)
    process.off('SIGTERM', onTerm)
    process.off('SIGINT', onInt)
    process.off('SIGHUP', onHup)
  }
}

const [mode, ...args] = process.argv.slice(2)
try {
  if (mode === 'serve') await daemonMain(args)
  else if (mode === 'shim' && args.length === 0) process.exitCode = await shimMain()
  else throw new Error()
} catch {
  // Do not reflect command paths, arguments, env, socket paths or Node errors.
  process.stderr.write(mode === 'serve' ? 'Worker daemon could not start.\n' : 'Worker launch or transport failed.\n')
  process.exitCode = mode === 'serve' ? 1 : FAILURE_EXIT
}
