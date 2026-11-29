#!/usr/bin/env node
/**
 * Tool-cost measurement for the MCP surface.
 *
 * Prints `tools/list` JSON bytes, per-tool schema bytes, instruction words, and the estimated
 * first-turn cost change against `scripts/tool-cost-baseline.json` (created on first run).
 *
 * Read-only and offline: the MCP server is instantiated in-process over an in-memory transport,
 * so no port is bound, no HTTP request is made and no workspace or credential is touched.
 *
 * Usage:
 *   node scripts/measure-tools.mjs [--json] [--update-baseline]
 *
 * The token estimate uses the common 4-bytes-per-token heuristic; it is a comparison aid, not
 * a billing measurement.
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(scriptDir, '..')
const baselinePath = path.join(scriptDir, 'tool-cost-baseline.json')
const distDir = path.join(repoRoot, 'dist')
const distServer = path.join(distDir, 'src', 'protocol', 'server.js')

const args = new Set(process.argv.slice(2))
const wantJson = args.has('--json')
const updateBaseline = args.has('--update-baseline')
const unknown = [...args].filter(arg => arg !== '--json' && arg !== '--update-baseline')
if (unknown.length > 0) {
  console.error(`unknown argument(s): ${unknown.join(' ')}`)
  console.error('usage: node scripts/measure-tools.mjs [--json] [--update-baseline]')
  process.exit(2)
}

const bytes = (value) => Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value), 'utf8')
const tokens = (value) => Math.round(value / 4)

async function statMtime(target) {
  try {
    return (await fs.stat(target)).mtimeMs
  } catch {
    return 0
  }
}

async function readPackageVersion() {
  try {
    const manifest = JSON.parse(await fs.readFile(path.join(repoRoot, 'package.json'), 'utf8'))
    return typeof manifest.version === 'string' ? manifest.version : 'unknown'
  } catch {
    return 'unknown'
  }
}

async function measure() {
  const distMtime = await statMtime(distServer)
  if (!distMtime) {
    throw new Error('dist/src/protocol/server.js is missing; run `npm run build` first.')
  }
  // Warn when the checked-in sources are newer than the build being measured.
  const srcMtime = await statMtime(path.join(repoRoot, 'src', 'protocol', 'server.ts'))
  const stale = srcMtime > distMtime

  const importFromRepo = (relative) => import(pathToFileURL(path.join(repoRoot, relative)).href)
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const { createMcpServer, SERVER_INSTRUCTIONS } = await importFromRepo('dist/src/protocol/server.js')
  const { loadConfig } = await importFromRepo('dist/src/config.js')
  const { StateStore } = await importFromRepo('dist/src/workspace/store.js')
  const { WorkspaceManager } = await importFromRepo('dist/src/workspace/manager.js')
  const { JobManager } = await importFromRepo('dist/src/runtime/job-manager.js')
  const { GitHubClient } = await importFromRepo('dist/src/github/client.js')

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-measure-tools-'))
  try {
    const config = loadConfig({
      dataDir: path.join(tmp, 'data'),
      workspaceDir: path.join(tmp, 'workspaces'),
      deploymentProfile: 'development',
      execBackend: 'local',
      allowedRepos: ['*'],
    })
    const store = new StateStore(config.dataDir)
    const workspaces = new WorkspaceManager(config, store)
    const jobs = new JobManager(config, store, workspaces)
    const server = createMcpServer(
      { config, workspaces, jobs, github: new GitHubClient(config) },
      { canWrite: true, principal: 'tool-cost-measurement' },
    )
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'rcm-tool-cost', version: '0.0.0' })
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
      const listed = await client.listTools()
      const tools = listed.tools ?? []
      const perTool = {}
      const perToolSchema = {}
      for (const tool of tools) {
        perTool[tool.name] = bytes(tool)
        perToolSchema[tool.name] = tool.inputSchema === undefined ? 0 : bytes(tool.inputSchema)
      }
      const instructionWords = SERVER_INSTRUCTIONS.split(/\s+/).filter(Boolean).length
      return {
        generatedAt: new Date().toISOString(),
        serviceVersion: await readPackageVersion(),
        nodeVersion: process.version,
        stale,
        toolCount: tools.length,
        toolsListBytes: bytes({ tools }),
        schemaBytesTotal: Object.values(perToolSchema).reduce((sum, value) => sum + value, 0),
        instructionWords,
        instructionChars: SERVER_INSTRUCTIONS.length,
        instructionBytes: bytes(SERVER_INSTRUCTIONS),
        perTool,
        perToolSchema,
      }
    } finally {
      await client.close().catch(() => {})
      await server.close().catch(() => {})
    }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
}

async function loadBaseline() {
  try {
    const parsed = JSON.parse(await fs.readFile(baselinePath, 'utf8'))
    const looksValid = parsed && typeof parsed === 'object' && parsed.perTool && typeof parsed.toolsListBytes === 'number'
    return looksValid ? parsed : null
  } catch (err) {
    if (err?.code === 'ENOENT') return null
    throw new Error(`cannot read baseline ${baselinePath}: ${err.message}`)
  }
}

function compare(current, baseline) {
  const toolDelta = []
  const names = new Set([...Object.keys(baseline.perTool ?? {}), ...Object.keys(current.perTool)])
  for (const name of [...names].sort()) {
    const before = baseline.perTool?.[name]
    const after = current.perTool[name]
    if (before === undefined) toolDelta.push({ name, change: 'added', bytes: after })
    else if (after === undefined) toolDelta.push({ name, change: 'removed', bytes: -before })
    else if (after !== before) toolDelta.push({ name, change: 'changed', bytes: after - before })
  }
  return {
    toolsListBytes: current.toolsListBytes - baseline.toolsListBytes,
    instructionWords: current.instructionWords - (baseline.instructionWords ?? 0),
    instructionBytes: current.instructionBytes - (baseline.instructionBytes ?? 0),
    schemaBytesTotal: current.schemaBytesTotal - (baseline.schemaBytesTotal ?? 0),
    tools: toolDelta,
  }
}

function report(current, baseline, delta, baselineCreated) {
  const lines = []
  lines.push(`tools: ${current.toolCount}   tools/list JSON bytes: ${current.toolsListBytes}`)
  lines.push(`schemas: ${current.schemaBytesTotal} bytes total`)
  lines.push(`instructions: ${current.instructionWords} words / ${current.instructionChars} chars (${current.instructionBytes} bytes)`)
  lines.push('per-tool bytes (schema):')
  for (const name of Object.keys(current.perTool).sort()) {
    lines.push(`  ${name.padEnd(22)} ${String(current.perTool[name]).padStart(6)}  (${current.perToolSchema[name]})`)
  }
  if (baselineCreated) {
    lines.push(`baseline: created ${path.relative(repoRoot, baselinePath)}; no change to report yet`)
  } else {
    const sign = (value) => (value > 0 ? `+${value}` : String(value))
    lines.push(`baseline: ${path.relative(repoRoot, baselinePath)} (${baseline.generatedAt ?? 'unknown'}, service ${baseline.serviceVersion ?? 'unknown'})`)
    lines.push(
      `estimated first-turn cost change: ${sign(delta.toolsListBytes)} bytes ` +
      `(~${sign(tokens(delta.toolsListBytes))} tokens), ` +
      `schema ${sign(delta.schemaBytesTotal)} bytes, ` +
      `instructions ${sign(delta.instructionWords)} words`,
    )
    for (const entry of delta.tools) {
      lines.push(`  ${entry.name.padEnd(22)} ${entry.change.padEnd(7)} ${sign(entry.bytes)} bytes`)
    }
    if (delta.tools.length === 0) lines.push('  no per-tool changes')
  }
  if (current.stale) {
    lines.push('warning: src/protocol/server.ts is newer than dist; run `npm run build` for an accurate measurement')
  }
  return lines.join('\n')
}

async function main() {
  const current = await measure()
  let baseline = await loadBaseline()
  let baselineCreated = false
  if (!baseline || updateBaseline) {
    const source = spawnSync('/usr/bin/git', ['rev-parse', '--short', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' })
    const record = {
      ...current,
      stale: undefined,
      gitCommit: source.status === 0 ? source.stdout.trim() : null,
    }
    await fs.writeFile(baselinePath, `${JSON.stringify(record, null, 2)}\n`)
    baselineCreated = baseline === null
    baseline = record
  }
  const delta = compare(current, baseline)
  if (wantJson) {
    process.stdout.write(`${JSON.stringify({ current, baselineCreated, delta }, null, 2)}\n`)
  } else {
    process.stdout.write(`${report(current, baseline, delta, baselineCreated)}\n`)
  }
}

main().catch((err) => {
  console.error(`measure-tools failed: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
})
