import net from 'node:net'

/**
 * In-sandbox bridge. Listens on loopback TCP (the only TCP the sandbox has) and forwards every
 * connection to the dependency proxy's UNIX socket, which is bind-mounted read-only into the
 * sandbox. No route or interface is created and nothing here adds host networking.
 *
 * This module is loaded by `net-launcher.mjs` from the trusted Node mount; it never logs.
 */
export interface EgressBridgeOptions {
  /** In-sandbox path of the mounted proxy socket, for example `/runtime/egress.sock`. */
  socketPath: string
  /** Loopback address to listen on. Only 127.0.0.1 is supported. */
  host?: string
  port?: number
}

export interface EgressBridgeHandle {
  readonly port: number
  close(): Promise<void>
}

const MAX_SOCKET_PATH = 4096

export async function startEgressBridge(options: EgressBridgeOptions): Promise<EgressBridgeHandle> {
  const { socketPath } = options
  if (typeof socketPath !== 'string' || !socketPath.startsWith('/') || socketPath.length > MAX_SOCKET_PATH ||
      socketPath.includes('\0')) {
    throw new Error('The egress bridge requires an absolute socket path.')
  }
  const host = options.host ?? '127.0.0.1'
  if (host !== '127.0.0.1') throw new Error('The egress bridge only listens on loopback.')
  // Must stay in sync with SANDBOX_BRIDGE_PORT in src/runtime/sandbox.ts: that module writes the
  // matching loopback URL into HTTP(S)_PROXY/ALL_PROXY/npm_config_* for the sandboxed command.
  const port = options.port ?? 8899
  // 0 asks the kernel for a free ephemeral port, which the host-side (full access) caller needs so
  // that concurrent dependency jobs never collide on the fixed sandbox bridge port.
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('The egress bridge port is invalid.')

  const sockets = new Set<net.Socket>()
  const server = net.createServer((client) => {
    const upstream = net.connect({ path: socketPath })
    sockets.add(client)
    sockets.add(upstream)
    client.once('close', () => {
      sockets.delete(client)
      upstream.destroy()
    })
    upstream.once('close', () => {
      sockets.delete(upstream)
      client.destroy()
    })
    client.on('error', () => {
      upstream.destroy()
      client.destroy()
    })
    upstream.on('error', () => {
      client.destroy()
      upstream.destroy()
    })
    // Queue client bytes for the proxy immediately; the proxy speaks HTTP CONNECT or
    // absolute-form HTTP, so the bridge is transparent.
    client.pipe(upstream)
    upstream.pipe(client)
  })
  server.maxConnections = 64

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => {
      server.off('listening', onListening)
      reject(err)
    }
    const onListening = (): void => {
      server.off('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, host)
  })
  server.on('error', () => {
    // Never throw from an event handler: a listener error must only fail that connection.
  })

  const bound = server.address()
  if (!bound || typeof bound === 'string') throw new Error('The egress bridge did not report a TCP port.')
  return {
    port: bound.port,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    },
  }
}
