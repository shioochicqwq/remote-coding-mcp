import { type ChildProcess, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import { createWriteStream } from 'node:fs'
import path from 'node:path'
import type { ServerConfig } from '../config.js'
import { type JobRecord, StateStore } from '../workspace/store.js'
import type { WorkspaceManager } from '../workspace/manager.js'
import { buildSandboxLaunch } from './sandbox.js'
import { sandboxRuntime } from './sandbox-runner.js'

const SENSITIVE_ENV_RE =
  /TOKEN|SECRET|PASSWORD|PASSWD|KEY|AUTH|COOKIE|CREDENTIAL|PRIVATE|SSH_|GITHUB_|OAUTH_/i
const LOG_LIMIT_BYTES = 2 * 1024 * 1024
const MIN_PAGE_BYTES = 512
const MAX_PAGE_BYTES = 256 * 1024

interface ActiveProcess {
  proc: ChildProcess
  timer: NodeJS.Timeout
  containerName: string | null
  outputCapped: boolean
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

export class JobManager {
  private readonly logsDir: string
  private readonly active = new Map<string, ActiveProcess>()
  private pendingJobs = 0

  constructor(
    private readonly config: ServerConfig,
    private readonly store: StateStore,
    private readonly workspaces: WorkspaceManager,
  ) {
    this.logsDir = path.join(config.dataDir, 'logs', 'jobs')
  }

  async init(): Promise<number> {
    await fs.mkdir(this.logsDir, { recursive: true })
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
  }): Promise<ExecResult> {
    const ws = await this.workspaces.requireWorkspace(input.workspaceId, input.principal)
    if (this.active.size + this.pendingJobs >= this.config.maxConcurrentJobs) {
      throw new Error(
        `Concurrent job limit reached (${this.config.maxConcurrentJobs} running). Check job_status or cancel a running job first.`,
      )
    }

    const jobId = `job_${crypto.randomBytes(12).toString('hex')}`
    const logPath = path.join(this.logsDir, `${jobId}.log`)
    const releaseWorkspace = this.workspaces.reserveWorkspace(ws.id)
    this.pendingJobs++
    let pending = true
    try {
      await fs.writeFile(logPath, '', { mode: 0o600, flag: 'wx' })

      const timeoutMs = Math.min(
        this.config.maxJobTimeoutMs,
        Math.max(1000, input.timeoutMs ?? this.config.maxJobTimeoutMs),
      )
      const syncWaitMs = Math.min(30_000, Math.max(50, input.syncWaitMs ?? this.config.syncWaitMs))
      const containerName = this.config.execBackend === 'podman' ? `rcm-${jobId}` : null
      const proc = this.spawnCommand(ws.checkoutDir, input.command, containerName)

      const record: JobRecord = {
        id: jobId,
        workspaceId: ws.id,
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
            this.active.delete(jobId)
            releaseWorkspace()
          }).then(resolve, reject)
        })
      })
      void finished.catch(() => {})
      const active: ActiveProcess = {
        proc, timer, containerName, outputCapped: false, finished,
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
      await saved
      await waitForJob(finished, syncWaitMs)
      return await this.readJobWindow(jobId, 0, input.maxBytes, input.principal)
    } finally {
      if (pending) {
        this.pendingJobs--
        releaseWorkspace()
      }
    }
  }

  private spawnCommand(checkoutDir: string, command: string, containerName: string | null): ChildProcess {
    if (this.config.execBackend === 'sandbox') {
      const launch = buildSandboxLaunch({ workspaceDir: checkoutDir, command: '/bin/bash',
        args: ['--noprofile', '--norc', '-c', command], ...sandboxRuntime() })
      return spawn(launch.file, launch.args, { env: launch.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    }
    if (containerName) {
      const podmanArgs = [
        'run',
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
        `${checkoutDir}:/workspace:rw`,
        '-w',
        '/workspace',
        '-e',
        'CI=true',
        '-e',
        'TERM=dumb',
        this.config.podmanImage,
        'sh',
        '-lc',
        command,
      ]
      return spawn('podman', podmanArgs, { detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    }
    return spawn('bash', ['--noprofile', '--norc', '-c', command], {
      cwd: checkoutDir,
      env: this.buildScrubbedEnv(checkoutDir),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  }

  private terminateProcess(proc: ChildProcess, containerName: string | null): void {
    if (containerName) {
      const cleanup = spawn('podman', ['rm', '-f', containerName], { stdio: 'ignore' })
      cleanup.once('error', () => { /* the runtime may be unavailable */ })
      cleanup.unref()
    }
    if (proc.pid) {
      try {
        process.kill(-proc.pid, 'SIGTERM')
      } catch {
        try {
          proc.kill('SIGTERM')
        } catch {
          // already exited
        }
      }
      setTimeout(() => {
        if (proc.exitCode === null && proc.pid) {
          try {
            process.kill(-proc.pid, 'SIGKILL')
          } catch {
            // ignore
          }
        }
      }, 2000).unref()
    }
  }

  private async requireJob(jobId: string, principal?: string): Promise<JobRecord> {
    const notFound = () => new Error(`Job "${jobId}" not found.`)
    const job = await this.store.getJob(jobId)
    if (!job) throw notFound()
    if (this.config.deploymentProfile === 'isolated') {
      // Do not disclose a foreign workspace ID or distinguish its jobs from missing jobs.
      await this.workspaces.requireWorkspace(job.workspaceId, principal).catch(() => { throw notFound() })
    }
    return job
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
    for (const [id, active] of this.active.entries()) {
      clearTimeout(active.timer)
      this.terminateProcess(active.proc, active.containerName)
      const job = await this.store.getJob(id)
      if (job && job.status === 'running') {
        job.status = 'interrupted'
        job.endedAt = Date.now()
        await this.store.saveJob(job)
      }
    }
    this.active.clear()
  }
}
