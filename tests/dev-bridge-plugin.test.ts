import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

test('dev DSH bridge plugin fixture exercises session, tools and completion', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
  const output = execFileSync(process.execPath, ['deploy/dsh-dev-bridge/plugin.test.mjs'], {
    cwd: root, encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'],
  })
  assert.match(output, /dev bridge plugin fixture passed/)
})
