import { lstatSync, realpathSync, statSync } from 'node:fs'
import type { Socket } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export interface WorkerLaunchConfig {
  socketPath: string
  workspaceDir: string
  /** Defaults to the same absolute path as workspaceDir. Only cwd is mapped. */
  workerWorkspaceDir?: string
  /** A second allowed cwd root, at the same absolute path on both sides. */
  scratchDir?: string
}

interface WorkerRequest {
  file: string
  args: string[]
  cwd: string
  lifetime?: 'managed'
  env: Record<string, string>
}

export const WORKER_LAUNCH_ENV = 'RCM_WORKER_LAUNCH'
export const WORKER_SOCKET_ENV = 'RCM_WORKER_SOCKET_PATH'
const MAX_HEADER = 64 * 1024 // Also below Linux's per-environment-string limit.
const MAX_ENV = 32 * 1024
const MAX_STRING = 16 * 1024
export const WORKER_MAX_FRAME_DATA = 64 * 1024
export const WORKER_MAX_STREAM_FRAMES = 128 * 1024 // A byte cap alone allows excessive 1-byte-frame overhead.
export const WORKER_MAX_STREAM_BYTES = 80 * 1024 * 1024 // Bounded, with room for a 64 MiB pack.
export const WORKER_HEADER_TIMEOUT_MS = 5_000
export const WORKER_JOB_TIMEOUT_MS = 30 * 60 * 1000
export const WORKER_MAX_SESSIONS = 8

// One connection = one launch. Header is type (u8) and payload size (u32 BE).
export const enum WorkerFrame {
  Launch = 1, Stdin, StdinEnd, Cancel,
  Ready = 16, StdinAck, Stdout, Stderr, Exit, Failure,
}

export interface Frame {
  type: WorkerFrame
  payload: Buffer
}

export function workerAbsolutePath(value: unknown): string {
  if (typeof value !== 'string' || !value.startsWith('/') || value === '/' || value.endsWith('/') ||
      Buffer.byteLength(value) >= 4096 || /[\x00-\x1f\x7f]/u.test(value) || path.posix.normalize(value) !== value) {
    throw new Error('Expected a normalized absolute worker path.')
  }
  return value
}

export function workerWithin(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(`${root}/`)
}

export function workerCanonicalDirectory(value: string): string {
  const dir = workerAbsolutePath(value)
  try {
    if (realpathSync.native(dir) === dir && statSync(dir).isDirectory()) return dir
  } catch { /* fail closed with a generic diagnostic */ }
  throw new Error('Worker directory must exist at its canonical path.')
}

function validString(value: unknown): value is string {
  return typeof value === 'string' && !value.includes('\0') && Buffer.byteLength(value) <= MAX_STRING
}

function workerEnv(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid worker environment.')
  const env: Record<string, string> = Object.create(null)
  let count = 0
  let bytes = 0
  for (const [key, val] of Object.entries(value)) {
    if (val === undefined) continue // The same semantics as child_process.spawn's env option.
    if (++count > 128 || !/^[a-z_][a-z0-9_]{0,127}$/iu.test(key) || !validString(val) ||
        /^(?:GITHUB_TOKEN|GH_TOKEN|OAUTH_ADMIN_PASSWORD|CREDENTIALS_DIRECTORY|RCM_WORKER_LAUNCH|RCM_WORKER_SOCKET_PATH|LISTEN_PID|LISTEN_FDS|LISTEN_FDNAMES)$/iu.test(key)) {
      throw new Error('Invalid worker environment.')
    }
    bytes += Buffer.byteLength(key) + Buffer.byteLength(val) + 2
    if (bytes > MAX_ENV) throw new Error('Worker environment exceeds its limit.')
    env[key] = val
  }
  return env
}

function workerRequest(value: unknown): WorkerRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid worker launch.')
  const { file, args, cwd, env, lifetime, ...extra } = value as Record<string, unknown>
  if (Object.keys(extra).length !== 0 || (lifetime !== undefined && lifetime !== 'managed') || !Array.isArray(args) || args.length > 256) throw new Error('Invalid worker launch.')
  let bytes = 0
  for (const arg of args) {
    if (!validString(arg)) throw new Error('Invalid worker argument.')
    bytes += Buffer.byteLength(arg) + 1
    if (bytes > MAX_HEADER) throw new Error('Worker arguments exceed their limit.')
  }
  return { file: workerAbsolutePath(file), args: [...args], cwd: workerAbsolutePath(cwd), env: workerEnv(env), lifetime }
}

export function decodeWorkerLaunch(value: string | Buffer): WorkerRequest {
  const size = typeof value === 'string' ? Buffer.byteLength(value) : value.length
  if (size === 0 || size > MAX_HEADER) throw new Error('Invalid worker launch size.')
  try {
    return workerRequest(JSON.parse(typeof value === 'string' ? value : new TextDecoder('utf-8', { fatal: true }).decode(value)))
  } catch { throw new Error('Invalid worker launch.') }
}

function workerSocketPath(value: string): string {
  const socket = workerAbsolutePath(value)
  // Linux sockaddr_un has 108 bytes including the terminating NUL.
  if (Buffer.byteLength(socket) >= 108) throw new Error('Worker socket path exceeds its limit.')
  return socket
}

