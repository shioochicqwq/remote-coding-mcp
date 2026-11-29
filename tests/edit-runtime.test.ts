import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { batchEditWorkspaceFile, writeWorkspaceFile } from '../src/runtime/local-tools.js'

test('exact edits preserve CRLF, BOM, and executable mode; failures do not write', async () => {
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-edit-'))
  const script = path.join(workspaceRoot, 'run.sh')
  const old = '\ufeff#!/bin/sh\r\necho old\r\n'
  try {
    await fs.writeFile(script, old, { mode: 0o750 })
    const options = { workspaceRoot, filePath: 'run.sh' }
    await assert.rejects(batchEditWorkspaceFile({ ...options, edits: [
      { old_string: 'echo old', new_string: 'echo new' }, { old_string: 'absent', new_string: 'new' },
    ] }), /#2 failed/)
    assert.equal(await fs.readFile(script, 'utf8'), old)
    await assert.rejects(batchEditWorkspaceFile({ ...options, edits: [{ old_string: 'old', new_string: 'x'.repeat(4 * 1024 * 1024) }] }), /output size limit/)
    assert.equal(await fs.readFile(script, 'utf8'), old)
    await batchEditWorkspaceFile({ ...options, edits: [{ old_string: 'echo old', new_string: 'echo new $&', replace_all: true }] })
    assert.equal(await fs.readFile(script, 'utf8'), '\ufeff#!/bin/sh\r\necho new $&\r\n')
    assert.equal((await fs.stat(script)).mode & 0o777, 0o750)
    await assert.rejects(writeWorkspaceFile({ ...options, content: 'replacement' }), /already exists/)
    await writeWorkspaceFile({ ...options, content: 'replacement', overwrite: true })
    assert.equal((await fs.stat(script)).mode & 0o777, 0o750)
    await writeWorkspaceFile({ workspaceRoot, filePath: 'new/file.txt', content: 'created' })
    assert.equal(await fs.readFile(path.join(workspaceRoot, 'new/file.txt'), 'utf8'), 'created')
  } finally {
    await fs.rm(workspaceRoot, { recursive: true, force: true })
  }
})
