import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { readWorkspaceFile } from '../src/runtime/local-tools.js'

test('read returns a bounded UTF-8 line window and resumable long lines', async () => {
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-read-'))
  try {
    const long = 'abc🧪中'.repeat(2400)
    await fs.writeFile(path.join(workspaceRoot, 'file.txt'), `alpha\r\n${long}\r\nomega`)
    const options = { workspaceRoot, filePath: 'file.txt', maxBytes: 512 }
    const start = await readWorkspaceFile(options)
    assert.match(start, /\n1\|alpha\nnext_offset_line: 2\nnext_offset_byte: 0$/)
    let offsetByte = 0
    let output = ''
    for (;;) {
      const page = await readWorkspaceFile({ ...options, offsetLine: 2, offsetByte, limitLines: 1 })
      const [row] = page.split('\n').slice(1)
      assert.ok(Buffer.byteLength(row) <= 511)
      assert.ok(!row.includes('\ufffd'))
      output += row.slice(2)
      if (/next_offset_line: 3/.test(page)) break
      const next = Number(/next_offset_byte: (\d+)/.exec(page)?.[1])
      assert.ok(next > offsetByte)
      offsetByte = next
    }
    assert.equal(output, long)
    assert.match(await readWorkspaceFile({ ...options, offsetLine: 3 }), /\n3\|omega$/)
    assert.match(await readWorkspaceFile({ ...options, offsetLine: 4 }), /past EOF/)
    await assert.rejects(readWorkspaceFile({ ...options, offsetLine: 2, offsetByte: 4 }), /UTF-8 character boundary/)
    await assert.rejects(readWorkspaceFile({ ...options, offsetLine: 1, offsetByte: 100 }), /past the end of this line/)
    await fs.writeFile(path.join(workspaceRoot, 'invalid.txt'), Buffer.from([0xff]))
    await assert.rejects(readWorkspaceFile({ ...options, filePath: 'invalid.txt' }), /invalid UTF-8/)
  } finally {
    await fs.rm(workspaceRoot, { recursive: true, force: true })
  }
})
