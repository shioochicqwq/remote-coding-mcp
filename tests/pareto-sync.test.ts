import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { batchEditWorkspaceFile } from '../src/runtime/local-tools.js'
import { applyAtomicEdits, EditError, normalizeEditArgs } from '../src/runtime/pareto-edit.js'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

test('normalizeEditArgs supports primary edits[], silent single-edit fallback, and rejects conflict/empty', () => {
  const batch = normalizeEditArgs({
    edits: [{ old_string: 'a', new_string: 'b' }],
  })
  assert.equal(batch.isBatch, true)
  assert.deepEqual(batch.edits, [{ old_string: 'a', new_string: 'b' }])

  const single = normalizeEditArgs({
    old_string: 'foo',
    new_string: 'bar',
    replace_all: true,
  })
  assert.equal(single.isBatch, false)
  assert.deepEqual(single.edits, [{ old_string: 'foo', new_string: 'bar', replace_all: true }])

  assert.throws(
    () => normalizeEditArgs({ edits: [{ old_string: 'a', new_string: 'b' }], old_string: 'a', new_string: 'c' }),
    (err: unknown) => err instanceof EditError && err.code === 'EDIT_ARGS_CONFLICT',
  )
  assert.throws(
    () => normalizeEditArgs({}),
    (err: unknown) => err instanceof EditError && err.code === 'EDIT_ARGS_EMPTY',
  )
})

test('applyAtomicEdits rejects non-object edit entries with INVALID_EDIT_ITEM', () => {
  assert.throws(
    () => applyAtomicEdits('hello world', [null as unknown as { old_string: string; new_string: string }]),
    (err: unknown) => err instanceof EditError && err.code === 'INVALID_EDIT_ITEM' && err.opIndex === 0,
  )
})

test('batchEditWorkspaceFile supports both edits[] and silent single-edit fallback atomically', async () => {
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-pareto-sync-'))
  try {
    const file = path.join(workspaceRoot, 'sample.txt')
    await fs.writeFile(file, '\ufeffalpha\r\nbeta\r\nalpha\r\n', 'utf8')

    // Silent single-edit fallback with replace_all
    const singleMsg = await batchEditWorkspaceFile({
      workspaceRoot,
      filePath: 'sample.txt',
      old_string: 'alpha',
      new_string: 'ALPHA',
      replace_all: true,
    })
    assert.match(singleMsg, /Applied 2 replacement\(s\) to sample\.txt\./)
    assert.equal(await fs.readFile(file, 'utf8'), '\ufeffALPHA\r\nbeta\r\nALPHA\r\n')

    // Primary edits[] batch mode
    const batchMsg = await batchEditWorkspaceFile({
      workspaceRoot,
      filePath: 'sample.txt',
      edits: [
        { old_string: 'beta', new_string: 'BETA' },
        { old_string: 'ALPHA', new_string: 'omega', replace_all: true },
      ],
    })
    assert.match(batchMsg, /Applied 2 atomic edit\(s\) \(3 replacement\(s\)\) to sample\.txt\./)
    assert.equal(await fs.readFile(file, 'utf8'), '\ufeffomega\r\nBETA\r\nomega\r\n')

    // Conflict does not touch file
    await assert.rejects(
      batchEditWorkspaceFile({
        workspaceRoot,
        filePath: 'sample.txt',
        edits: [{ old_string: 'BETA', new_string: 'x' }],
        old_string: 'BETA',
        new_string: 'y',
      }),
      (err: unknown) => err instanceof EditError && err.code === 'EDIT_ARGS_CONFLICT',
    )
    assert.equal(await fs.readFile(file, 'utf8'), '\ufeffomega\r\nBETA\r\nomega\r\n')
  } finally {
    await fs.rm(workspaceRoot, { recursive: true, force: true })
  }
})

test('DSH coding bridge config and launcher align with unified Pareto edit (dsh-preset-pareto@35f03cc)', async () => {
  const patchYml = await fs.readFile(path.join(repoRoot, 'deploy/dsh-coding-bridge/cordis.patch.yml'), 'utf8')
  // tool-fs disables native single-edit so pareto-batch-edit mounts unified `edit` without collision
  assert.match(patchYml, /name:\s*'@deepseek-ai\/dsh-tool-fs'[\s\S]*?edit:\s*false/)
  assert.match(patchYml, /name:\s*'dsh-preset-pareto\/batch-edit'/)

  const bridgeJs = await fs.readFile(path.join(repoRoot, 'deploy/dsh-coding-bridge/index.mjs'), 'utf8')
  // batch_edit is optional for backwards compatibility; unified edit allows silent single-edit fallback keys
  assert.match(bridgeJs, /OPTIONAL_TOOLS\s*=\s*new Set\(\['batch_edit'\]\)/)
  assert.match(bridgeJs, /EDIT_FALLBACK_KEYS\s*=\s*new Set\(\['old_string',\s*'new_string',\s*'replace_all'\]\)/)
})
