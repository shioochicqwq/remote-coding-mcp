import http, { type IncomingMessage } from 'node:http'
import { posix } from 'node:path'

export const MODEL_BROKER_MODELS = ['deepseek-v4.1-flash', 'gpt-6.2-sol'] as const
export type ModelBrokerModel = typeof MODEL_BROKER_MODELS[number]
export const MODEL_BROKER_PROMPT_MAX_LENGTH = 16_384
export const MODEL_BROKER_MAX_OUTPUT_TOKENS = 4_096
export const MODEL_BROKER_DEFAULT_OUTPUT_TOKENS = 1_024
export const MODEL_BROKER_MAX_RESPONSE_BYTES = 128 * 1024
const MAX_CONCURRENT_REQUESTS = 4
const REQUEST_TIMEOUT_MS = 60_000

export interface ModelBrokerRequest {
  model: ModelBrokerModel
  prompt: string
  max_output_tokens: number
}

export function isWindowsNamedPipe(socketPath: string): boolean {
  return /^\\\\\.\\pipe\\[^\\\0]+$/i.test(socketPath)
}

export function assertModelBrokerSocketPath(socketPath: string): void {
  if (socketPath.includes('\0')) {
    throw new Error('MODEL_BROKER_SOCKET must be an absolute Unix socket path of at most 107 bytes.')
  }
  if (isWindowsNamedPipe(socketPath)) {
    if (socketPath.length > 256) {
      throw new Error('MODEL_BROKER_SOCKET named pipe path is too long.')
    }
    return
  }
  // Linux sockaddr_un has 108 bytes for a filesystem path, including the terminating NUL.
  // Reject longer paths rather than relying on the platform to avoid truncating them.
  if (!posix.isAbsolute(socketPath) || Buffer.byteLength(socketPath) > 107) {
    throw new Error('MODEL_BROKER_SOCKET must be an absolute Unix socket path of at most 107 bytes.')
  }
}

async function readModelResponse(res: IncomingMessage): Promise<string> {
  try {
    if (res.statusCode === undefined || res.statusCode < 200 || res.statusCode >= 300 ||
        Number(res.headers['content-length']) > MODEL_BROKER_MAX_RESPONSE_BYTES) {
      throw new Error('Invalid broker response.')
    }
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of res as AsyncIterable<Buffer>) {
      size += chunk.length
      if (size > MODEL_BROKER_MAX_RESPONSE_BYTES) throw new Error('Invalid broker response.')
      chunks.push(chunk)
    }
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)))
    if (!parsed || typeof parsed !== 'object' || !('text' in parsed) || typeof parsed.text !== 'string') {
      throw new Error('Invalid broker response.')
    }
    return parsed.text
  } finally {
    if (!res.readableEnded) res.destroy()
  }
}

/** One instance per server, shared by every catalog, principal and request. No queue or retries. */
export class ModelBrokerClient {
  private inFlight = 0
  private readonly shutdown = new AbortController()

  constructor(private readonly socketPath: string, private readonly timeoutMs = REQUEST_TIMEOUT_MS) {
    assertModelBrokerSocketPath(socketPath)
  }

  close(): void {
    this.shutdown.abort()
  }

  async generate(input: ModelBrokerRequest, signal?: AbortSignal): Promise<string> {
    if (this.shutdown.signal.aborted) throw new Error('Model broker is unavailable.')
    if (signal?.aborted) throw new Error('Model broker request cancelled.')
    if (this.inFlight >= MAX_CONCURRENT_REQUESTS) throw new Error('Model broker is busy; try again later.')
    this.inFlight++

    const deadline = new AbortController()
    const timeout = setTimeout(() => deadline.abort(), this.timeoutMs)
    const signals = signal ? [signal, this.shutdown.signal, deadline.signal] : [this.shutdown.signal, deadline.signal]
    const requestSignal = AbortSignal.any(signals)
    try {
      // Explicitly construct the payload. Never forward workspace IDs, auth, or extra caller fields.
      const body = JSON.stringify({ model: input.model, prompt: input.prompt, max_output_tokens: input.max_output_tokens })
      return await new Promise<string>((resolve, reject) => {
        const req = http.request({
          socketPath: this.socketPath,
          method: 'POST',
          path: '/generate',
          agent: false,
          signal: requestSignal,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
            Accept: 'application/json',
          },
        }, (res) => { void readModelResponse(res).then(resolve, reject) })
        req.on('error', reject)
        req.end(body)
      })
    } catch {
      // Never expose transport errors, socket paths, upstream messages, or broker response bodies.
      if (deadline.signal.aborted) throw new Error('Model broker request timed out.')
      if (signal?.aborted) throw new Error('Model broker request cancelled.')
      if (this.shutdown.signal.aborted) throw new Error('Model broker is unavailable.')
      throw new Error('Model broker request failed.')
    } finally {
      clearTimeout(timeout)
      this.inFlight--
    }
  }
}
