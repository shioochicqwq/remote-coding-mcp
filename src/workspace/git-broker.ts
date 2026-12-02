import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { assertWindowsPrivatePathsAsync } from '../platform/windows-acl.js'
import { killProcessTree } from '../runtime/shell.js'

export type WorkerGit = (
  checkoutDir: string,
  args: readonly string[],
  input: Buffer | undefined,
  maxOutputBytes: number,
  mode?: 'ro' | 'rw',
) => Promise<{ stdout: Buffer; stderr: Buffer; code: number }>

/** Trusted view of one assigned branch on the remote. */
export interface RemoteBranchState {
  /** Commit at the tip of the assigned branch, or `null` when the branch does not exist yet. */
  tip: string | null
  /** Whether the requested commit is reachable from `tip`; always false without a `commit`. */
  contained: boolean
}

export interface FastForwardResult {
  updated: boolean
  /** True when the checkout already matched the published tip (not an error). */
  upToDate: boolean
  reason?: string
  headCommit: string | null
  remoteTip: string | null
}

interface GitBrokerOptions {
  // Must be private to the broker and not mounted (even read-only) in a worker.
  rootDir: string
  allowedRepos: readonly string[]
  token?: string
  workerGit: WorkerGit
  // Trusted dependency injection for local tests only; never expose as configuration or a tool argument.
  testLocalRemotes?: ReadonlyMap<string, string>
}

const MAX_PACK_BYTES = 32 * 1024 * 1024
const MAX_PACK_OBJECTS = 100_000
const MAX_METADATA_BYTES = 128 * 1024
const MAX_REFS = 1024
const GIT_TIMEOUT_MS = 120_000
const PROTECTED_BRANCHES = new Set(['main', 'master', 'production', 'prod'])
const EXACT_REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9._-]{1,100}$/
const COMMIT_OID = /^[a-f0-9]{40}$/

type Remote = {
  url: string
  protocol: 'https' | 'file'
}

type GitResult = { stdout: Buffer; stderr: Buffer; code: number }

function exactRepo(repository: string): string {
  if (!EXACT_REPO.test(repository) || /\/(?:\.|\.\.)$|\.git$/i.test(repository)) {
    throw new Error('An exact GitHub owner/repository is required.')
  }
  return repository.toLowerCase()
}

function refTail(value: string): boolean {
  return value.length <= 240 && /^[A-Za-z0-9._/-]+$/.test(value) && !value.includes('..') &&
    !value.endsWith('.') && value.split('/').every((part) => part && !part.startsWith('.') && !part.endsWith('.lock'))
}

function taskRef(branch: string): string {
  if (!refTail(branch) || branch.startsWith('-') || branch.toLowerCase() === 'head') {
    throw new Error('Invalid assigned task branch.')
  }
  if (PROTECTED_BRANCHES.has(branch.toLowerCase())) {
    throw new Error('Refusing to push directly to a protected branch.')
  }
  return `refs/heads/${branch}`
}

function oidFrom(output: Buffer): string {
  const value = output.toString('utf8').trim()
  if (!COMMIT_OID.test(value)) throw new Error('Git did not return a full commit ID.')
  return value
}

function validatePack(bytes: Buffer): void {
  if (bytes.length < 32 || bytes.length > MAX_PACK_BYTES || bytes.toString('ascii', 0, 4) !== 'PACK') {
    throw new Error('Git object handoff is not a pack of the allowed size.')
  }
  const version = bytes.readUInt32BE(4)
  const objects = bytes.readUInt32BE(8)
  if ((version !== 2 && version !== 3) || objects < 1 || objects > MAX_PACK_OBJECTS) {
    throw new Error('Git object handoff has an unsupported format or too many objects.')
  }
}

