// Trusted operator helper for an isolated deployment smoke only. These records
// create one disposable fixture without contacting GitHub or touching user workspaces.
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createManualClient } from '../../dist/src/auth/client-registry.js'
import { StateStore } from '../../dist/src/workspace/store.js'

const [data, workspaceRoot, registry, credentials] = process.argv.slice(2)
if (![data, workspaceRoot, registry, credentials].every(p => p && path.isAbsolute(p))) throw new Error('Expected four absolute fixture paths.')
const store = new StateStore(data)
await store.init()
const id = 'ws_' + randomBytes(12).toString('hex')
const checkout = path.join(workspaceRoot, id, 'checkout')
await fs.mkdir(path.dirname(checkout), { mode: 0o700 })
await fs.mkdir(checkout, { mode: 0o700 })
const git = (...args) => execFileSync('/usr/bin/git', args, { cwd: checkout, timeout: 5000, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: checkout }, stdio: ['ignore', 'pipe','pipe'] }).trim()
const branch = `task/${id}`
git('init', '--initial-branch', branch)
await fs.writeFile(path.join(checkout, 'note.txt'), 'fixture\n', { flag: 'wx' })
git('add', 'note.txt')
git('-c', 'user.name=RCM Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'synthetic fixture')
const principal = await createManualClient(registry, 'RCM coexistence smoke', 'https://client.example.test/rcm-smoke', credentials)
await store.saveWorkspace({ id, repository: 'demo/rcm-smoke', task: 'Synthetic coexistence smoke', principal,
  assignedBranch: branch, branch, baseCommit: git('rev-parse','HEAD'), baseRef: 'main', checkoutDir: checkout,
  runtimeProvider: 'native', createdAt: Date.now(), updatedAt: Date.now() })
console.log(id)
