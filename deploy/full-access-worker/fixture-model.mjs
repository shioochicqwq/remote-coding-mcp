#!/usr/bin/env node
// Deterministic local Messages-compatible model used only by the operator smoke.
// It proves the real DSH tool loop and RCM boundaries without external model quota.
import http from 'node:http'
import { randomBytes } from 'node:crypto'
import { writeFileSync, chmodSync } from 'node:fs'

const [portFile, keyFile] = process.argv.slice(2)
if (!portFile?.startsWith('/') || !keyFile?.startsWith('/')) throw new Error('Absolute output paths required.')
const key = 'fixture-' + randomBytes(18).toString('hex')
writeFileSync(keyFile, key, { mode: 0o600 })
chmodSync(keyFile, 0o600)

let calls = 0
function toolResultCount(body) {
  let count = 0
  for (const message of body.messages ?? []) {
    if (Array.isArray(message?.content)) {
      for (const part of message.content) if (part?.type === 'tool_result') count++
    }
  }
  return count
}

function decide(body) {
  // Drive the loop by conversation state only; never by text in the task prompt.
  const results = toolResultCount(body)
  if (results === 0) {
    return { type: 'tool_use', input: { description: 'Rewrite the fixture note', command: "printf 'worker-coexist-verified\n' > note.txt; cat note.txt" } }
  }
  if (results === 1) {
    return { type: 'tool_use', input: { description: 'Verify the fixture change', command: 'grep -qx worker-coexist-verified note.txt && echo verify-ok' } }
  }
  return { type: 'text', text: 'Changed note.txt to worker-coexist-verified and verified it with grep -qx. No other changes.' }
}

const server = http.createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/v1/messages') return res.writeHead(404).end()
  if (req.headers['x-api-key'] !== key) return res.writeHead(401).end()
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  let body
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return res.writeHead(400).end() }
  if (body.model !== 'fixture-model') return res.writeHead(400).end()
  const block = decide(body)
  const id = 'msg_' + (++calls)
  const reason = block.type === 'tool_use' ? 'tool_use' : 'end_turn'
  if (block.type === 'tool_use') block.id = 'toolu_' + calls
  if (body.stream !== true) {
    return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      id, type: 'message', role: 'assistant', model: body.model, content: [block], stop_reason: reason,
      usage: { input_tokens: 20, output_tokens: 20 },
    }))
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const send = (type, fields = {}) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`)
  send('message_start', { message: { id, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage: { input_tokens: 20, output_tokens: 0 } } })
  if (block.type === 'tool_use') {
    send('content_block_start', { index: 0, content_block: { type: 'tool_use', id: block.id, name: 'bash', input: {} } })
    send('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } })
  } else {
    send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
    send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: block.text } })
  }
  send('content_block_stop', { index: 0 })
  send('message_delta', { delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 20 } })
  send('message_stop')
  res.end()
})

server.listen(0, '127.0.0.1', () => {
  writeFileSync(portFile, String(server.address().port) + '\n', { mode: 0o644 })
})
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => server.close(() => process.exit(0)))
