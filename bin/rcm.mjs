#!/usr/bin/env node
// remote-coding-mcp management CLI entry point.
// Plain ESM, zero npm dependencies. The implementation lives in dist/src/cli
// (TypeScript source: src/cli/**) and only uses Node.js builtins.
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = process.env.RCM_CLI_ROOT ? path.resolve(process.env.RCM_CLI_ROOT) : path.resolve(here, '..')
process.env.RCM_CLI_ROOT = root

const [major, minor] = process.versions.node.split('.').map(Number)
if (major < 20 || (major === 20 && minor < 19)) {
  console.error(`[rcm] Node.js >= 20.19 is required; this is ${process.version}.`)
  process.exit(1)
}

const entry = path.join(root, 'dist', 'src', 'cli', 'index.js')
let cli
try {
  cli = await import(pathToFileURL(entry).href)
} catch (error) {
  if (error && error.code === 'ERR_MODULE_NOT_FOUND') {
    console.error(`[rcm] compiled CLI not found at ${entry}`)
    console.error('[rcm] From a source checkout run "npm run build"; otherwise reinstall the release.')
    process.exit(1)
  }
  console.error(`[rcm] failed to load the CLI: ${error && error.message ? error.message : String(error)}`)
  process.exit(1)
}

try {
  const code = await cli.main(process.argv.slice(2))
  process.exitCode = typeof code === 'number' ? code : 0
} catch (error) {
  console.error(`[rcm] ${error && error.message ? error.message : String(error)}`)
  process.exitCode = 1
}