/** Fixed executable, clean configuration and no transport unless a trusted destination was selected. */
function trustedGit(
  root: string,
  args: readonly string[],
  opts: { input?: Buffer; maxOutputBytes?: number; remote?: Remote; token?: string } = {},
): Promise<GitResult> {
  const maxOutputBytes = opts.maxOutputBytes ?? MAX_METADATA_BYTES
  const isWin32 = process.platform === 'win32'
  const isLinux = process.platform === 'linux'
  const androidBin = process.platform === 'android' ? path.dirname(process.execPath) : null
  const nullDevice = isWin32 ? 'NUL' : '/dev/null'
  const env: NodeJS.ProcessEnv = {
    PATH: androidBin ?? (isLinux ? '/usr/bin:/bin' : (process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin')),
    HOME: root, XDG_CONFIG_HOME: root, LC_ALL: 'C',
    GIT_CONFIG_GLOBAL: nullDevice, GIT_CONFIG_SYSTEM: nullDevice, GIT_CONFIG_NOSYSTEM: '1',
    GIT_CEILING_DIRECTORIES: path.dirname(root), GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: opts.remote?.protocol ?? '',
  }
  if (isWin32) {
    env.SystemRoot = process.env.SystemRoot
    env.USERPROFILE = root
    env.TEMP = root
    env.TMP = root
  }
  const config = [
    '--no-replace-objects', '-c', `core.hooksPath=${nullDevice}`, '-c', 'credential.helper=',
    '-c', 'protocol.allow=never', '-c', 'http.followRedirects=false', '-c', 'http.sslVerify=true',
    '-c', 'push.followTags=false', '-c', 'fetch.fsckObjects=true', '-c', 'transfer.bundleURI=false',
    '-c', 'gc.auto=0', '-c', 'pack.threads=1', '-c', 'pack.windowMemory=32m', '-c', 'pack.deltaCacheSize=32m',
  ]
  if (opts.remote?.protocol === 'https' && opts.token) {
    // Only this child sees the credential; not argv, a file, the broker's repository config, or a request to another URL.
    env.RCM_GIT_AUTH_HEADER = `Authorization: Basic ${Buffer.from(`x-access-token:${opts.token}`).toString('base64')}`
    config.push(`--config-env=http.${opts.remote.url}.extraHeader=RCM_GIT_AUTH_HEADER`)
  }
  // Preserve the existing Linux resource and executable boundary. Other
  // platforms do not supply prlimit and are restricted to local usage.
  const gitBin = androidBin ? path.join(androidBin, 'git') : isLinux ? '/usr/bin/git' : 'git'
  const usePrlimit = isLinux
  const spawnFile = usePrlimit ? '/usr/bin/prlimit' : gitBin
  const spawnArgs = usePrlimit
    ? ['--as=805306368:805306368', '--cpu=60:60', '--fsize=67108864:67108864', '--', gitBin, ...config, ...args]
    : [...config, ...args]
  return new Promise((resolve, reject) => {
    const child = spawn(spawnFile, spawnArgs, {
      cwd: root,
      detached: !isWin32,
      windowsHide: true,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let aborted: Error | undefined
    function abort(error: Error) {
      if (aborted) return
      aborted = error
      if (child.pid) {
        killProcessTree(child.pid, 'SIGKILL')
      }
    }
    const timer = setTimeout(() => abort(new Error('Git broker operation timed out.')), GIT_TIMEOUT_MS)
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    child.stdout.on('data', (bytes: Buffer) => {
      stdoutBytes += bytes.length
      if (stdoutBytes > maxOutputBytes) abort(new Error('Git broker output limit exceeded.'))
      else stdout.push(bytes)
    })
    child.stderr.on('data', (bytes: Buffer) => {
      stderrBytes += bytes.length
      if (stderrBytes > MAX_METADATA_BYTES) abort(new Error('Git broker diagnostic limit exceeded.'))
      else stderr.push(bytes)
    })
    child.stdin.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code !== 'EPIPE') abort(new Error('Git broker could not send object data to Git.'))
    })
    child.on('error', () => abort(new Error('Git broker could not start its trusted Git process.')))
    child.on('close', (code) => {
      clearTimeout(timer)
      if (aborted) reject(aborted)
      else resolve({ code: code ?? 1, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) })
    })
    child.stdin.end(opts.input)
  })
}

/** Exchanges Git objects with the worker, never its config, object directory, refs or remote. */
export class GitBroker {
  private readonly root: string
  private readonly repos = new Set<string>()
  private readonly allRepos: boolean
  private readonly fixtures = new Map<string, string>()
  private readonly token?: string
  private readonly workerGit: WorkerGit
  private readonly active = new Set<string>()

  constructor(options: GitBrokerOptions) {
    if (!path.isAbsolute(options.rootDir)) throw new Error('Git broker root must be absolute.')
    this.root = path.resolve(options.rootDir)
    this.token = options.token
    if (this.token && /[^\x21-\x7e]/.test(this.token)) throw new Error('Invalid GitHub credential.')
    this.workerGit = options.workerGit
    this.allRepos = options.allowedRepos.length === 1 && options.allowedRepos[0] === '*'
    if (!this.allRepos) for (const repository of options.allowedRepos) this.repos.add(exactRepo(repository))
    for (const [repository, destination] of options.testLocalRemotes ?? []) {
      const repo = exactRepo(repository)
      if ((!this.allRepos && !this.repos.has(repo)) || !path.isAbsolute(destination)) throw new Error('Invalid Git broker fixture.')
      this.fixtures.set(repo, path.resolve(destination))
    }
  }

