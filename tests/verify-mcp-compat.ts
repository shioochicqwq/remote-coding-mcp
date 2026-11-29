/**
 * Standalone Phase 0 Gemini MCP Compatibility Verifier (`npm run verify:mcp`).
 * Spins up the server locally over HTTP, runs JSON-RPC `initialize`, `tools/list`,
 * and verifies TextContent-only output, static schemas, accurate annotations, and HTTP 405 on GET.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../src/config.js'
import { startRemoteCodingServer } from '../src/server.js'

async function main() {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-compat-'))
  const srv = await startRemoteCodingServer(
    loadConfig({
      host: '127.0.0.1',
      port: 0,
      dataDir: tmp,
      allowedRepos: ['demo/compat'],
      authMode: 'none',
    }),
  )

  try {
    const rpc = async (method: string, params: Record<string, unknown>) => {
      const res = await fetch(`${srv.baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      })
      assert.equal(res.status, 200, `${method} expected HTTP 200, got ${res.status}`)
      return (await res.json()) as any
    }

    const init = await rpc('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'gemini-compat-verifier', version: '0.1.0' },
    })
    assert.ok(init.result?.serverInfo?.name === 'remote-coding-mcp')
    assert.ok(typeof init.result?.instructions === 'string' && init.result.instructions.length > 20)

    const toolsRes = await rpc('tools/list', {})
    const tools = toolsRes.result.tools as Array<any>
    assert.equal(tools.length, 18)
    for (const [name, fields] of Object.entries({
      read: ['offset_line', 'offset_byte'], grep: ['literal', 'offset_matches'],
      exec: ['sync_wait_ms', 'max_output_bytes'], job_status: ['cursor', 'cancel', 'max_output_bytes'],
    })) {
      const tool = tools.find(t => t.name === name)
      assert.ok(tool, `missing ${name}`)
      for (const field of fields) {
        assert.ok(tool.inputSchema.properties[field], `missing ${name}.${field}`)
        assert.ok(!tool.inputSchema.required?.includes(field), `${name}.${field} must remain optional`)
      }
    }
    for (const t of tools) {
      assert.ok(t.annotations && typeof t.annotations.readOnlyHint === 'boolean', `Tool ${t.name} missing readOnlyHint`)
      assert.ok(typeof t.annotations.destructiveHint === 'boolean', `Tool ${t.name} missing destructiveHint`)
    }

    const listWs = await rpc('tools/call', { name: 'list_workspaces', arguments: {} })
    assert.equal(listWs.result.content[0].type, 'text')
    assert.equal(listWs.result.structuredContent, undefined)

    const getRes = await fetch(`${srv.baseUrl}/mcp`)
    assert.equal(getRes.status, 405)

    console.log(
      JSON.stringify(
        {
          status: 'PASS',
          protocol_negotiated: init.result.protocolVersion,
          tools_count: tools.length,
          text_content_only: true,
          get_405_ok: true,
        },
        null,
        2,
      ),
    )
  } finally {
    await srv.close()
    await fs.rm(tmp, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
