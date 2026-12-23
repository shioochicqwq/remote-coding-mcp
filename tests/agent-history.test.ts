import assert from 'node:assert/strict'
import { createServer, type Socket } from 'node:net'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { AGENT_TOOL_NAMES } from '../src/delegation/tools.js'
import {
  AGENT_HISTORY_DEFAULT_MAX_BYTES,
  AGENT_HISTORY_MAX_CURSOR_LENGTH,
  decodeAgentHistoryCursor,
  encodeAgentHistoryCursor,
  readDevSessionHistory,
  registerDevSessionHistoryTool,
  takeUtf8,
} from '../src/delegation/history.js'

const sessionId = 'session-12345678-abcd-abcd-abcd-000000000001'
const otherSessionId = 'session-12345678-abcd-abcd-abcd-000000000002'

type BridgeHandler = (line: Record<string, unknown>, socket: Socket) => void

async function withBridge(handler: BridgeHandler, run: (socketPath: string) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-history-'))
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

function sendHistory(socket: Socket, value: Record<string, unknown>): void {
  socket.end(JSON.stringify({ type: 'history', session_id: sessionId, ...value }) + '\n')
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

test('agent_history is reserved and only registered for the dev-session allowlist', () => {
  assert.ok(AGENT_TOOL_NAMES.has('agent_history'))
  const { server, tools } = captureTools()
  assert.equal(registerDevSessionHistoryTool(server, config('/run/rcm-fixture/bridge.sock'), 'allowed-client'), true)
  const tool = tools.get('agent_history')!
  assert.ok(tool)
  assert.equal(tool.meta.annotations.readOnlyHint, true)
  assert.equal(tool.meta.annotations.destructiveHint, false)
  assert.equal(tool.meta.annotations.idempotentHint, true)
  assert.equal(tool.meta.annotations.openWorldHint, false)
  assert.equal(tool.meta.inputSchema.safeParse({ native_session_id: sessionId }).success, true)
  assert.equal(tool.meta.inputSchema.safeParse({ native_session_id: sessionId, limit: 20, max_bytes: 256 }).success, true)
  assert.equal(tool.meta.inputSchema.safeParse({ native_session_id: sessionId, limit: 21 }).success, false)
  assert.equal(tool.meta.inputSchema.safeParse({ native_session_id: sessionId, max_bytes: 100 }).success, false)
  assert.equal(tool.meta.inputSchema.safeParse({ native_session_id: sessionId, cursor: 'x'.repeat(AGENT_HISTORY_MAX_CURSOR_LENGTH + 1) }).success, false)
  assert.equal(tool.meta.inputSchema.safeParse({ session_id: sessionId }).success, false)
  assert.equal(tool.meta.inputSchema.safeParse({ native_session_id: sessionId, adopt: true }).success, false)

  const denied = captureTools()
  assert.equal(registerDevSessionHistoryTool(denied.server, config('/run/rcm-fixture/bridge.sock'), 'other-client'), false)
  assert.equal(denied.tools.has('agent_history'), false)
  assert.equal(registerDevSessionHistoryTool(denied.server, { agentDevBridge: undefined, devSessionClientIds: ['allowed-client'] }, 'allowed-client'), false)
})

test('agent_history reads a chronological recent page and filters credentials', async () => {
  await withBridge((line, socket) => {
    assert.equal(line.type, 'history')
    assert.equal(line.sessionId, sessionId)
    assert.equal(line.limit, 10)
    assert.equal(line.beforeSeq, undefined)
    assert.equal(line.throughSeq, undefined)
    sendHistory(socket, {
      through_seq: 12,
      before_seq: null,
      has_more: true,
      next_before_seq: 2,
      messages: [
        { seq: 2, time: 1000, role: 'user', message_id: 'msg-u1', text: 'hello' },
        { seq: 4, time: 1001, role: 'assistant', message_id: 'msg-a1', interrupted: true,
          text: 'Authorization: Bearer top-secret sk-live-abc123\u0000\u202a' },
      ],
    })
  }, async socketPath => {
    const result = await readDevSessionHistory(socketPath, sessionId)
    assert.equal(result.session_id, sessionId)
    assert.equal(result.read_only, true)
    assert.equal(result.untrusted, true)
    assert.match(result.notice, /untrusted/i)
    assert.equal(result.through_seq, 12)
    assert.equal(result.before_seq, null)
    assert.deepEqual(result.messages.map(message => message.role), ['user', 'assistant'])
    assert.deepEqual(result.messages.map(message => message.seq), [2, 4])
    assert.equal(result.messages[0].message_id, 'msg-u1')
    assert.equal(result.messages[0].time, 1000)
    assert.equal(result.messages[1].interrupted, true)
    assert.match(result.messages[1].text, /Authorization=\[redacted\]/)
    assert.doesNotMatch(JSON.stringify(result), /top-secret|sk-live-abc123/)
    assert.doesNotMatch(JSON.stringify(result), /\\u0000|\\u202a/)
    assert.equal(result.page.order, 'chronological')
    assert.equal(result.page.count, 2)
    assert.equal(result.page.has_more, true)
    assert.equal(result.page.next_before_seq, 2)
    assert.equal(result.page.max_bytes, AGENT_HISTORY_DEFAULT_MAX_BYTES)
    assert.ok(result.page.returned_bytes > 0)
    assert.ok(result.page.next_cursor)
    const cursor = decodeAgentHistoryCursor(result.page.next_cursor!, sessionId)
    assert.deepEqual(cursor, { v: 1, s: sessionId, t: 12, b: 2 })
  })
})

test('agent_history follows a stable older-page cursor and sends the pinned cut', async () => {
  let calls = 0
  await withBridge((line, socket) => {
    calls++
    if (calls === 1) {
      assert.equal(line.beforeSeq, undefined)
      assert.equal(line.throughSeq, undefined)
      sendHistory(socket, {
        through_seq: 12, before_seq: null, has_more: true, next_before_seq: 2,
        messages: [
          { seq: 2, time: 1000, role: 'user', message_id: 'msg-u1', text: 'newest' },
          { seq: 4, time: 1001, role: 'assistant', message_id: 'msg-a1', text: 'answer' },
        ],
      })
      return
    }
    // The Session may have appended newer events, but the first page pinned 12.
    assert.equal(line.beforeSeq, 2)
    assert.equal(line.throughSeq, 12)
    assert.equal(line.textSeq, undefined)
    sendHistory(socket, {
      through_seq: 12, before_seq: 2, has_more: false, next_before_seq: 0,
      messages: [
        { seq: 0, time: 900, role: 'user', message_id: 'msg-old-1', text: 'older question' },
        { seq: 1, time: 901, role: 'assistant', message_id: 'msg-old-2', text: 'older answer' },
      ],
    })
  }, async socketPath => {
    const first = await readDevSessionHistory(socketPath, sessionId)
    assert.ok(first.page.next_cursor)
    const second = await readDevSessionHistory(socketPath, sessionId, { cursor: first.page.next_cursor! })
    assert.equal(second.through_seq, 12)
    assert.equal(second.before_seq, 2)
    assert.deepEqual(second.messages.map(message => message.seq), [0, 1])
    assert.equal(second.page.has_more, false)
    assert.equal(second.page.next_cursor, null)
    assert.equal(second.page.next_before_seq, null)
  })
})

test('agent_history continues a long message at a byte-safe UTF-8 offset', async () => {
  let calls = 0
  await withBridge((line, socket) => {
    calls++
    if (calls === 1) {
      assert.equal(line.limit, 10)
      sendHistory(socket, {
        through_seq: 5, before_seq: null, has_more: true, next_before_seq: 0,
        messages: [{ seq: 5, time: 1000, role: 'assistant', message_id: 'msg-long',
          text: '你'.repeat(100), offset: 0, truncated: true, next_offset: 100 }],
      })
      return
    }
    assert.equal(line.beforeSeq, 6)
    assert.equal(line.throughSeq, 5)
    assert.equal(line.textSeq, 5)
    assert.equal(line.textOffset, 85)
    sendHistory(socket, {
      through_seq: 5, before_seq: 6, has_more: false, next_before_seq: 0,
      messages: [{ seq: 5, time: 1000, role: 'assistant', message_id: 'msg-long',
        text: '你'.repeat(15), offset: 85, truncated: false }],
    })
  }, async socketPath => {
    const first = await readDevSessionHistory(socketPath, sessionId, { maxBytes: 256 })
    assert.equal(first.messages[0].text, '你'.repeat(85))
    assert.equal(first.messages[0].bytes, 255)
    assert.equal(first.messages[0].truncated, true)
    const cursor = decodeAgentHistoryCursor(first.page.next_cursor!, sessionId)
    assert.deepEqual(cursor, { v: 1, s: sessionId, t: 5, q: 5, o: 85 })
    const second = await readDevSessionHistory(socketPath, sessionId, { cursor: first.page.next_cursor!, maxBytes: 1000 })
    assert.equal(second.messages[0].text, '你'.repeat(15))
    assert.equal(second.messages[0].continued, true)
    assert.equal(second.messages[0].truncated, false)
    assert.equal(second.page.has_more, false)
    assert.equal(second.page.next_cursor, null)
    assert.equal(first.messages[0].text + second.messages[0].text, '你'.repeat(100))
  })
})

test('agent_history consumes a bridge-truncated chunk and continues from next_offset', async () => {
  let calls = 0
  await withBridge((line, socket) => {
    calls++
    if (calls === 1) {
      sendHistory(socket, {
        through_seq: 3, before_seq: null, has_more: true, next_before_seq: 0,
        messages: [{ seq: 3, time: 1000, role: 'assistant', message_id: 'msg-long',
          text: 'A'.repeat(100), offset: 0, truncated: true, next_offset: 100 }],
      })
      return
    }
    assert.equal(line.textOffset, 100)
    sendHistory(socket, {
      through_seq: 3, before_seq: 4, has_more: false, next_before_seq: 0,
      messages: [{ seq: 3, time: 1000, role: 'assistant', message_id: 'msg-long',
        text: 'A'.repeat(50), offset: 100, truncated: false }],
    })
  }, async socketPath => {
    const first = await readDevSessionHistory(socketPath, sessionId, { maxBytes: 1000 })
    const cursor = decodeAgentHistoryCursor(first.page.next_cursor!, sessionId)
    assert.deepEqual(cursor, { v: 1, s: sessionId, t: 3, q: 3, o: 100 })
    const second = await readDevSessionHistory(socketPath, sessionId, { cursor: first.page.next_cursor!, maxBytes: 1000 })
    assert.equal(second.messages[0].text, 'A'.repeat(50))
    assert.equal(first.messages[0].text + second.messages[0].text, 'A'.repeat(150))
  })
})

test('agent_history defers a partial older message instead of mixing it before newer text', async () => {
  await withBridge((_line, socket) => {
    sendHistory(socket, {
      through_seq: 3, before_seq: null, has_more: false, next_before_seq: 1,
      messages: [
        { seq: 1, time: 1000, role: 'assistant', message_id: 'msg-old', text: 'A'.repeat(1000) },
        { seq: 2, time: 1001, role: 'user', message_id: 'msg-new', text: 'newest' },
      ],
    })
  }, async socketPath => {
    const result = await readDevSessionHistory(socketPath, sessionId, { maxBytes: 256 })
    assert.deepEqual(result.messages.map(message => message.seq), [2])
    assert.equal(result.messages[0].text, 'newest')
    assert.equal(result.page.has_more, true)
    const cursor = decodeAgentHistoryCursor(result.page.next_cursor!, sessionId)
    assert.deepEqual(cursor, { v: 1, s: sessionId, t: 3, q: 1, o: 0 })
  })
})

test('agent_history handles empty history and bounded limits', async () => {
  await withBridge((line, socket) => {
    assert.equal(line.limit, 20)
    sendHistory(socket, { through_seq: -1, before_seq: null, has_more: false, next_before_seq: null, messages: [] })
  }, async socketPath => {
    const result = await readDevSessionHistory(socketPath, sessionId, { limit: 999 })
    assert.deepEqual(result.messages, [])
    assert.equal(result.through_seq, -1)
    assert.equal(result.page.count, 0)
    assert.equal(result.page.has_more, false)
    assert.equal(result.page.next_cursor, null)
    assert.equal(result.page.limit, 20)
  })
})

test('agent_history maps unknown sessions, old formats and stale cursors without leaking bridge details', async () => {
  const cases: Array<[string, RegExp]> = [
    ['SESSION_NOT_FOUND', /SESSION_NOT_FOUND/],
    ['HISTORY_FORMAT_UNSUPPORTED', /older history format/],
    ['HISTORY_CURSOR_STALE', /stale/],
    ['HISTORY_CONCURRENT_UPDATE', /changed while it was being read/],
  ]
  for (const [code, expected] of cases) {
    await withBridge((_line, socket) => {
      socket.end(JSON.stringify({ type: 'error', code, error: 'private /srv/secret/path and token' }) + '\n')
    }, async socketPath => {
      await assert.rejects(readDevSessionHistory(socketPath, sessionId), error => {
        assert.match((error as Error).message, expected)
        assert.doesNotMatch((error as Error).message, /\/srv\/secret\/path|token/)
        return true
      })
    })
  }
})

test('agent_history rejects invalid data, oversized text and malformed cursors', async () => {
  await withBridge((_line, socket) => {
    socket.end(JSON.stringify({ type: 'history', session_id: sessionId, through_seq: 1, messages: 'not-an-array' }) + '\n')
  }, async socketPath => {
    await assert.rejects(readDevSessionHistory(socketPath, sessionId), /invalid data/)
  })
  await withBridge((_line, socket) => {
    sendHistory(socket, {
      through_seq: 1, before_seq: null, has_more: false, next_before_seq: null,
      messages: [{ seq: 1, role: 'user', text: 'x'.repeat(16 * 1024 + 1) }],
    })
  }, async socketPath => {
    await assert.rejects(readDevSessionHistory(socketPath, sessionId), /invalid data/)
  })
  await withBridge((_line, socket) => {
    sendHistory(socket, {
      through_seq: 10, before_seq: null, has_more: false, next_before_seq: null,
      messages: [
        { seq: 5, role: 'user', text: 'a' },
        { seq: 4, role: 'user', text: 'b' },
      ],
    })
  }, async socketPath => {
    await assert.rejects(readDevSessionHistory(socketPath, sessionId), /invalid data/)
  })

  await assert.rejects(readDevSessionHistory('/run/rcm-fixture/unused.sock', 'not a session id'), /Invalid native DSH session ID/)
  await assert.rejects(readDevSessionHistory('/run/rcm-fixture/unused.sock', sessionId, { cursor: 'garbage' }), /INVALID_CURSOR/)
  const otherCursor = encodeAgentHistoryCursor({ v: 1, s: otherSessionId, t: 3, b: 2 })
  await assert.rejects(readDevSessionHistory('/run/rcm-fixture/unused.sock', sessionId, { cursor: otherCursor }), /different native DSH session/)
  const impossible = encodeAgentHistoryCursor({ v: 1, s: sessionId, t: 3, q: 4, o: 0 })
  await assert.rejects(readDevSessionHistory('/run/rcm-fixture/unused.sock', sessionId, { cursor: impossible }), /INVALID_CURSOR/)
})

test('agent_history tool returns TextContent and a text error', async () => {
  let fail = false
  await withBridge((line, socket) => {
    assert.equal(line.type, 'history')
    if (fail) {
      socket.end(JSON.stringify({ type: 'error', code: 'SESSION_NOT_FOUND', error: 'missing' }) + '\n')
      return
    }
    sendHistory(socket, {
      through_seq: 1, before_seq: null, has_more: false, next_before_seq: null,
      messages: [{ seq: 1, role: 'user', message_id: 'msg-1', text: 'hello' }],
    })
  }, async socketPath => {
    const { server, tools } = captureTools()
    assert.equal(registerDevSessionHistoryTool(server, config(socketPath), 'allowed-client'), true)
    const tool = tools.get('agent_history')!
    const response = await tool.handler({ native_session_id: sessionId }, { signal: new AbortController().signal })
    assert.equal(response.content[0].type, 'text')
    const parsed = JSON.parse(response.content[0].text)
    assert.equal(parsed.messages[0].text, 'hello')
    fail = true
    const errorResponse = await tool.handler({ native_session_id: sessionId }, { signal: new AbortController().signal })
    assert.equal(errorResponse.isError, true)
    assert.equal(errorResponse.content[0].type, 'text')
    assert.match(errorResponse.content[0].text, /SESSION_NOT_FOUND/)
  })
})

test('takeUtf8 never splits a code point', () => {
  assert.deepEqual(takeUtf8('abc', 10), { text: 'abc', bytes: 3, chars: 3, truncated: false })
  assert.deepEqual(takeUtf8('你好', 4), { text: '你', bytes: 3, chars: 1, truncated: true })
  assert.deepEqual(takeUtf8('😀x', 4), { text: '😀', bytes: 4, chars: 2, truncated: true })
  assert.deepEqual(takeUtf8('', 0), { text: '', bytes: 0, chars: 0, truncated: false })
  assert.deepEqual(takeUtf8('x', 0), { text: '', bytes: 0, chars: 0, truncated: true })
})
