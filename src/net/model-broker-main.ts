import { readFileSync } from 'node:fs'
import path from 'node:path'
import { createUpstreamModelServer } from './upstream-models.js'

try {
  const dir = process.env.CREDENTIALS_DIRECTORY
  if (!dir || !path.isAbsolute(dir) || process.env.LISTEN_PID !== String(process.pid) || process.env.LISTEN_FDS !== '1') {
    throw new Error('Invalid service environment')
  }
  function key(name: string): string {
    const value = readFileSync(path.join(dir!, name), 'utf8').trimEnd()
    if (!/^[\x21-\x7e]{16,1024}$/.test(value)) throw new Error('Invalid credential')
    return value
  }
  const server = createUpstreamModelServer({ deepseek: key('deepseek-api-key'), cpa: key('cpa-api-key') })
  server.on('error', () => {
    console.error('Model broker could not listen on its systemd socket.')
    process.exitCode = 1
  })
  server.listen({ fd: 3 })
  const stop = () => {
    server.close()
    server.closeAllConnections()
  }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
} catch {
  console.error('Model broker startup configuration or credentials are invalid.')
  process.exitCode = 1
}