  private remote(repository: string): Remote {
    const repo = exactRepo(repository)
    if (!this.allRepos && !this.repos.has(repo)) throw new Error('Repository is not in the Git broker allowlist.')
    const fixture = this.fixtures.get(repo)
    return fixture ? { url: fixture, protocol: 'file' } : { url: `https://github.com/${repo}.git`, protocol: 'https' }
  }

  private async temporary<T>(checkoutDir: string, callback: (dir: string) => Promise<T>): Promise<T> {
    const workerPath = path.resolve(checkoutDir)
    const overlaps = (a: string, b: string) => {
      const relative = path.relative(a, b)
      return !relative || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    }
    if (overlaps(workerPath, this.root) || overlaps(this.root, workerPath)) {
      throw new Error('Git broker and worker directories must not overlap.')
    }
    if (this.active.has(workerPath) || this.active.size >= 2) throw new Error('Git broker is busy; try again later.')
    this.active.add(workerPath)
    try {
      return await this.staging(callback)
    } finally {
      this.active.delete(workerPath)
    }
  }

  private async staging<T>(callback: (dir: string) => Promise<T>): Promise<T> {
    await fs.mkdir(this.root, { mode: 0o700, recursive: true })
    const stat = await fs.lstat(this.root)
    if (process.platform === 'win32') await assertWindowsPrivatePathsAsync([this.root])
    if (!stat.isDirectory() || (process.platform !== 'win32' && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()))) {
      throw new Error('Git broker root must be owner-only and owned by the broker.')
    }
    const dir = await fs.mkdtemp(path.join(this.root, 'transfer-'))
    try {
      return await callback(dir)
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  }

  /** Clones the remote bare into the broker staging directory for trusted inspection. */
  private async inspectRemote(
    dir: string,
    repository: string,
  ): Promise<{
    remote: Remote
    repoDir: string
    git: (args: readonly string[], opts?: Parameters<typeof trustedGit>[2]) => Promise<GitResult>
  }> {
    const remote = this.remote(repository)
    const repoDir = path.join(dir, 'repository.git')
    const result = await trustedGit(dir,
      ['clone', '--bare', '--no-local', '--no-recurse-submodules', '--template=', '--', remote.url, repoDir],
      { remote, token: this.token })
    if (result.code !== 0) throw new Error(`Git source clone failed (exit ${result.code}).`)
    const git = (args: readonly string[], opts?: Parameters<typeof trustedGit>[2]) =>
      trustedGit(dir, [`--git-dir=${repoDir}`, ...args], opts)
    return { remote, repoDir, git }
  }

  private async workerRaw(
    checkoutDir: string,
    args: readonly string[],
    opts: { input?: Buffer; maxOutputBytes?: number; mode?: 'ro' | 'rw' } = {},
  ): Promise<GitResult> {
    const max = opts.maxOutputBytes ?? MAX_METADATA_BYTES
    return this.workerGit(checkoutDir, ['--no-replace-objects', ...args], opts.input, max, opts.mode ?? 'rw')
  }

  private async worker(
    checkoutDir: string,
    args: readonly string[],
    opts: { input?: Buffer; maxOutputBytes?: number; mode?: 'ro' | 'rw' } = {},
  ): Promise<Buffer> {
    const result = await this.workerRaw(checkoutDir, args, opts)
    const max = opts.maxOutputBytes ?? MAX_METADATA_BYTES
    if (result.code !== 0 || result.stdout.length > max || result.stderr.length > MAX_METADATA_BYTES) {
      throw new Error('Workspace Git could not prepare or receive the object handoff.')
    }
    return result.stdout
  }

