import { loadConfig } from './config.js'
import { startRemoteCodingServer } from './server.js'

async function main() {
  if (process.argv[2] === 'oauth-client') {
    const { runClientCommand } = await import('./auth/client-cli.js')
    return runClientCommand(process.argv.slice(3))
  }
  if (process.argv[2] === 'workspace') {
    // Control-plane maintenance subcommand. It never starts the HTTP server and never calls
    // into MCP; safe by default (destructive actions require --yes).
    const { runWorkspaceCommand } = await import('./workspace/lifecycle.js')
    process.exitCode = await runWorkspaceCommand(process.argv.slice(3))
    return
  }
  const config = loadConfig()
  if (process.argv.includes('--preview') && config.deploymentProfile !== 'preview') {
    throw new Error('The preview entry point requires DEPLOYMENT_PROFILE=preview.')
  }
  if (process.argv.includes('--isolated') && config.deploymentProfile !== 'isolated') {
    throw new Error('The isolated entry point requires DEPLOYMENT_PROFILE=isolated.')
  }
  const running = await startRemoteCodingServer(config)
  console.log(
    `[remote-coding-mcp] listening on ${running.baseUrl}/mcp (public=${config.publicBaseUrl}, profile=${config.deploymentProfile}, auth=${config.authMode}, exec=${config.deploymentProfile === 'preview' ? 'disabled' : config.execBackend})`,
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
