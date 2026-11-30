import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { detectBinaryMimeType, readWorkspaceFile, readWorkspaceFileContent } from '../src/runtime/local-tools.js'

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

test('read supports chunked base64 binary reads and image sniffing with strict bounds', async () => {
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-read-bin-'))
  try {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK3cAAAAASUVORK5CYII=',
      'base64',
    )
    await fs.writeFile(path.join(workspaceRoot, 'pixel.png'), png)
    const imgRes = await readWorkspaceFileContent({ workspaceRoot, filePath: 'pixel.png', encoding: 'image' })
    assert.match(imgRes.text, /File: pixel\.png \(\d+ bytes, image\/png\)/)
    assert.equal(imgRes.image?.mimeType, 'image/png')
    assert.equal(imgRes.image?.data, png.toString('base64'))

    const bin = Buffer.alloc(1200)
    for (let i = 0; i < bin.length; i++) bin[i] = i % 256
    await fs.writeFile(path.join(workspaceRoot, 'blob.bin'), bin)
    const chunk1 = await readWorkspaceFileContent({ workspaceRoot, filePath: 'blob.bin', encoding: 'base64', maxBytes: 512 })
    assert.match(chunk1.text, /bytes: 0-512 of 1200/)
    assert.match(chunk1.text, /next_offset_byte: 512/)
    assert.equal(chunk1.image, undefined)
    const b64Part1 = chunk1.text.split('--- base64 ---\n')[1]
    const chunk2 = await readWorkspaceFileContent({ workspaceRoot, filePath: 'blob.bin', encoding: 'base64', offsetByte: 512, maxBytes: 512 })
    assert.match(chunk2.text, /bytes: 512-1024 of 1200/)
    const b64Part2 = chunk2.text.split('--- base64 ---\n')[1]
    const chunk3 = await readWorkspaceFileContent({ workspaceRoot, filePath: 'blob.bin', encoding: 'base64', offsetByte: 1024, maxBytes: 512 })
    assert.match(chunk3.text, /bytes: 1024-1200 of 1200/)
    assert.doesNotMatch(chunk3.text, /next_offset_byte:/)
    const b64Part3 = chunk3.text.split('--- base64 ---\n')[1]
    const reassembled = Buffer.concat([
      Buffer.from(b64Part1, 'base64'),
      Buffer.from(b64Part2, 'base64'),
      Buffer.from(b64Part3, 'base64'),
    ])
    assert.deepEqual(reassembled, bin)

    await assert.rejects(readWorkspaceFileContent({ workspaceRoot, filePath: 'blob.bin', encoding: 'image' }), /not a supported image/)
    await assert.rejects(readWorkspaceFileContent({ workspaceRoot, filePath: 'pixel.png', encoding: 'image', offsetByte: 1 }), /does not support offset_byte/)
    const hugePng = Buffer.concat([png.subarray(0, 8), Buffer.alloc(1024 * 1024 + 10)])
    await fs.writeFile(path.join(workspaceRoot, 'huge.png'), hugePng)
    await assert.rejects(readWorkspaceFileContent({ workspaceRoot, filePath: 'huge.png', encoding: 'image' }), /exceeds the .* byte limit/)
    assert.equal(detectBinaryMimeType(Buffer.from('%PDF-1.7')), 'application/pdf')
  } finally {
    await fs.rm(workspaceRoot, { recursive: true, force: true })
  }
})