  async clone(input: {
    repository: string; checkoutDir: string; branch: string; baseRef?: string
  }): Promise<{ baseCommit: string; baseRef: string }> {
    const ref = taskRef(input.branch)
    const remote = this.remote(input.repository)
    if (input.baseRef !== undefined && (!refTail(input.baseRef) || input.baseRef.startsWith('-'))) {
      throw new Error('Invalid base branch, tag, or commit.')
    }
    return this.temporary(input.checkoutDir, async (dir) => {
      const repoDir = path.join(dir, 'repository.git')
      const result = await trustedGit(dir,
        ['clone', '--bare', '--no-local', '--no-recurse-submodules', '--template=', '--', remote.url, repoDir],
        { remote, token: this.token })
      if (result.code !== 0) throw new Error(`Git source clone failed (exit ${result.code}).`)
      const git = (args: readonly string[], opts?: Parameters<typeof trustedGit>[2]) =>
        trustedGit(dir, [`--git-dir=${repoDir}`, ...args], opts)
      const base = await git(['rev-parse', '--verify', '--end-of-options', `${input.baseRef ?? 'HEAD'}^{commit}`])
      if (base.code !== 0) throw new Error('The requested base is not a commit in this repository.')
      const baseCommit = oidFrom(base.stdout)
      const head = await git(['symbolic-ref', '--quiet', '--no-recurse', 'HEAD'])
      const headRef = head.code === 0 ? head.stdout.toString('utf8').trim() : ''
      const refs = await git(['for-each-ref', '--count=' + (MAX_REFS + 1), '--format=%(objectname) %(refname)', 'refs/heads', 'refs/tags'])
      if (refs.code !== 0) throw new Error('Git source refs could not be read.')
      const lines = refs.stdout.toString('utf8').trim().split('\n').filter(Boolean)
      if (lines.length > MAX_REFS) throw new Error('Git source has too many refs for workspace setup.')
      const objects = new Set([baseCommit])
      const updates: string[] = []
      let remoteHead: string | undefined
      for (const line of lines) {
        const match = /^([a-f0-9]{40}) (refs\/(heads|tags)\/.+)$/.exec(line)
        if (!match) throw new Error('Git source returned an unexpected ref.')
        const [, oid, source, kind] = match
        // These refs are generated by trusted Git, but are still external data. Only LF-free
        // update-ref fields from fully formed refs are written to the worker.
        if (/[\x00-\x20\x7f]/.test(source)) throw new Error('Git source returned an unexpected ref.')
        const local = kind === 'heads' ? `refs/remotes/origin/${source.slice('refs/heads/'.length)}` : source
        if (local === 'refs/remotes/origin/HEAD') continue
        objects.add(oid)
        updates.push(`create ${local} ${oid}`)
        if (source === headRef) remoteHead = local
      }
      const pack = await git(['pack-objects', '--stdout', '--revs'], {
        input: Buffer.from([...objects].join('\n') + '\n'), maxOutputBytes: MAX_PACK_BYTES,
      })
      if (pack.code !== 0) throw new Error('Git could not package the source repository.')
      validatePack(pack.stdout)
      await this.worker(input.checkoutDir, ['init', '--template=', '--object-format=sha1', `--initial-branch=${input.branch}`])
      await this.worker(input.checkoutDir, ['index-pack', '--stdin', '--strict', '--max-input-size=' + MAX_PACK_BYTES], { input: pack.stdout })
      await this.worker(input.checkoutDir, ['remote', 'add', '--', 'origin', remote.url])
      await this.worker(input.checkoutDir, ['update-ref', '--stdin'], { input: Buffer.from([...updates, `create ${ref} ${baseCommit}`].join('\n') + '\n') })
      if (remoteHead) await this.worker(input.checkoutDir, ['symbolic-ref', 'refs/remotes/origin/HEAD', remoteHead])
      await this.worker(input.checkoutDir, ['reset', '--hard', baseCommit])
      return { baseCommit, baseRef: input.baseRef ?? (headRef.startsWith('refs/heads/') ? headRef.slice('refs/heads/'.length) : 'HEAD') }
    })
  }

