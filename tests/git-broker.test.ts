import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { GitBroker, type WorkerGit } from '../src/workspace/git-broker.js'

const repository = 'demo/allowed-repo'
const branch = 'task/ws_broker'
const destination = `refs/heads/${branch}`

async function setup() {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-broker-test-'))
  const checkoutDir = path.join(tmp, 'workspace')
  const seed = path.join(tmp, 'seed')
  const bare = path.join(tmp, 'remote.git')
  const gitEnv = {
    PATH: '/usr/bin:/bin', HOME: tmp, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Broker Test', GIT_AUTHOR_EMAIL: 'author@example.com',
    GIT_COMMITTER_NAME: 'Broker Test', GIT_COMMITTER_EMAIL: 'committer@example.com',
  }
  function git(cwd: string, ...args: string[]): string {
    const result = spawnSync('/usr/bin/git', args, { cwd, env: gitEnv, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  await fs.mkdir(checkoutDir)
  await fs.mkdir(seed)
  git(tmp, 'init', '--bare', '--template=', '--initial-branch=main', bare)
  git(seed, 'init', '--template=', '--initial-branch=main')
  await fs.writeFile(path.join(seed, 'source.txt'), 'base\n')
  git(seed, 'add', 'source.txt')
  git(seed, 'commit', '-m', 'base')
  const baseCommit = git(seed, 'rev-parse', 'HEAD')
  git(seed, 'tag', '-a', 'v1', '-m', 'base tag')
  git(seed, 'push', bare, 'HEAD:refs/heads/main', 'refs/tags/v1')
  const workerGit: WorkerGit = async (cwd, args, input, maxBytes) => {
    assert.equal(cwd, checkoutDir)
    const result = spawnSync('/usr/bin/git', args, { cwd, env: gitEnv, input, maxBuffer: maxBytes })
    if (result.error) throw result.error
    return { stdout: result.stdout, stderr: result.stderr, code: result.status ?? 1 }
  }
  const options = {
    rootDir: path.join(tmp, 'broker'), allowedRepos: [repository], testLocalRemotes: new Map([[repository, bare]]),
  }
  const broker = new GitBroker({ ...options, workerGit })
  const cloneInput = { repository, checkoutDir, branch, baseRef: 'v1' }
  const publishInput = { repository, checkoutDir, assignedBranch: branch, baseCommit }
  return { tmp, checkoutDir, seed, bare, git, workerGit, options, broker, cloneInput, publishInput }
}

test('broker sends only captured commits to one assigned branch with normal Git fast-forward semantics', async () => {
  const f = await setup()
  try {
    const base = await f.broker.clone(f.cloneInput)
    assert.deepEqual(base, { baseCommit: f.publishInput.baseCommit, baseRef: 'v1' })
    assert.equal(f.git(f.checkoutDir, 'symbolic-ref', 'HEAD'), destination)
    assert.equal(f.git(f.checkoutDir, 'rev-parse', 'refs/remotes/origin/main'), base.baseCommit)
    assert.equal(f.git(f.checkoutDir, 'cat-file', '-t', 'refs/tags/v1'), 'tag')
    await fs.writeFile(path.join(f.checkoutDir, 'source.txt'), 'committed change\n')
    f.git(f.checkoutDir, 'commit', '-am', 'worker commit')
    const first = f.git(f.checkoutDir, 'rev-parse', 'HEAD')
    await fs.writeFile(path.join(f.checkoutDir, 'source.txt'), 'uncommitted change\n')
    const result = await f.broker.publish(f.publishInput)
    assert.equal(result.branch, branch)
    assert.equal(result.headCommit, first)
    assert.equal(f.git(f.bare, 'show', `${destination}:source.txt`), 'committed change')
    assert.equal(f.git(f.bare, 'rev-parse', 'refs/heads/main'), base.baseCommit)
    assert.equal(f.git(f.checkoutDir, 'rev-parse', '@{upstream}'), first)
    f.git(f.checkoutDir, 'commit', '-am', 'next commit')
    const second = f.git(f.checkoutDir, 'rev-parse', 'HEAD')
    await f.broker.publish({ ...f.publishInput, branch, setUpstream: false })
    assert.equal(f.git(f.bare, 'rev-parse', destination), second)
    f.git(f.checkoutDir, 'reset', '--hard', first)
    await fs.writeFile(path.join(f.checkoutDir, 'source.txt'), 'diverging change\n')
    f.git(f.checkoutDir, 'commit', '-am', 'diverging commit')
    await assert.rejects(f.broker.publish(f.publishInput), /git push failed/)
    assert.equal(f.git(f.bare, 'rev-parse', destination), second)
    assert.deepEqual(await fs.readdir(f.options.rootDir), [])
  } finally {
    await fs.rm(f.tmp, { force: true, recursive: true })
  }
})

test('broker rejects unsupported destination, detached HEAD, and invalid object handoff', async () => {
  const f = await setup()
  try {
    await assert.rejects(f.broker.clone({ ...f.cloneInput, repository: 'demo/unknown' }), /allowlist/)
    await assert.rejects(f.broker.publish({ ...f.publishInput, branch: 'main' }), /protected branch/)
    await assert.rejects(f.broker.publish({ ...f.publishInput, branch: 'task/other' }), /assigned task branch/)
    await f.broker.clone(f.cloneInput)
    f.git(f.checkoutDir, 'checkout', '--detach', 'HEAD')
    await assert.rejects(f.broker.publish(f.publishInput), /without an attached HEAD/)
    f.git(f.checkoutDir, 'checkout', branch)
    const broker = new GitBroker({ ...f.options, workerGit: async (cwd, args, input, limit, mode) => {
      if (args.includes('pack-objects')) return { code: 0, stdout: Buffer.from('not a Git pack'), stderr: Buffer.alloc(0) }
      return f.workerGit(cwd, args, input, limit, mode)
    } })
    await assert.rejects(broker.publish(f.publishInput), /not a pack/)
    assert.equal(f.git(f.bare, 'for-each-ref', destination), '')
    assert.deepEqual(await fs.readdir(f.options.rootDir), [])
  } finally {
    await fs.rm(f.tmp, { force: true, recursive: true })
  }
})
