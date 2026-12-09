import { type ChildProcess, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import { diskVolumes, DiskAdmission, DEFAULT_INSTALL_ESTIMATE } from './disk.js'
import fs from 'node:fs/promises'
import { createWriteStream } from 'node:fs'
import path from 'node:path'
import type { ServerConfig } from '../config.js'
import { type JobRecord, StateStore } from '../workspace/store.js'
import type { WorkspaceManager } from '../workspace/manager.js'
import {
  type DependencyProxyHandle,
  cleanupStaleEgressSockets,
  startDependencyProxy,
} from '../net/dependency-proxy.js'
import { SANDBOX_WORKSPACE, buildSandboxLaunch, dependencyProxyEnv } from './sandbox.js'
import { startEgressBridge, type EgressBridgeHandle } from '../net/net-bridge.js'
import { resolveSharedArtifacts, type SharedRuntimeArtifacts } from './runtime-artifacts.js'
import { sandboxRuntime } from './sandbox-runner.js'
import { killProcessTree, resolveShell } from './shell.js'
import { launchIdentity } from './worker-launch.js'

const SENSITIVE_ENV_RE =
  /TOKEN|SECRET|PASSWORD|PASSWD|KEY|AUTH|COOKIE|CREDENTIAL|PRIVATE|SSH_|GITHUB_|OAUTH_/i
const LOG_LIMIT_BYTES = 2 * 1024 * 1024
const MIN_PAGE_BYTES = 512
const MAX_PAGE_BYTES = 256 * 1024
const MAX_CWD_LENGTH = 4096
const MAX_STDIN_BYTES = 64 * 1024
const MAX_STDIN_WAIT_MS = 5000

/** `network` modes accepted by `exec`. */
export type ExecNetworkMode = 'off' | 'dependencies'

interface ResolvedWorkingDir {
  /** Canonical workspace checkout root; mounted at /workspace in the sandbox. */
  root: string
  /** Host path of the requested working directory, for the local backend. */
  hostPath: string
  /** In-sandbox path of the requested working directory. */
  sandboxPath: string
}

interface ActiveProcess {
  proc: ChildProcess
  timer: NodeJS.Timeout
  containerName: string | null
  stdinOpen: boolean
  outputCapped: boolean
  egress: DependencyProxyHandle | null
  /** Loopback bridge used only by the full-access backend; sandbox jobs use the mounted socket. */
  bridge: EgressBridgeHandle | null
  markCancelled: () => void
  finished: Promise<JobRecord>
}

export interface ExecResult {
  job: JobRecord
  output: string
  cursor: number
  nextCursor: number
  totalBytes: number
  /** True when the log retains unread bytes after nextCursor. */
  truncated: boolean
  /** True when the log reached its storage cap and discarded output. */
  outputCapped: boolean
}

// Do not consume an incomplete UTF-8 sequence on a page boundary or at the current
// end of a running log. Invalid bytes still decode with Node's usual replacement text.
function completeUtf8PrefixLength(bytes: Buffer): number {
  let lead = bytes.length - 1
  while (lead >= 0 && bytes.length - lead <= 3 && (bytes[lead] & 0xc0) === 0x80) lead--
  const first = bytes[lead]
  const available = bytes.length - lead
  const expected = first >= 0xc2 && first <= 0xdf ? 2
    : first >= 0xe0 && first <= 0xef ? 3
    : first >= 0xf0 && first <= 0xf4 ? 4
    : 0
  if (available >= expected) return bytes.length

  const second = bytes[lead + 1]
  if (available > 1 && ((first === 0xe0 && second < 0xa0) || (first === 0xed && second >= 0xa0) ||
      (first === 0xf0 && second < 0x90) || (first === 0xf4 && second >= 0x90))) return bytes.length
  return lead
}

async function waitForJob<T>(finished: Promise<T>, waitMs: number): Promise<T | void> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([finished, new Promise<void>((resolve) => { timer = setTimeout(resolve, waitMs) })])
  } finally {
    clearTimeout(timer)
  }
}