  async publish(input: {
    repository: string; checkoutDir: string; assignedBranch: string; branch?: string; baseCommit?: string; setUpstream?: boolean
  }): Promise<{ branch: string; headCommit: string; output: string }> {
    const branch = input.assignedBranch
    const destination = taskRef(branch)
    if (input.branch !== undefined) {
      taskRef(input.branch)
      if (input.branch !== branch) throw new Error('Push destination must be the assigned task branch.')
    }
    if (input.baseCommit !== undefined && !COMMIT_OID.test(input.baseCommit)) throw new Error('Invalid recorded base commit.')
    const remote = this.remote(input.repository)
    return this.temporary(input.checkoutDir, async (dir) => {
      const currentRef = (await this.worker(input.checkoutDir, ['symbolic-ref', '--quiet', '--no-recurse', 'HEAD'], { mode: 'ro' })
        .catch(() => { throw new Error('Cannot push without an attached HEAD on the assigned task branch.') })).toString('utf8').trim()
      if (currentRef !== destination) throw new Error('Switch to the assigned task branch before pushing.')
      const headCommit = oidFrom(await this.worker(input.checkoutDir, ['rev-parse', '--verify', '--end-of-options', `${destination}^{commit}`], { mode: 'ro' }))
      const pack = await this.worker(input.checkoutDir, ['pack-objects', '--stdout', '--revs'], {
        input: Buffer.from(`${headCommit}\n`), maxOutputBytes: MAX_PACK_BYTES, mode: 'ro',
      })
      validatePack(pack)
      const repoDir = path.join(dir, 'repository.git')
      const init = await trustedGit(dir, ['init', '--bare', '--template=', '--object-format=sha1', repoDir])
      if (init.code !== 0) throw new Error('Git broker could not initialize its staging repository.')
      const git = (args: readonly string[], opts?: Parameters<typeof trustedGit>[2]) =>
        trustedGit(dir, [`--git-dir=${repoDir}`, ...args], opts)
      const indexed = await git(['index-pack', '--stdin', '--strict', '--max-input-size=' + MAX_PACK_BYTES], { input: pack })
      if (indexed.code !== 0) throw new Error('Git broker rejected the uploaded pack.')
      const type = await git(['cat-file', '-t', headCommit])
      if (type.code !== 0 || type.stdout.toString('utf8').trim() !== 'commit') {
        throw new Error('Git object handoff did not contain the claimed commit.')
      }
      const checked = await git(['fsck', '--strict', '--full', '--no-reflogs', '--no-dangling', headCommit])
      if (checked.code !== 0) throw new Error('Git broker could not validate the commit object graph.')
      if (input.baseCommit) {
        const ancestry = await git(['merge-base', '--is-ancestor', input.baseCommit, headCommit])
        if (ancestry.code !== 0) throw new Error('The proposed commit does not descend from the recorded workspace base.')
      }
      const pushed = await git(['push', '--porcelain', '--no-verify', '--no-follow-tags', '--recurse-submodules=no',
        '--', remote.url, `${headCommit}:${destination}`], { remote, token: this.token })
      // Never return transport diagnostics verbatim. An authenticated remote may return arbitrary text.
      if (pushed.code !== 0) throw new Error(`git push failed (exit ${pushed.code}); the destination may have advanced or rejected the update.`)

      if (input.setUpstream !== false) {
        // Preserve the normal tracking side effect when possible, but never confuse a tracking
        // failure with a failed publication. This runs without a credential in the worker.
        try {
          const origin = (await this.worker(input.checkoutDir, ['remote', 'get-url', '--push', 'origin'], { mode: 'ro' })).toString('utf8').trim()
          if (origin === remote.url) {
            await this.worker(input.checkoutDir, ['update-ref', `refs/remotes/origin/${branch}`, headCommit])
            await this.worker(input.checkoutDir, ['config', '--local', '--replace-all', `branch.${branch}.remote`, 'origin'])
            await this.worker(input.checkoutDir, ['config', '--local', '--replace-all', `branch.${branch}.merge`, destination])
          }
        } catch { /* The remote ref update has already succeeded. */ }
      }
      return { branch, headCommit, output: `Published ${headCommit} to ${destination}.` }
    })
  }

  /**
   * Reads the assigned branch from the remote with trusted Git and, when `commit` is given,
   * reports whether that commit is reachable from the branch tip. A worker repository can
   * never influence this answer: only the broker's own clone is consulted.
   */
  async publishedState(input: { repository: string; branch: string; commit?: string }): Promise<RemoteBranchState> {
    const destination = taskRef(input.branch)
    if (input.commit !== undefined && !COMMIT_OID.test(input.commit)) {
      throw new Error('Invalid commit ID for a published-state check.')
    }
    return this.staging(async (dir) => {
      const { git } = await this.inspectRemote(dir, input.repository)
      const tipResult = await git(['rev-parse', '--verify', '--end-of-options', `${destination}^{commit}`])
      if (tipResult.code !== 0) return { tip: null, contained: false }
      const tip = oidFrom(tipResult.stdout)
      if (input.commit === undefined) return { tip, contained: false }
      if (input.commit === tip) return { tip, contained: true }
      const exists = await git(['cat-file', '-e', `${input.commit}^{commit}`])
      if (exists.code !== 0) return { tip, contained: false }
      const ancestor = await git(['merge-base', '--is-ancestor', input.commit, tip])
      return { tip, contained: ancestor.code === 0 }
    })
  }

