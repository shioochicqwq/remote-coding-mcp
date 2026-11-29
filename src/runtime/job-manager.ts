import { type ChildProcess, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import { createWriteStream, type WriteStream } from 'node:fs'
import path from 'node:path'
import type { ServerConfig } from '../config.js'
import { type JobRecord, StateStore } from '../workspace/store.js'
import { WorkspaceManager } from '../workspace/manager.js'

const SENSITIVE_ENV_RE =
  /TOKEN|SECRET|PASSWORD|PASSWD|KEY|AUTH|COOKIE|CREDENTIAL|PRIVATE|SSH_|GITHUB_|OAUTH_/i

interface ActiveProcess {
  proc: ChildProcess
  timer: NodeJS.Timeout
  logStream: WriteStream
  containerName: string | null
  finished: Promise<JobRecord>
}

export interface ExecResult {
  job: JobRecord
  output: string
  cursor: number
  nextCursor: number
  totalBytes: number
  truncated: boolean
}

export class JobManager {
  private readonly logsDir: string
  private readonly active = new Map<string, ActiveProcess>()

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
  }): Promise<ExecResult> {
    const ws = await this.workspaces.requireWorkspace(input.workspaceId)
    if (this.active.size >= this.config.maxConcurrentJobs) {
      throw new Error(
        `Concurrent job limit reached (${this.config.maxConcurrentJobs} running). Check job_status or cancel a running job first.`,
      )
    }

    const jobId = `job_${crypto.randomBytes(5).toString('hex')}`
    const logPath = path.join(this.logsDir, `${jobId}.log`)
    await fs.writeFile(logPath, '', 'utf8')

    const timeoutMs = Math.min(
      this.config.maxJobTimeoutMs,
      Math.max(1000, input.timeoutMs ?? this.config.maxJobTimeoutMs),
    )
    const syncWaitMs = Math.min(30_000, Math.max(50, input.syncWaitMs ?? this.config.syncWaitMs))

    const containerName = this.config.execBackend === 'podman' ? `rcm-${jobId}` : null
    let proc: ChildProcess

    if (this.config.execBackend === 'podman' && containerName) {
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
        `${ws.checkoutDir}:/workspace:rw`,
        '-w',
        '/workspace',
        '-e',
        'CI=true',
        '-e',
        'TERM=dumb',
        this.config.podmanImage,
        'sh',
        '-lc',
        input.command,
      ]
      proc = spawn('podman', podmanArgs, {
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } else {
      proc = spawn('bash', ['-lc', input.command], {
        cwd: ws.checkoutDir,
        env: this.buildScrubbedEnv(ws.checkoutDir),
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    }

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
    await this.store.saveJob(record)

    const logStream = createWriteStream(logPath, { flags: 'a' })
    proc.stdout?.pipe(logStream, { end: false })
    proc.stderr?.pipe(logStream, { end: false })

    let timedOut = false
    let cancelled = false

    const finishPromise = new Promise<JobRecord>((resolve) => {
      const finalize = async (code: number | null, sig: NodeJS.Signals | null, errMsg?: string) => {
        clearTimeout(timer)
        if (errMsg) {
          logStream.write(`\n[exec error] ${errMsg}\n`)
        }
        await new Promise<void>((r) => logStream.end(() => r()))

        const current = (await this.store.getJob(jobId)) ?? record
        if (current.status === 'running') {
          if (cancelled) current.status = 'cancelled'
          else if (timedOut) current.status = 'timed_out'
          else if (code === 0) current.status = 'succeeded'
          else current.status = 'failed'
        }
        current.exitCode = code
        current.signal = sig
        current.endedAt = Date.now()
        await this.store.saveJob(current)
        this.active.delete(jobId)
        ws.updatedAt = Date.now()
        await this.store.saveWorkspace(ws)
        resolve(current)
      }

      const timer = setTimeout(() => {
        timedOut = true
        this.terminateProcess(proc, containerName)
      }, timeoutMs)

      this.active.set(jobId, {
        proc,
        timer,
        logStream,
        containerName,
        finished: Promise.resolve(record),
      })

      proc.on('error', (err) => {
        void finalize(1, null, err.message)
      })
      proc.on('close', (code, sig) => {
        void finalize(code, sig)
      })
    })

    const activeEntry = this.active.get(jobId)
    if (activeEntry) {
      activeEntry.finished = finishPromise
    }

    // Mark cancelled flag helper via closure attachment
    ;(proc as unknown as { __markCancelled?: () => void }).__markCancelled = () => {
      cancelled = true
    }

    // Wait up to syncWaitMs for short commands to finish synchronously
    await Promise.race([
      finishPromise,
      new Promise<void>((r) => setTimeout(r, syncWaitMs)),
    ])

    return this.readJobWindow(jobId, 0, this.config.maxOutputBytes)
  }

  private terminateProcess(proc: ChildProcess, containerName: string | null): void {
    if (containerName) {
      spawn('podman', ['rm', '-f', containerName], { stdio: 'ignore' }).unref()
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

  async cancelJob(jobId: string): Promise<ExecResult> {
    const job = await this.store.getJob(jobId)
    if (!job) {
      throw new Error(`Job "${jobId}" not found.`)
    }
    const active = this.active.get(jobId)
    if (active && job.status === 'running') {
      const mark = (active.proc as unknown as { __markCancelled?: () => void }).__markCancelled
      mark?.()
      this.terminateProcess(active.proc, active.containerName)
      await Promise.race([
        active.finished,
        new Promise<void>((r) => setTimeout(r, 3000)),
      ])
    } else if (job.status === 'running') {
      job.status = 'cancelled'
      job.endedAt = Date.now()
      await this.store.saveJob(job)
    }
    return this.readJobWindow(jobId, 0, this.config.maxOutputBytes)
  }

  async readJobWindow(
    jobId: string,
    cursor = 0,
    maxBytes = this.config.maxOutputBytes,
  ): Promise<ExecResult> {
    const job = await this.store.getJob(jobId)
    if (!job) {
      throw new Error(`Job "${jobId}" not found.`)
    }
    const safeCursor = Math.max(0, cursor)
    const safeLimit = Math.max(512, Math.min(256 * 1024, maxBytes))

    let totalBytes = 0
    let output = ''
    let nextCursor = safeCursor

    try {
      const st = await fs.stat(job.logPath)
      totalBytes = st.size
      if (safeCursor < totalBytes) {
        const toRead = Math.min(safeLimit, totalBytes - safeCursor)
        const fh = await fs.open(job.logPath, 'r')
        try {
          const buf = Buffer.alloc(toRead)
          const { bytesRead } = await fh.read(buf, 0, toRead, safeCursor)
          output = buf.subarray(0, bytesRead).toString('utf8')
          nextCursor = safeCursor + bytesRead
        } finally {
          await fh.close()
        }
      }
    } catch {
      totalBytes = 0
    }

    return {
      job,
      output,
      cursor: safeCursor,
      nextCursor,
      totalBytes,
      truncated: nextCursor < totalBytes,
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
