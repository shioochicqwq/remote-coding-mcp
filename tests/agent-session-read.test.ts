import assert from 'node:assert/strict'
import { createServer, type Socket } from 'node:net'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { AGENT_TOOL_NAMES } from '../src/delegation/tools.js'
import { readDevSessionFile, registerDevSessionReadTool } from '../src/delegation/session-files.js'

const sessionId = 'session-12345678-abcd-abcd-abcd-000000000001'

type BridgeHandler = (line: Record<string, unknown>, socket: Socket) => void

async function withBridge(handler: BridgeHandler, run: (socketPath: string) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-session-read-'))
  const socketPath = path.join(root, 'bridge.sock')
  const server = createServer(socket => {
    let pending = ''
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      pending += chunk
      for (;;) {
        const newline = pending.indexOf('\n')
        if (newline < 0) break
        const line = pending.slice(0, newline)
        pending = pending.slice(newline + 1)
        if (line) handler(JSON.parse(line), socket)
      }
    })
  })
  await new Promise<void>(resolve => server.listen(socketPath, resolve))
  try {
    await run(socketPath)
  } finally {
    await new Promise<void>(resolve => { server.close(() => resolve()) })
    await fs.rm(root, { recursive: true, force: true })
  }
}

function captureTools() {
  const tools = new Map<string, { meta: any; handler: (args: unknown, extra: { signal: AbortSignal }) => Promise<any> }>()
  return {
    server: { registerTool(name: string, meta: any, handler: any) { tools.set(name, { meta, handler }) } },
    tools,
  }
}

function config(socketPath: string) {
  return {
    agentDevBridge: { socketPath, models: ['fixture'], defaultModel: 'fixture' },
    devSessionClientIds: ['allowed-client'],
  }
}

test('agent_session_read is reserved and only registered for the dev-session allowlist', () => {
  assert.ok(AGENT_TOOL_NAMES.has('agent_session_read'))
  const { server, tools } = captureTools()
  assert.equal(registerDevSessionReadTool(server, config('/run/rcm-fixture/bridge.sock'), 'allowed-client'), true)
  const tool = tools.get('agent_session_read')!
  assert.ok(tool)
  assert.equal(tool.meta.annotations.readOnlyHint, true)
  assert.equal(tool.meta.annotations.destructiveHint, false)
  assert.equal(tool.meta.annotations.idempotentHint, true)
  assert.equal(tool.meta.annotations.openWorldHint, false)
  assert.equal(tool.meta.inputSchema.safeParse({ native_session_id: sessionId, file_path: 'src/a.ts' }).success, true)
  assert.equal(tool.meta.inputSchema.safeParse({ native_session_id: sessionId, file_path: 'src/a.ts', offset: 2, limit: 5, max_bytes: 1024 }).success, true)
  assert.equal(tool.meta.inputSchema.safeParse({ native_session_id: sessionId, file_path: 'src/a.ts', limit: 501 }).success, false)
  assert.equal(tool.meta.inputSchema.safeParse({ native_session_id: sessionId, file_path: 'src/a.ts', max_bytes: 100 }).success, false)
  assert.equal(tool.meta.inputSchema.safeParse({ native_session_id: sessionId }).success, false)
  assert.equal(tool.meta.inputSchema.safeParse({ native_session_id: sessionId, file_path: 'src/a.ts', workspace_id: 'ws_x' }).success, false)
  assert.equal(tool.meta.inputSchema.safeParse({ native_session_id: sessionId, file_path: 'src/a.ts', adopt: true }).success, false)

  const denied = captureTools()
  assert.equal(registerDevSessionReadTool(denied.server, config('/run/rcm-fixture/bridge.sock'), 'other-client'), false)
  assert.equal(denied.tools.size, 0)
  assert.equal(registerDevSessionReadTool(denied.server, { agentDevBridge: undefined, devSessionClientIds: ['allowed-client'] }, 'allowed-client'), false)
})

test('agent_session_read returns bounded text and sends the relative path', async () => {
  await withBridge((line, socket) => {
    assert.equal(line.type, 'session_read')
    assert.equal(line.sessionId, sessionId)
    assert.equal(line.filePath, 'src/a.ts')
    assert.equal(line.offset, 1)
    assert.equal(line.limit, 2)
    assert.equal(line.maxBytes, 1024)
    socket.end(JSON.stringify({
      type: 'session_read', session_id: sessionId, cwd: '/srv/session', file_path: 'src/a.ts',
      offset: 1, limit: 2, max_bytes: 1024, size: 12, total_lines: 2, text: 'hello\nworld', truncated: false,
    }) + '\n')
  }, async socketPath => {
    const result = await readDevSessionFile(socketPath, sessionId, 'src/a.ts', { limit: 2, maxBytes: 1024 })
    assert.equal(result.session_id, sessionId)
    assert.equal(result.read_only, true)
    assert.equal(result.untrusted, true)
    assert.equal(result.cwd, '/srv/session')
    assert.equal(result.file_path, 'src/a.ts')
    assert.equal(result.text, 'hello\nworld')
    assert.equal(result.truncated, false)
    assert.equal(result.notice.includes('untrusted'), true)
    assert.equal(Object.hasOwn(result, 'workspace_id'), false)
  })
})

test('agent_session_read rejects absolute paths and maps bridge path errors without leaking details', async () => {
  await assert.rejects(readDevSessionFile('/run/rcm-fixture/unused.sock', sessionId, '/etc/passwd'), /PATH_OUTSIDE_SESSION/)
  await withBridge((_line, socket) => {
    socket.end(JSON.stringify({ type: 'error', code: 'PATH_OUTSIDE_SESSION', error: 'private /home/secret' }) + '\n')
  }, async socketPath => {
    await assert.rejects(readDevSessionFile(socketPath, sessionId, 'a.txt'), error => {
      assert.match((error as Error).message, /PATH_OUTSIDE_SESSION/)
      assert.doesNotMatch((error as Error).message, /\/home\/secret/)
      return true
    })
  })
})

test('agent_session_read tool returns TextContent and does not expose a workspace argument', async () => {
  await withBridge((_line, socket) => {
    socket.end(JSON.stringify({
      type: 'session_read', session_id: sessionId, cwd: '/srv/session', file_path: 'a.txt',
      offset: 1, limit: 200, max_bytes: 1024, size: 2, total_lines: 1, text: 'ok', truncated: false,
    }) + '\n')
  }, async socketPath => {
    const { server, tools } = captureTools()
    assert.equal(registerDevSessionReadTool(server, config(socketPath), 'allowed-client'), true)
    const tool = tools.get('agent_session_read')!
    const response = await tool.handler({ native_session_id: sessionId, file_path: 'a.txt' }, { signal: new AbortController().signal })
    assert.equal(response.content[0].type, 'text')
    const parsed = JSON.parse(response.content[0].text)
    assert.equal(parsed.text, 'ok')
    assert.equal(parsed.read_only, true)
  })
})