  /**
   * Fast-forwards the checkout to the published tip of the assigned branch.
   * Preconditions are checked through the worker (attached HEAD on the assigned branch, clean
   * working tree) and through trusted Git (tip and ancestry). Only the objects reachable from
   * the trusted tip are handed to the worker, and the update is a plain `merge --ff-only`:
   * no reset, rebase or force is ever issued.
   */
  async fastForward(input: {
    repository: string
    checkoutDir: string
    assignedBranch: string
  }): Promise<FastForwardResult> {
    const destination = taskRef(input.assignedBranch)
    return this.temporary(input.checkoutDir, async (dir) => {
      const headResult = await this.workerRaw(input.checkoutDir,
        ['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}'], { mode: 'ro' })
      const headCommit = headResult.code === 0 ? oidFrom(headResult.stdout) : null

      const currentRef = await this.workerRaw(input.checkoutDir,
        ['symbolic-ref', '--quiet', '--no-recurse', 'HEAD'], { mode: 'ro' })
      if (currentRef.code !== 0) {
        return { updated: false, upToDate: false, headCommit, remoteTip: null,
          reason: 'The checkout has a detached HEAD; no fast-forward was attempted.' }
      }
      if (currentRef.stdout.toString('utf8').trim() !== destination) {
        return { updated: false, upToDate: false, headCommit, remoteTip: null,
          reason: `The checkout is not attached to the assigned branch "${input.assignedBranch}".` }
      }
      const status = await this.workerRaw(input.checkoutDir,
        ['status', '--porcelain=v1', '--untracked-files=normal'], { mode: 'ro' })
      if (status.code !== 0) {
        return { updated: false, upToDate: false, headCommit, remoteTip: null, reason: 'Git status could not be read from the workspace.' }
      }
      if (status.stdout.toString('utf8').trim().length > 0) {
        return { updated: false, upToDate: false, headCommit, remoteTip: null,
          reason: 'The working tree has uncommitted or untracked changes.' }
      }
      if (!headCommit) {
        return { updated: false, upToDate: false, headCommit: null, remoteTip: null, reason: 'The checkout has no readable HEAD commit.' }
      }

      const { git } = await this.inspectRemote(dir, input.repository)
      const tipResult = await git(['rev-parse', '--verify', '--end-of-options', `${destination}^{commit}`])
      if (tipResult.code !== 0) {
        return { updated: false, upToDate: false, headCommit, remoteTip: null,
          reason: 'The assigned branch does not exist on the remote yet.' }
      }
      const remoteTip = oidFrom(tipResult.stdout)
      if (remoteTip === headCommit) {
        return { updated: false, upToDate: true, headCommit, remoteTip, reason: 'The checkout is already at the published tip.' }
      }
      const ancestor = await git(['merge-base', '--is-ancestor', headCommit, remoteTip])
      if (ancestor.code !== 0) {
        return { updated: false, upToDate: false, headCommit, remoteTip,
          reason: 'The checkout has local commits that are not on the published branch; refusing to reset, rebase or force.' }
      }

      const pack = await git(['pack-objects', '--stdout', '--revs'], {
        input: Buffer.from(`${remoteTip}\n`), maxOutputBytes: MAX_PACK_BYTES,
      })
      if (pack.code !== 0) throw new Error('Git could not package the published branch.')
      validatePack(pack.stdout)
      await this.worker(input.checkoutDir, ['index-pack', '--stdin', '--strict', '--max-input-size=' + MAX_PACK_BYTES],
        { input: pack.stdout })
      await this.worker(input.checkoutDir, ['update-ref', `refs/remotes/origin/${input.assignedBranch}`, remoteTip])
      await this.worker(input.checkoutDir,
        ['-c', 'core.hooksPath=/dev/null', 'merge', '--ff-only', '--no-edit', remoteTip])
      const after = oidFrom(await this.worker(input.checkoutDir,
        ['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}'], { mode: 'ro' }))
      if (after !== remoteTip) throw new Error('Fast-forward did not reach the published tip.')
      return { updated: true, upToDate: false, headCommit: after, remoteTip }
    })
  }
}