/** Filesystem DAC is the control identity check. No worker-owned bind or reconnect fallback. */
export function assertWorkerSocket(value: string): void {
  const socket = workerSocketPath(value)
  const uid = process.getuid?.()
  if (process.platform !== 'linux' || uid === undefined) throw new Error('Worker RPC requires Linux.')
  try {
    const parent = path.posix.dirname(socket)
    const dir = lstatSync(parent)
    const endpoint = lstatSync(socket)
    if (!dir.isDirectory() || dir.uid !== 0 || (dir.mode & 0o777) !== 0o710 ||
        !endpoint.isSocket() || endpoint.uid !== uid || (endpoint.mode & 0o777) !== 0o600) throw new Error()
    for (let ancestor = path.posix.dirname(parent); ; ancestor = path.posix.dirname(ancestor)) {
      const stat = lstatSync(ancestor)
      // A sticky root-owned shared directory protects its trusted-owned child entry.
      if (!stat.isDirectory() || (stat.uid !== 0 && stat.uid !== uid) ||
          ((stat.mode & 0o022) !== 0 && !(stat.uid === 0 && (stat.mode & 0o1000) !== 0))) throw new Error()
      if (ancestor === '/') break
    }
  } catch { throw new Error('Worker socket is unavailable or not protected for the control UID.') }
}

/** Spawn this with pipes as usual. Pass only deliberate, credential-free runtime options. */
export function wrapWorkerLaunch(
  config: WorkerLaunchConfig,
  command: string,
  args: readonly string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; lifetime?: 'managed' },
): { file: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv } {
  if (process.platform !== 'linux') throw new Error('Worker RPC requires Linux.')
  const workspace = workerAbsolutePath(config.workspaceDir)
  const workerWorkspace = workerAbsolutePath(config.workerWorkspaceDir ?? workspace)
  const scratch = config.scratchDir === undefined ? undefined : workerAbsolutePath(config.scratchDir)
  if (scratch !== undefined && [workspace, workerWorkspace].some(root => workerWithin(root, scratch) || workerWithin(scratch, root))) {
    throw new Error('Worker workspace and scratch directories must be disjoint.')
  }
  const cwd = workerCanonicalDirectory(opts.cwd)
  let destination: string
  if (workerWithin(workspace, cwd)) destination = workerWorkspace + cwd.slice(workspace.length)
  else if (scratch !== undefined && workerWithin(scratch, cwd)) destination = cwd
  else throw new Error('Worker cwd is outside the configured workspace and scratch roots.')
  const launch = JSON.stringify(workerRequest({ file: command, args, cwd: destination, env: opts.env, lifetime: opts.lifetime }))
  if (Buffer.byteLength(launch) > MAX_HEADER) throw new Error('Worker launch exceeds its limit.')
  return {
    file: process.execPath, args: [fileURLToPath(new URL('./worker-entry.js', import.meta.url)), 'shim'], cwd: '/',
    env: { [WORKER_LAUNCH_ENV]: launch, [WORKER_SOCKET_ENV]: workerSocketPath(config.socketPath) },
  }
}

function validFrameSize(type: WorkerFrame, size: number): boolean {
  switch (type) {
    case WorkerFrame.Launch: return size > 0 && size <= MAX_HEADER
    case WorkerFrame.Stdin:
    case WorkerFrame.Stdout:
    case WorkerFrame.Stderr: return size > 0 && size <= WORKER_MAX_FRAME_DATA
    case WorkerFrame.Exit: return size === 1
    case WorkerFrame.Ready:
    case WorkerFrame.StdinAck:
    case WorkerFrame.StdinEnd:
    case WorkerFrame.Cancel:
    case WorkerFrame.Failure: return size === 0
    default: return false
  }
}

const EMPTY = Buffer.alloc(0)

export function encodeWorkerFrame(type: WorkerFrame, payload = EMPTY): Buffer {
  if (!validFrameSize(type, payload.length)) throw new Error('Invalid worker frame size.')
  const buffer = Buffer.allocUnsafe(5 + payload.length)
  buffer[0] = type
  buffer.writeUInt32BE(payload.length, 1)
  payload.copy(buffer, 5)
  return buffer
}

/** Incremental parsing with a fixed prefix and at most one bounded payload. */
export async function* readWorkerFrames(socket: Socket): AsyncGenerator<Frame> {
  const prefix = Buffer.allocUnsafe(5)
  let prefixBytes = 0
  let payload: Buffer | undefined
  let payloadBytes = 0
  for await (const chunk of socket.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    for (let offset = 0; offset < chunk.length;) {
      if (!payload) {
        const count = Math.min(5 - prefixBytes, chunk.length - offset)
        chunk.copy(prefix, prefixBytes, offset, offset + count)
        prefixBytes += count
        offset += count
        if (prefixBytes !== 5) continue
        const size = prefix.readUInt32BE(1)
        if (!validFrameSize(prefix[0], size)) throw new Error('Invalid worker frame.')
        payload = size === 0 ? EMPTY : Buffer.allocUnsafe(size)
        payloadBytes = 0
      }
      const count = Math.min(payload.length - payloadBytes, chunk.length - offset)
      chunk.copy(payload, payloadBytes, offset, offset + count)
      payloadBytes += count
      offset += count
      if (payloadBytes === payload.length) {
        yield { type: prefix[0], payload }
        prefixBytes = 0
        payload = undefined
      }
    }
  }
  if (prefixBytes !== 0) throw new Error('Incomplete worker frame.')
}