export function withinRoot(root: string, target: string, platform: NodeJS.Platform = process.platform): boolean {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix
  const normRoot = pathImpl.resolve(root)
  const normTarget = pathImpl.resolve(target)
  const rel = platform === 'win32'
    ? pathImpl.relative(normRoot.toLowerCase(), normTarget.toLowerCase())
    : pathImpl.relative(normRoot, normTarget)
  if (rel === '') return true
  if (rel === '..' || rel.startsWith(`..${pathImpl.sep}`)) return false
  if (pathImpl.isAbsolute(rel)) return false
  return true
}

export class JobManager {
  private readonly logsDir: string
  private readonly runtimeArtifacts?: SharedRuntimeArtifacts
  private readonly disk = new DiskAdmission()
  private readonly active = new Map<string, ActiveProcess>()
  private pendingJobs = 0
  private shuttingDown = false
  private readonly pendingLaunches = new Set<Promise<void>>()

  constructor(
    private readonly config: ServerConfig,
    private readonly store: StateStore,
    private readonly workspaces: WorkspaceManager,
  ) {
    this.logsDir = path.join(config.dataDir, 'logs', 'jobs')
    if (config.sharedRuntimeArtifacts && config.execBackend !== 'podman') {
      this.runtimeArtifacts = resolveSharedArtifacts(config.sharedRuntimeArtifacts, [
        config.dataDir, config.workspaceDir, config.oauthClientRegistry,
        config.agentDsh?.modelKeyFile ?? '', config.agentAgyRemote?.tokenFile ?? '',
        process.env.CREDENTIALS_DIRECTORY ?? '',
      ])
    }
  }

  async init(): Promise<number> {
    await fs.mkdir(this.logsDir, { recursive: true })
    // A crashed process leaves the per-job proxy socket behind; only socket files are removed.
    await cleanupStaleEgressSockets(this.config.dataDir)
    // Any job still marked `running` after a restart must be marked `interrupted`, never `succeeded`.
    return this.store.markRunningJobsInterrupted()
  }

