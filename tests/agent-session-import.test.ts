import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import zlib from 'node:zlib'
import { importSessionInto, listImportableSessions, sessionDirectoryName, zstdSessionSupport } from '../src/delegation/session-import.js'

const zstd = zlib as unknown as { zstdCompressSync?: (input: Buffer) => Buffer }
const skip = !zstdSessionSupport()

async function writeSession(root: string, cwd: string, header: Record<string, unknown>, events: Record<string, unknown>[]) {
  const dir = path.join(root, sessionDirectoryName(cwd), String(header.id))
  await fs.mkdir(dir, { recursive: true })
  const lines = [JSON.stringify({ type: 'session', version: 4, cwd, ...header }), ...events.map(event => JSON.stringify(event))].join('\n') + '\n'
  await fs.writeFile(path.join(dir, 'session.v4.jsonl.zstd'), zstd.zstdCompressSync!(Buffer.from(lines)))
  return path.join(dir, 'session.v4.jsonl.zstd')
}

const userMessage = (text: string, seq = 1) => ({ type: 'user/message', seq, time: Date.now(), data: { content: [{ type: 'text', text }] } })

test('import listing skips sub-sessions, blank sessions and temporary test sessions', { skip }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-import-list-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const good = 'session-11111111-1111-1111-1111-111111111111'
  const sub = 'session-22222222-2222-2222-2222-222222222222'
  const blank = 'session-33333333-3333-3333-3333-333333333333'
  const temp = 'session-44444444-4444-4444-4444-444444444444'
  await writeSession(root, '/home/dev/project', { id: good, agentPreset: 'standard', createdAt: 1000 }, [userMessage('fix the parser')])
  await writeSession(root, '/home/dev/project', { id: sub, delegationDepth: 1, createdAt: 2000 }, [userMessage('child task')])
  await writeSession(root, '/home/dev/project', { id: blank, createdAt: 3000 }, [])
  await writeSession(root, '/tmp/scratch', { id: temp, createdAt: 4000 }, [userMessage('temporary test')])
  const listed = await listImportableSessions(root)
  assert.deepEqual(listed.map(item => item.native_session_id), [good])
  assert.equal(listed[0]!.cwd, '/home/dev/project')
  assert.equal(listed[0]!.messages, 1)
})

test('import copies the log, points cwd at /workspace and drops headless-incompatible records', { skip }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-import-copy-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const id = 'session-55555555-5555-5555-5555-555555555555'
  const childId = 'session-66666666-6666-6666-6666-666666666666'
  const child = await writeSession(root, '/home/dev/project', { id: childId, delegationDepth: 2, createdAt: 4000 }, [userMessage('child')])
  await assert.rejects(importSessionInto(path.join(root, 'destination'), child, childId), /Sub-sessions/)
  const source = await writeSession(root, '/home/dev/project', { id, agentPreset: 'standard', createdAt: 5000 }, [
    userMessage('Current working directory: "/home/dev/project"\nfix it', 1),
    { type: 'agent-preset/selected', seq: 2, time: 1, data: { agentPreset: 'standard' } },
  ])
  const destination = path.join(root, 'destination')
  await fs.mkdir(destination)
  const { zstdDecompressSync } = zlib as unknown as { zstdDecompressSync: (input: Buffer) => Buffer }
  const imported = await importSessionInto(destination, source, id)
  assert.equal(imported.native_session_id, id)
  assert.equal(imported.source_cwd, '/home/dev/project')
  const written = path.join(destination, sessionDirectoryName('/workspace'), id, 'session.v4.jsonl.zstd')
  const copy = zstdDecompressSync(await fs.readFile(written)).toString('utf8')
  const lines = copy.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(lines[0].cwd, '/workspace')
  assert.equal('agentPreset' in lines[0], false)
  assert.ok(!copy.includes('agent-preset/selected'))
  const message = lines.find(line => line.type === 'user/message')
  assert.equal(message.data.content[0].text, 'Current working directory: "/workspace"\nfix it')
  assert.ok(!copy.includes('/home/dev/project'))
})
