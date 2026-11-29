import { loadConfig } from './config.js'
import { startRemoteCodingServer } from './server.js'

async function main() {
  const config = loadConfig()
  const running = await startRemoteCodingServer(config)
  console.log(
    `[remote-coding-mcp] listening on ${running.baseUrl}/mcp (public=${config.publicBaseUrl}, auth=${config.authMode}, exec=${config.execBackend}, dataDir=${config.dataDir})`,
  )

  const shutdown = async (signal: string) => {
    console.log(`[remote-coding-mcp] received ${signal}, shutting down...`)
    await running.close()
    process.exit(0)
  }

  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
}

main().catch((err) => {
  console.error('[remote-coding-mcp] fatal startup error:', err)
  process.exit(1)
})