  private buildScrubbedEnv(checkoutDir: string): NodeJS.ProcessEnv {
    const clean: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      LANG: process.env.LANG ?? 'C.UTF-8',
      TERM: 'dumb',
      NO_COLOR: '1',
      CI: 'true',
      HOME: checkoutDir,
      GIT_TERMINAL_PROMPT: '0',
    }
    // Reuse the service's release Node even when the public worker PATH lacks node.
    // An operator override is effective only for command jobs, not for broker internals.
    clean.PATH = [path.dirname(this.runtimeArtifacts?.node ?? process.execPath), clean.PATH].join(path.delimiter)
    if (this.runtimeArtifacts?.npm) clean.RCM_NPM_CLI = path.join(this.runtimeArtifacts.npm, 'bin', 'npm-cli.js')
    if (this.runtimeArtifacts?.dsh) clean.RCM_DSH_ARTIFACTS = this.runtimeArtifacts.dsh
    if (this.runtimeArtifacts?.packages) clean.RCM_PACKAGE_ARCHIVES = this.runtimeArtifacts.packages
    if (process.platform === 'android') {
      const prefix = path.dirname(path.dirname(process.execPath))
      clean.PREFIX = prefix
      clean.PATH = path.join(prefix, 'bin') + ':' + clean.PATH
      clean.TMPDIR = path.join(prefix, 'tmp')
    }
    if (process.platform === 'win32') {
      if (process.env.SystemRoot) clean.SystemRoot = process.env.SystemRoot
      // Windows tools otherwise see the operator's home in USERPROFILE or fail to start.
      clean.USERPROFILE = checkoutDir
      clean.TEMP = checkoutDir
      clean.TMP = checkoutDir
    }
    for (const [k, v] of Object.entries(process.env)) {
      if (!v) continue
      if (k in clean) continue
      if (SENSITIVE_ENV_RE.test(k)) continue
      if (['NODE_ENV', 'TMPDIR', 'TZ', 'LC_ALL'].includes(k)) {
        clean[k] = v
      }
    }
    return clean
  }

  async execCommand(input: {
    workspaceId: string
    command: string
    timeoutMs?: number
    syncWaitMs?: number
    maxBytes?: number
    principal?: string
    /** Working directory relative to the workspace root. Defaults to the workspace root. */
    cwd?: string
    /**
     * Defaults to 'off'. 'dependencies' is isolated-profile only and registry-allowlisted. With the
     * full-access backend the proxy is offered through package-manager environment variables, which
     * discourages but cannot prevent other host-network traffic.
     */
    network?: ExecNetworkMode
    expectedDiskBytes?: number
    /** Keep stdin pipe open so subsequent job_status calls can write stdin or close EOF. */
    stdinOpen?: boolean
  }): Promise<ExecResult> {
    if (this.shuttingDown) throw new Error('Service is shutting down.')
    await this.workspaces.requireWorkspace(input.workspaceId, input.principal)
    if (this.shuttingDown) throw new Error('Service is shutting down.')
    const network = input.network ?? 'off'
    if (network !== 'off' && network !== 'dependencies') {
      throw new Error(`Unsupported network mode "${String(input.network)}". Use "off" or "dependencies".`)
    }
    if (network === 'dependencies') {
      if (this.config.deploymentProfile !== 'isolated') {
        throw new Error("network: 'dependencies' is only available in the isolated deployment profile.")
      }
      if (this.config.execBackend !== 'sandbox' && this.config.execBackend !== 'local') {
        throw new Error("network: 'dependencies' requires the bubblewrap sandbox or the local (full access) backend.")
      }
      if (this.config.dependencyAllowHosts.length === 0) {
        throw new Error(
          "network: 'dependencies' is disabled because DEPENDENCY_ALLOW_HOSTS is empty.",
        )
      }
    }
    if (this.active.size + this.pendingJobs >= this.config.maxConcurrentJobs) {
      throw new Error(
        `Concurrent job limit reached (${this.config.maxConcurrentJobs} running). Check job_status or cancel a running job first.`,
      )
    }

    const jobId = `job_${crypto.randomBytes(12).toString('hex')}`
    const logPath = path.join(this.logsDir, `${jobId}.log`)
    const releaseWorkspace = this.workspaces.reserveWorkspace(input.workspaceId)
    this.pendingJobs++
    let finishLaunch!: () => void
    const launch = new Promise<void>(resolve => { finishLaunch = resolve })
    this.pendingLaunches.add(launch)
    const releaseLaunch = () => { this.pendingLaunches.delete(launch); finishLaunch() }
    let pending = true
    let releaseDisk: (() => void) | undefined
    let egress: DependencyProxyHandle | null = null
    let bridge: EgressBridgeHandle | null = null
    try {
      const ws = await this.workspaces.requireWorkspace(input.workspaceId, input.principal)
      const workingDir = await this.resolveWorkingDir(ws.checkoutDir, input.cwd)
      const estimate = input.expectedDiskBytes ?? 0
      if (!Number.isSafeInteger(estimate) || estimate < 0) throw new Error('Invalid expectedDiskBytes.')
      const volumes = await diskVolumes(this.config.workspaceDir, this.config.dataDir)
      releaseDisk = this.disk.acquire(volumes, Math.max(estimate, network === 'dependencies'
        ? this.config.installEstimateBytes ?? DEFAULT_INSTALL_ESTIMATE : 0), this.config.diskFloorBytes)
      await fs.writeFile(logPath, '', { mode: 0o600, flag: 'wx' })

      const timeoutMs = Math.min(
        this.config.maxJobTimeoutMs,
        Math.max(1000, input.timeoutMs ?? this.config.maxJobTimeoutMs),
      )
      const syncWaitMs = Math.min(30_000, Math.max(50, input.syncWaitMs ?? this.config.syncWaitMs))
      const containerName = this.config.execBackend === 'podman' ? `rcm-${jobId}` : null
      if (network === 'dependencies') {
        // The socket and its directory live in DATA_DIR, never in the workspace, and the host
        // path is passed to no tool response and written to no log.
        egress = await startDependencyProxy({
          jobId,
          dataDir: this.config.dataDir,
          allowHosts: this.config.dependencyAllowHosts,
        })
        if (this.config.execBackend === 'local') {
          // Full access keeps host networking, so this is an opt-in constrained path for package
          // managers (proxy environment), not a network boundary.
          bridge = await startEgressBridge({ socketPath: egress.socketPath, port: 0 })
        }
      }
      if (this.shuttingDown) throw new Error('Service is shutting down.')
      const stdinOpen = input.stdinOpen === true
      const dependencyEnv = bridge ? dependencyProxyEnv(bridge.port) : undefined
      const proc = this.spawnCommand(workingDir, input.command, containerName, egress?.socketPath, stdinOpen, dependencyEnv)
      proc.stdin?.on('error', () => { /* child may exit or close stdin early */ })

      const record: JobRecord = {
        id: jobId,
        workspaceId: ws.id,
        principal: input.principal,
        command: input.command,
        status: 'running',
        exitCode: null,
        signal: null,
        logPath,
        startedAt: Date.now(),
        endedAt: null,
        pid: proc.pid ?? null,
        containerName,
      }
      const saved = this.store.saveJob(record)
      // Attach listeners before waiting for storage; short-lived children may exit immediately.
      void saved.catch(() => this.terminateProcess(proc, containerName))
      const logStream = createWriteStream(logPath, { flags: 'a' })
      let logBytes = 0
      let logError = false
      let timedOut = false
      let cancelled = false
      logStream.on('error', () => {
        logError = true
        this.terminateProcess(proc, containerName)
      })
      const timer = setTimeout(() => {
        timedOut = true
        this.terminateProcess(proc, containerName)
      }, timeoutMs)

      const finished = new Promise<JobRecord>((resolve, reject) => {
        const finalize = async (code: number | null, sig: NodeJS.Signals | null) => {
          clearTimeout(timer)
          // Tear down the proxy socket as soon as the job's process is gone.
          const bridgeHandle = active.bridge
          active.bridge = null
          if (bridgeHandle) await bridgeHandle.close().catch(() => {})
          const egressHandle = active.egress
          active.egress = null
          if (egressHandle) await egressHandle.close().catch(() => {})
          if (proc.pid === undefined && !logError) logStream.write('\n[exec failed to start]\n')
          if (!logStream.closed) {
            await new Promise<void>((closed) => {
              logStream.once('close', closed)
              logStream.end()
            })
          }
          await saved
          const current = (await this.store.getJob(jobId)) ?? record
          if (active.outputCapped) current.outputCapped = true
          if (current.status === 'running') {
            if (cancelled) current.status = 'cancelled'
            else if (this.shuttingDown) current.status = 'interrupted'
            else if (timedOut) current.status = 'timed_out'
            else if (code === 0 && !logError) current.status = 'succeeded'
            else current.status = 'failed'
          }
          current.exitCode = code
          current.signal = sig
          current.endedAt = Date.now()
          await this.store.saveJob(current)
          ws.updatedAt = Date.now()
          await this.store.saveWorkspace(ws)
          return current
        }

        proc.once('error', () => { /* close also fires when spawning fails */ })
        proc.once('close', (code, sig) => {
          void finalize(code, sig).finally(() => {
            releaseDisk?.()
            this.active.delete(jobId)
            releaseWorkspace()
          }).then(resolve, reject)
        })
      })
      void finished.catch(() => {})
      const active: ActiveProcess = {
        proc, timer, containerName, stdinOpen, outputCapped: false, egress, bridge, finished,
        markCancelled: () => { cancelled = true },
      }
      this.active.set(jobId, active)
      for (const src of [proc.stdout, proc.stderr]) {
        src?.on('data', (chunk: Buffer) => {
          if (logError) return
          const remaining = LOG_LIMIT_BYTES - logBytes
          if (chunk.length > remaining && !active.outputCapped) {
            active.outputCapped = true
            // Persist once while the child can still be running; finalization also saves it.
            void this.store.markJobOutputCapped(jobId).catch(() => {})
          }
          if (remaining <= 0) return
          const bounded = chunk.subarray(0, remaining)
          logBytes += bounded.length
          if (!logStream.write(bounded)) {
            src.pause()
            const resume = () => {
              logStream.off('drain', resume)
              logStream.off('error', resume)
              src.resume()
            }
            logStream.once('drain', resume)
            logStream.once('error', resume)
          }
        })
      }

      this.pendingJobs--
      pending = false
      releaseLaunch()
      await saved
      await waitForJob(finished, syncWaitMs)
      return await this.readJobWindow(jobId, 0, input.maxBytes, input.principal)
    } finally {
      if (pending) {
        releaseDisk?.()
        this.pendingJobs--
        releaseWorkspace()
        const bridgeHandle = bridge
        bridge = null
        if (bridgeHandle) await bridgeHandle.close().catch(() => {})
        const egressHandle = egress
        egress = null
        if (egressHandle) await egressHandle.close().catch(() => {})
        releaseLaunch()
      }
    }
  }

  /**
   * Resolves `cwd` inside the checkout with realpath, so `..`, absolute paths, symlink escapes and
   * non-directories are rejected before any process starts. Returns the host path for the local
   * backend and the `/workspace/...` path for the sandbox and container backends.
   */
  private async resolveWorkingDir(checkoutDir: string, requested: string | undefined): Promise<ResolvedWorkingDir> {
    let root: string
    try {
      root = await fs.realpath(checkoutDir)
    } catch {
      throw new Error('The workspace checkout is unavailable.')
    }
    if (requested === undefined || requested === '') return { root, hostPath: root, sandboxPath: SANDBOX_WORKSPACE }
    if (typeof requested !== 'string') throw new Error('cwd must be a string.')
    if (requested.length > MAX_CWD_LENGTH) throw new Error(`cwd must be at most ${MAX_CWD_LENGTH} characters.`)
    if (requested.includes('\0')) throw new Error('cwd must not contain NUL bytes.')
    if (requested.includes('\\')) throw new Error('cwd must use forward slashes.')
    if (path.posix.isAbsolute(requested) || path.isAbsolute(requested)) {
      throw new Error('cwd must be a relative path inside the workspace, not an absolute path.')
    }
    if (path.posix.normalize(requested) !== requested || requested.split('/').includes('..')) {
      throw new Error('cwd must not contain "." or ".." segments or escape the workspace.')
    }
    const candidate = path.resolve(root, requested)
    if (!withinRoot(root, candidate)) throw new Error('cwd must stay inside the workspace.')
    let real: string
    try {
      real = await fs.realpath(candidate)
    } catch {
      throw new Error(`cwd "${requested}" does not exist inside the workspace.`)
    }
    if (!withinRoot(root, real)) throw new Error(`cwd "${requested}" resolves outside the workspace.`)
    const stat = await fs.stat(real)
    if (!stat.isDirectory()) throw new Error(`cwd "${requested}" is not a directory.`)
    const relative = path.relative(root, real)
    if (!relative) return { root, hostPath: real, sandboxPath: SANDBOX_WORKSPACE }
    const segments = relative.split(path.sep).join('/')
    return { root, hostPath: real, sandboxPath: `${SANDBOX_WORKSPACE}/${segments}` }
  }

  private spawnCommand(
    workingDir: ResolvedWorkingDir,
    command: string,
    containerName: string | null,
    egressSocket?: string,
    stdinOpen = false,
    dependencyEnv?: Record<string, string>,
  ): ChildProcess {
    const stdinMode = stdinOpen ? 'pipe' : 'ignore'
    if (this.config.execBackend === 'sandbox') {
      const launch = buildSandboxLaunch({
        workspaceDir: workingDir.root,
        workingDir: workingDir.sandboxPath,
        command: '/bin/bash',
        args: ['--noprofile', '--norc', '-c', command],
        ...sandboxRuntime(this.runtimeArtifacts),
        ...(egressSocket ? { egressSocket } : {}),
      })
      return spawn(launch.file, launch.args, { env: launch.env, detached: true, stdio: [stdinMode, 'pipe', 'pipe'] })
    }
    if (containerName) {
      const podmanArgs = [
        'run',
        ...(stdinOpen ? ['-i'] : []),
        '--rm',
        '--name',
        containerName,
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        '--pids-limit=256',
        '--memory=1g',
        '--cpus=2',
        '--network',
        this.config.podmanNetwork,
        '-v',
        `${workingDir.root}:/workspace:rw`,
        '-w',
        workingDir.sandboxPath,
        '-e',
        'CI=true',
        '-e',
        'TERM=dumb',
        this.config.podmanImage,
        'sh',
        '-lc',
        command,
      ]
      return spawn('podman', podmanArgs, { detached: true, stdio: [stdinMode, 'pipe', 'pipe'] })
    }
    const shell = resolveShell()
    const launch = launchIdentity(this.config.workerIdentity, shell.file, shell.argsFor(command), {
      cwd: workingDir.hostPath,
      env: { ...this.buildScrubbedEnv(workingDir.root), ...(dependencyEnv ?? {}) },
    })
    return spawn(launch.file, launch.args, {
      cwd: launch.cwd, env: launch.env,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: [stdinMode, 'pipe', 'pipe'],
    })
  }

  private terminateProcess(proc: ChildProcess, containerName: string | null): void {
    try {
      if (proc.stdin && !proc.stdin.destroyed) proc.stdin.destroy()
    } catch {
      // ignore
    }
    if (containerName) {
      const cleanup = spawn('podman', ['rm', '-f', containerName], { stdio: 'ignore' })
      cleanup.once('error', () => { /* the runtime may be unavailable */ })
      cleanup.unref()
    }
    if (proc.pid) {
      killProcessTree(proc.pid, 'SIGTERM')
      // Windows already uses a forced tree kill; don't target a reused PID later.
      if (process.platform === 'win32') return
      setTimeout(() => {
        if (proc.exitCode === null && proc.pid) {
          killProcessTree(proc.pid, 'SIGKILL')
        }
      }, 2000).unref()
    }
  }

  private async requireJob(jobId: string, principal?: string): Promise<JobRecord> {
    const notFound = () => new Error(`Job "${jobId}" not found.`)
    const job = await this.store.getJob(jobId)
    // Do not disclose jobs started by another client, even in a shared checkout.
    if (!job || !await this.workspaces.canAccessJob(job, principal)) throw notFound()
    return job
  }

  async writeJobStdin(input: {
    jobId: string
    stdin?: string
    closeStdin?: boolean
    waitMs?: number
    cursor?: number
    maxBytes?: number
    principal?: string
  }): Promise<ExecResult> {
    const job = await this.requireJob(input.jobId, input.principal)
    const active = this.active.get(input.jobId)
    if (!active || job.status !== 'running') {
      throw new Error(`Job "${input.jobId}" is not running (status: ${job.status}).`)
    }
    if (!active.stdinOpen || !active.proc.stdin) {
      throw new Error(`Job "${input.jobId}" was not started with stdin_open=true.`)
    }
    const stream = active.proc.stdin
    if (input.stdin !== undefined) {
      const payload = Buffer.from(input.stdin, 'utf8')
      if (payload.length > MAX_STDIN_BYTES) {
        throw new Error(`stdin write exceeds the ${MAX_STDIN_BYTES} byte limit.`)
      }
      if (stream.writableEnded || stream.destroyed) {
        throw new Error(`stdin for job "${input.jobId}" is already closed.`)
      }
      await new Promise<void>((resolve, reject) => {
        stream.write(payload, (err) => {
          if (err && (err as NodeJS.ErrnoException).code !== 'EPIPE') reject(err)
          else resolve()
        })
      })
    }
    if (input.closeStdin) {
      if (!stream.writableEnded && !stream.destroyed) {
        await new Promise<void>((resolve) => {
          stream.end(() => resolve())
        })
      }
    }
    const waitMs = Math.min(MAX_STDIN_WAIT_MS, Math.max(0, Math.trunc(input.waitMs ?? 200)))
    if (waitMs > 0) {
      await waitForJob(active.finished, waitMs)
    }
    return this.readJobWindow(input.jobId, input.cursor, input.maxBytes, input.principal)
  }

  async cancelJob(
    jobId: string,
    principal?: string,
    cursor = 0,
    maxBytes = this.config.maxOutputBytes,
  ): Promise<ExecResult> {
    const job = await this.requireJob(jobId, principal)
    const active = this.active.get(jobId)
    if (active && job.status === 'running') {
      active.markCancelled()
      this.terminateProcess(active.proc, active.containerName)
      await waitForJob(active.finished, 3000)
      // Cancellation must not leave the per-job egress socket behind even if teardown lags.
      await active.egress?.close().catch(() => {})
    } else if (job.status === 'running') {
      job.status = 'cancelled'
      job.endedAt = Date.now()
      await this.store.saveJob(job)
    }
    return this.readJobWindow(jobId, cursor, maxBytes, principal)
  }

  async readJobWindow(
    jobId: string,
    cursor = 0,
    maxBytes = this.config.maxOutputBytes,
    principal?: string,
  ): Promise<ExecResult> {
    const job = await this.requireJob(jobId, principal)
    const safeCursor = Number.isNaN(cursor) ? 0 : Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.floor(cursor)))
    const configuredLimit = Math.max(MIN_PAGE_BYTES, Math.min(MAX_PAGE_BYTES, this.config.maxOutputBytes))
    const safeLimit = Math.max(MIN_PAGE_BYTES, Math.min(configuredLimit,
      Number.isFinite(maxBytes) ? Math.floor(maxBytes) : configuredLimit))

    let totalBytes = 0
    let bytes: Buffer = Buffer.alloc(0)
    try {
      const fh = await fs.open(job.logPath, 'r')
      try {
        totalBytes = (await fh.stat()).size
        if (safeCursor < totalBytes) {
          const toRead = Math.min(safeLimit, totalBytes - safeCursor)
          const buf = Buffer.alloc(toRead)
          const { bytesRead } = await fh.read(buf, 0, toRead, safeCursor)
          bytes = buf.subarray(0, bytesRead)
        }
      } finally {
        await fh.close()
      }
    } catch {
      // Orphaned legacy records may have no log file; never leak host paths on read failure.
      totalBytes = 0
      bytes = Buffer.alloc(0)
    }

    const outputCapped = job.outputCapped === true || this.active.get(jobId)?.outputCapped === true
    if (outputCapped) job.outputCapped = true
    const mayAppend = job.status === 'running' && !(outputCapped && totalBytes >= LOG_LIMIT_BYTES)
    const consumed = safeCursor + bytes.length < totalBytes || mayAppend ? completeUtf8PrefixLength(bytes) : bytes.length
    const nextCursor = safeCursor + consumed
    return {
      job,
      output: bytes.subarray(0, consumed).toString('utf8'),
      cursor: safeCursor,
      nextCursor,
      totalBytes,
      truncated: nextCursor < totalBytes,
      outputCapped,
    }
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true
    // Signal all already-started children immediately; pending launches can only
    // unwind from here and must release their workspace and network handles.
    const activeJobs = [...this.active.entries()]
    for (const [, active] of activeJobs) {
      clearTimeout(active.timer)
      this.terminateProcess(active.proc, active.containerName)
    }
    const completed = await Promise.allSettled([
      ...this.pendingLaunches,
      ...activeJobs.map(async ([id, active]) => {
        const final = await waitForJob(active.finished, 5000)
        if (!final) {
          const job = await this.store.getJob(id)
          if (job && job.status === 'running') {
            job.status = 'interrupted'
            job.endedAt = Date.now()
            await this.store.saveJob(job)
          }
          throw new Error('Could not confirm that a running job stopped.')
        }
      }),
    ])
    if (completed.some(entry => entry.status === 'rejected')) throw new Error('Job shutdown could not be fully confirmed.')
  }
}
