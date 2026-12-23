import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../src/config.js'
import { startRemoteCodingServer } from '../src/server.js'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK3cAAAAASUVORK5CYII=',
  'base64',
)

async function main() {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-compat-'))
  const wsDir = path.join(tmp, 'workspaces', 'ws_compat_1', 'checkout')
  await fs.mkdir(wsDir, { recursive: true })
  await fs.writeFile(path.join(wsDir, 'note.txt'), 'hello compat\n')
  await fs.writeFile(path.join(wsDir, 'dot.png'), TINY_PNG)

  const srv = await startRemoteCodingServer(
    loadConfig({
      host: '127.0.0.1',
      port: 0,
      dataDir: path.join(tmp, 'data'),
      workspaceDir: path.join(tmp, 'workspaces'),
      allowedRepos: ['demo/compat'],
      authMode: 'none',
    }),
  )

  try {
    await srv.store.saveWorkspace({
      id: 'ws_compat_1',
      repository: 'demo/compat',
      baseRef: 'main',
      baseCommit: '0000000000000000000000000000000000000000',
      branch: 'task/ws_compat_1',
      task: 'compat check',
      runtimeProvider: 'native',
      checkoutDir: wsDir,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })

    const rpc = async (baseUrl: string, method: string, params: Record<string, unknown>) => {
      const res = await fetch(`${baseUrl}/mcp`, {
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

    const init = await rpc(srv.baseUrl, 'initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'gemini-compat-verifier', version: '0.2.0' },
    })
    assert.ok(init.result?.serverInfo?.name === 'remote-coding-mcp')
    assert.ok(typeof init.result?.instructions === 'string' && init.result.instructions.length > 20)

    const toolsRes = await rpc(srv.baseUrl, 'tools/list', {})
    const tools = toolsRes.result.tools as Array<any>
    assert.equal(tools.length, 19)
    for (const [name, fields] of Object.entries({
      open_workspace: ['runtime_provider'],
      list_workspaces: ['include_archived'],
      workspace_status: ['compare_published'],
      read: ['offset_line', 'offset_byte', 'encoding', 'max_bytes'],
      grep: ['literal', 'offset_matches'],
      exec: ['sync_wait_ms', 'max_output_bytes', 'stdin_open'],
      job_status: ['cursor', 'cancel', 'max_output_bytes', 'stdin', 'close_stdin', 'wait_ms'],
    })) {
      const tool = tools.find((t) => t.name === name)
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

    const listWs = await rpc(srv.baseUrl, 'tools/call', { name: 'list_workspaces', arguments: {} })
    assert.equal(listWs.result.content[0].type, 'text')
    assert.equal(listWs.result.structuredContent, undefined)
    assert.match(listWs.result.content[0].text, /"runtime_provider": "native"/)

    const readUtf8 = await rpc(srv.baseUrl, 'tools/call', {
      name: 'read',
      arguments: { workspace_id: 'ws_compat_1', file_path: 'note.txt' },
    })
    assert.equal(readUtf8.result.content[0].type, 'text')
    assert.match(readUtf8.result.content[0].text, /hello compat/)

    const readB64 = await rpc(srv.baseUrl, 'tools/call', {
      name: 'read',
      arguments: { workspace_id: 'ws_compat_1', file_path: 'dot.png', encoding: 'base64' },
    })
    assert.equal(readB64.result.content.length, 1)
    assert.equal(readB64.result.content[0].type, 'text')
    assert.match(readB64.result.content[0].text, /image\/png, encoding=base64/)

    const imgBlocked = await rpc(srv.baseUrl, 'tools/call', {
      name: 'read',
      arguments: { workspace_id: 'ws_compat_1', file_path: 'dot.png', encoding: 'image' },
    })
    assert.equal(imgBlocked.result.isError, true)
    assert.equal(imgBlocked.result.content[0].type, 'text')
    assert.match(imgBlocked.result.content[0].text, /ALLOW_IMAGE_CONTENT=1/)

    const started = await rpc(srv.baseUrl, 'tools/call', {
      name: 'exec',
      arguments: {
        workspace_id: 'ws_compat_1',
        command: 'read x; echo "MCP_STDIN:$x"',
        stdin_open: true,
        sync_wait_ms: 50,
      },
    })
    const jobId = /job_id: (\S+)/.exec(started.result.content[0].text)?.[1]
    assert.ok(jobId)
    const fed = await rpc(srv.baseUrl, 'tools/call', {
      name: 'job_status',
      arguments: { job_id: jobId, stdin: 'ok\n', close_stdin: true, wait_ms: 400 },
    })
    assert.equal(fed.result.content[0].type, 'text')
    assert.match(fed.result.content[0].text, /MCP_STDIN:ok/)

    const getRes = await fetch(`${srv.baseUrl}/mcp`)
    assert.equal(getRes.status, 405)

    const imgSrv = await startRemoteCodingServer(
      loadConfig({
        host: '127.0.0.1',
        port: 0,
        dataDir: path.join(tmp, 'data'),
        workspaceDir: path.join(tmp, 'workspaces'),
        allowedRepos: ['demo/compat'],
        authMode: 'none',
        allowImageContent: true,
      }),
    )
    try {
      const imgOk = await rpc(imgSrv.baseUrl, 'tools/call', {
        name: 'read',
        arguments: { workspace_id: 'ws_compat_1', file_path: 'dot.png', encoding: 'image' },
      })
      assert.equal(imgOk.result.isError, undefined)
      assert.equal(imgOk.result.content[0].type, 'text')
      assert.equal(imgOk.result.content[1].type, 'image')
      assert.equal(imgOk.result.content[1].mimeType, 'image/png')
    } finally {
      await imgSrv.close()
    }

    console.log(
      JSON.stringify(
        {
          status: 'PASS',
          protocol_negotiated: init.result.protocolVersion,
          tools_count: tools.length,
          text_content_only_default: true,
          opt_in_image_content_ok: true,
          piped_stdin_ok: true,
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
