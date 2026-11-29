import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { grepWorkspace } from '../src/runtime/local-tools.js'

async function workspace(t: TestContext): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'remote-grep-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  return root
}

function offsetOf(page: string): number | undefined {
  const match = page.match(/^\[TRUNCATED: next_offset_matches=(\d+)\./mu)
  return match ? Number(match[1]) : undefined
}

function rows(page: string): string[] {
  return page.split('\n').slice(1).filter((line) => !line.startsWith('[TRUNCATED:'))
}

test('grep pages matching lines in path and line order, without a cursor at an exact EOF', async (t) => {
  const workspaceRoot = await workspace(t)
  await fs.mkdir(path.join(workspaceRoot, 'sub'))
  await fs.writeFile(path.join(workspaceRoot, 'z.txt'), 'hit z\n')
  await fs.writeFile(path.join(workspaceRoot, 'sub', 'b.txt'), 'hit b\n')
  await fs.writeFile(path.join(workspaceRoot, 'a.txt'), 'hit a and hit again\nmiss\nhit a2\n')

  const query = { workspaceRoot, pattern: 'hit', maxMatches: 2 }
  const first = await grepWorkspace(query)
  assert.deepEqual(rows(first), ['a.txt:1:hit a and hit again', 'a.txt:3:hit a2'])
  assert.equal(offsetOf(first), 2)
  assert.match(first, /same query.*unchanged checkout/u)

  const last = await grepWorkspace({ ...query, offsetMatches: offsetOf(first) })
  assert.deepEqual(rows(last), ['sub/b.txt:1:hit b', 'z.txt:1:hit z'])
  assert.equal(offsetOf(last), undefined)
  assert.match(await grepWorkspace({ ...query, offsetMatches: 40 }), /^No matches.*offset_matches=40/u)
})

test('grep keeps a long Unicode match and makes progress in a byte-limited page', async (t) => {
  const workspaceRoot = await workspace(t)
  await fs.writeFile(path.join(workspaceRoot, 'large.txt'), '💡'.repeat(2 ** 18) + 'hit\nhit second\n')

  const query = { workspaceRoot, pattern: 'hit', maxBytes: 512 }
  const first = await grepWorkspace(query)
  assert.ok(Buffer.byteLength(first) <= 512)
  assert.match(rows(first)[0], /^large\.txt:1:💡+ \[truncated\]$/u)
  assert.equal(offsetOf(first), 1)

  const last = await grepWorkspace({ ...query, offsetMatches: offsetOf(first) })
  assert.deepEqual(rows(last), ['large.txt:2:hit second'])
  assert.equal(offsetOf(last), undefined)

  const all = await grepWorkspace({ ...query, maxBytes: 100_000 })
  assert.equal(rows(all).length, 2)
  assert.ok(Buffer.byteLength(rows(all)[0]) <= 2048)
  assert.doesNotMatch(all, /\ufffd/u)
})

test('grep obeys the hard response ceiling and resumes without gaps after byte truncation', async (t) => {
  const workspaceRoot = await workspace(t)
  const expectedLines = Array.from({ length: 180 }, (_, i) => `find ${i + 1} ${'文'.repeat(120)}`)
  await fs.writeFile(path.join(workspaceRoot, 'many.txt'), expectedLines.join('\n'))

  const query = { workspaceRoot, pattern: 'find', maxMatches: 200, maxBytes: 1_000_000 }
  const allRows: string[] = []
  let offsetMatches = 0
  for (let pageNum = 0; ; pageNum++) {
    assert.ok(pageNum < 5, 'cursor must advance to EOF')
    const page = await grepWorkspace({ ...query, offsetMatches })
    assert.ok(Buffer.byteLength(page) <= 32 * 1024)
    allRows.push(...rows(page))
    const next = offsetOf(page)
    if (next === undefined) break
    assert.equal(next, allRows.length)
    assert.ok(next > offsetMatches)
    offsetMatches = next
  }
  assert.deepEqual(allRows, expectedLines.map((line, index) => `many.txt:${index + 1}:${line}`))
})

test('grep distinguishes regex and literal options and reports invalid regex syntax', async (t) => {
  const workspaceRoot = await workspace(t)
  await fs.writeFile(path.join(workspaceRoot, '-'), 'a.b\naXb\nAxB\n[\n')
  await fs.writeFile(path.join(workspaceRoot, 'elsewhere.txt'), 'a.b\n')

  const query = { workspaceRoot, subpath: '-', pattern: 'a.b' }
  assert.deepEqual(rows(await grepWorkspace(query)), ['-:1:a.b', '-:2:aXb'])
  assert.deepEqual(rows(await grepWorkspace({ ...query, literal: true })), ['-:1:a.b'])
  assert.deepEqual(rows(await grepWorkspace({ ...query, caseSensitive: false })), ['-:1:a.b', '-:2:aXb', '-:3:AxB'])
  assert.deepEqual(rows(await grepWorkspace({ ...query, pattern: '[', literal: true })), ['-:4:['])
  await assert.rejects(grepWorkspace({ ...query, pattern: '[' }), /regex parse error.*unclosed character class/u)
  await assert.rejects(grepWorkspace({ ...query, offsetMatches: -1 }), /offset_matches/u)
  await assert.rejects(grepWorkspace({ ...query, pattern: 'é'.repeat(2049) }), /4096 UTF-8 bytes/u)
  await assert.rejects(grepWorkspace({ ...query, pattern: 'a\nb' }), /single line/u)
  await assert.rejects(grepWorkspace({ ...query, subpath: '../escape\n\u001b' }), (err: Error) => {
    assert.match(err.message, /escapes the workspace boundary/u)
    assert.doesNotMatch(err.message, /[\n\u001b]/u)
    return true
  })
})

test('grep keeps unusual paths and control characters on one output line', async (t) => {
  const workspaceRoot = await workspace(t)
  await fs.writeFile(path.join(workspaceRoot, 'odd:\nname.txt'), 'find\0\u001b\u2028suffix\r\nnext\n')
  await fs.writeFile(path.join(workspaceRoot, 'plain.txt'), 'find another\n')

  const result = await grepWorkspace({ workspaceRoot, pattern: 'find' })
  assert.deepEqual(rows(result), ['odd:\\nname.txt:1:find\\u{0}\\u{1b}\\u{2028}suffix', 'plain.txt:1:find another'])
})
