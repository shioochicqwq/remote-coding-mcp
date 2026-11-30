import type { Readable } from 'node:stream'

export const PI_MAX_REQUEST_BYTES = 4 * 1024 * 1024
export const PI_MAX_RESPONSE_BYTES = 2 * 1024 * 1024

/** Split UTF-8 JSON lines without ever accumulating more than one bounded frame. */
export function readPiFrames(
  input: Readable,
  maxBytes: number,
  onFrame: (frame: string) => void,
  onOversize: () => void,
): () => void {
  let buffer: Buffer | undefined
  let used = 0
  let stopped = false

  const stop = () => {
    stopped = true
    buffer = undefined
    used = 0
    input.off('data', onData)
  }

  const onData = (chunk: Buffer) => {
    for (let offset = 0; !stopped && offset < chunk.length;) {
      const newline = chunk.indexOf(0x0a, offset)
      const end = newline === -1 ? chunk.length : newline
      const size = end - offset
      const total = used + size
      if (total > maxBytes) {
        stop()
        onOversize()
        return
      }
      if (newline !== -1 && used === 0) {
        onFrame(chunk.toString('utf8', offset, end))
      } else {
        if (size > 0) {
          if (!buffer || total > buffer.length) {
            const next = Buffer.allocUnsafe(Math.min(maxBytes, Math.max(4096, total, (buffer?.length ?? 0) * 2)))
            if (used > 0) buffer!.copy(next, 0, 0, used)
            buffer = next
          }
          chunk.copy(buffer, used, offset, end)
          used = total
        }
        if (newline !== -1) {
          const frame = buffer!.toString('utf8', 0, used)
          buffer = undefined
          used = 0
          onFrame(frame)
        }
      }
      offset = end + 1
    }
  }

  input.on('data', onData)
  return stop
}

export function encodePiFrame(value: object, maxBytes: number): string | undefined {
  const json = JSON.stringify(value)
  return Buffer.byteLength(json, 'utf8') <= maxBytes ? `${json}\n` : undefined
}
