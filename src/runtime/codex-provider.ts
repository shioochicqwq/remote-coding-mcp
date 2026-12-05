/**
 * Codex App Server RuntimeProvider (`codex app-server` over JSON-RPC stdio).
 * Integrates async jobs with RCM's principal ownership, concurrency cap,
 * persistent StateStore + bounded 2 MiB disk logs, and workspace write leases.
 */
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsPromises from 'node:fs/promises'
import { createWriteStream, type WriteStream } from 'node:fs'
import path from 'node:path'
import type { ServerConfig } from '../config.js'
import { launchIdentity, workerTempDir } from './worker-launch.js'
import type { WorkspaceManager } from '../workspace/manager.js'
import type { JobRecord, StateStore } from '../workspace/store.js'
import type { ExecResult } from './job-manager.js'
import { resolveJailedPath } from './pareto-edit.js'
import { resolveShell } from './shell.js'
import type {
  AuthorizedWorkspaceContext,
  RuntimeHandle,
  RuntimeProbe,
  RuntimeProvider,
  RuntimeResult,
  RuntimeToolCall,
  RuntimeToolDefinition,
  RuntimeToolMode,
} from './provider.js'

const LOG_LIMIT_BYTES = 2 * 1024 * 1024
const MIN_PAGE_BYTES = 512
const MAX_PAGE_BYTES = 256 * 1024
const MAX_STDIN_BYTES = 64 * 1024
const CONTROL_RPC_TIMEOUT_MS = 15_000

interface ActiveCodexJob {
  id: string
  processId: string
  workspaceId: string
  stdinOpen: boolean
  logStream: WriteStream
  logBytes: number
  outputCapped: boolean
  cancelRequested: boolean
  releaseWorkspace: () => void
  finished: Promise<JobRecord>
}

interface PendingRpc {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer?: NodeJS.Timeout
}

function resolveCodexLaunch(installPath: string): { command: string; prefixArgs: string[]; resolvedPath: string } | null {
  if (!installPath || !path.isAbsolute(installPath) || !fs.existsSync(installPath)) return null
  const stat = fs.statSync(installPath)
  if (!stat.isFile()) return null
  if (installPath.endsWith('.js') || installPath.endsWith('.mjs') || installPath.endsWith('.cjs')) {
    return { command: process.execPath, prefixArgs: [installPath], resolvedPath: installPath }
  }
  return { command: installPath, prefixArgs: [], resolvedPath: installPath }
}

function probeCodexBinaryVersion(installPath: string): string | null {
  const launch = resolveCodexLaunch(installPath)
  if (!launch) return null
  try {
    const res = spawnSync(launch.command, [...launch.prefixArgs, '--version'], {
      encoding: 'utf8',
      timeout: 5000,
      env: { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8' },
    })
    if (res.status !== 0) return null
    const line = (res.stdout || res.stderr || '').split('\n').map((l) => l.trim()).find(Boolean)
    return line ?? null
  } catch {
    return null
  }
}

function waitMs<T>(promise: Promise<T>, ms: number): Promise<T | void> {
  if (ms <= 0) return Promise.resolve()
  let timer: NodeJS.Timeout | undefined
  return Promise.race([
    promise,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms)
    }),
  ]).finally(() => clearTimeout(timer))
}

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

export class CodexAppServerProvider implements RuntimeProvider {
  readonly id = 'codex' as const
  private child: ChildProcess | null = null
  private codexHome: string | null = null
  private nextId = 1
  private lineBuffer = ''
  private readonly pending = new Map<number, PendingRpc>()
  private readonly active = new Map<string, ActiveCodexJob>()
  private readonly byProcessId = new Map<string, ActiveCodexJob>()
  private pendingJobs = 0
  private readyPromise: Promise<void> | null = null
  private serverVersion = 'unknown'
  private readonly logsDir: string

  constructor(
    private readonly config: Pick<
      ServerConfig,
      'dataDir' | 'runtimeInstallPath' | 'runtimeInstallPaths' | 'execBackend' | 'deploymentProfile' | 'maxJobTimeoutMs' | 'syncWaitMs' | 'maxOutputBytes' | 'maxConcurrentJobs' | 'workerIdentity'
    >,
    private readonly store?: StateStore,
    private readonly workspaces?: WorkspaceManager,
  ) {
    this.logsDir = path.join(config.dataDir, 'logs', 'jobs')
  }

  private get installPath(): string {
    return this.config.runtimeInstallPaths?.codex ?? this.config.runtimeInstallPath
  }

  async probe(): Promise<RuntimeProbe> {
    const launch = resolveCodexLaunch(this.installPath)
    if (!launch) {
      return {
        id: 'codex',
        available: false,
        status: 'unavailable',
        version: null,
        installPath: this.installPath || null,
        supportedModes: ['native'],
        isolationModes: ['development', 'full-access'],
        reason: this.installPath
          ? `Codex executable not found at "${this.installPath}".`
          : 'CODEX_INSTALL_PATH / RUNTIME_INSTALL_PATH is not set for Codex.',
        warnings: [],
      }
    }
    const version = probeCodexBinaryVersion(this.installPath)
    if (!version) {
      return {
        id: 'codex',
        available: false,
        status: 'unavailable',
        version: null,
        installPath: launch.resolvedPath,
        supportedModes: ['native'],
        isolationModes: ['development', 'full-access'],
        reason: `Failed to execute "${launch.resolvedPath} --version".`,
        warnings: [],
      }
    }
    try {
      await this.ensureConnected()
      return {
        id: 'codex',
        available: true,
        status: 'ready',
        version,
        installPath: launch.resolvedPath,
        supportedModes: ['native'],
        isolationModes: ['development', 'full-access'],
        warnings: [
          'Codex app-server adapter exposes command execution (codex_exec_command / codex_write_stdin and exec/job_status routing); file tools remain RCM native because codex-cli has no standalone model-free apply_patch.',
        ],
      }
    } catch (err) {
      return {
        id: 'codex',
        available: false,
        status: 'unavailable',
        version,
        installPath: launch.resolvedPath,
        supportedModes: ['native'],
        isolationModes: ['development', 'full-access'],
        reason: err instanceof Error ? err.message : String(err),
        warnings: [],
      }
    }
  }

  private async ensureConnected(): Promise<void> {
    if (this.child && this.child.exitCode === null && this.readyPromise) {
      return this.readyPromise
    }
    const launch = resolveCodexLaunch(this.installPath)
    if (!launch) {
      throw new Error(`Codex executable not found at "${this.installPath}".`)
    }
    this.readyPromise = this.startServer(launch)
    try {
      await this.readyPromise
    } catch (err) {
      this.readyPromise = null
      throw err
    }
  }

  private async startServer(launch: { command: string; prefixArgs: string[] }): Promise<void> {
    const home = fs.mkdtempSync(path.join(workerTempDir(this.config.workerIdentity), 'rcm-codex-home-'))
    this.codexHome = home
    this.lineBuffer = ''
    const invocation = launchIdentity(this.config.workerIdentity, launch.command, [...launch.prefixArgs, 'app-server'], {
      cwd: home,
      env: {
        PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
        LANG: process.env.LANG ?? 'C.UTF-8',
        HOME: home,
        CODEX_HOME: home,
        TERM: 'dumb',
        NO_COLOR: '1',
      },
    })
    const child = spawn(invocation.file, invocation.args, {
      cwd: invocation.cwd, env: invocation.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child = child

    child.stdout?.on('data', (chunk: Buffer) => {
      this.lineBuffer += chunk.toString('utf8')
      let idx: number
      while ((idx = this.lineBuffer.indexOf('\n')) >= 0) {
        const line = this.lineBuffer.slice(0, idx).trim()
        this.lineBuffer = this.lineBuffer.slice(idx + 1)
        if (!line) continue
        this.handleLine(line)
      }
    })
    child.stdin?.on('error', () => { /* handled via close */ })
    child.once('close', () => this.handleDisconnect())
    child.once('error', () => this.handleDisconnect())

    const initResult = (await this.sendRequest(
      'initialize',
      { clientInfo: { name: 'remote-coding-mcp', version: '0.5.1' }, capabilities: {} },
      CONTROL_RPC_TIMEOUT_MS,
    )) as { userAgent?: string }
    if (typeof initResult?.userAgent === 'string') {
      this.serverVersion = initResult.userAgent
    }
    this.sendNotification('initialized', {})
  }

  private appendJobBytes(job: ActiveCodexJob, bytes: Buffer): void {
    const remaining = LOG_LIMIT_BYTES - job.logBytes
    if (bytes.length > remaining && !job.outputCapped) {
      job.outputCapped = true
      void this.store?.markJobOutputCapped(job.id).catch(() => {})
    }
    if (remaining <= 0) return
    const bounded = bytes.subarray(0, remaining)
    job.logBytes += bounded.length
    if (!job.logStream.closed && !job.logStream.destroyed) {
      job.logStream.write(bounded)
    }
  }

  private handleLine(line: string): void {
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(line) as Record<string, unknown>
    } catch {
      return
    }
    if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id)!
      this.pending.delete(msg.id)
      if (entry.timer) clearTimeout(entry.timer)
      if (msg.error) {
        const errObj = msg.error as { message?: string }
        entry.reject(new Error(errObj.message ?? JSON.stringify(msg.error)))
      } else {
        entry.resolve(msg.result)
      }
      return
    }
    if (msg.method === 'command/exec/outputDelta' && msg.params && typeof msg.params === 'object') {
      const params = msg.params as { processId?: string; deltaBase64?: string; capReached?: boolean }
      if (typeof params.processId === 'string') {
        const job = this.byProcessId.get(params.processId)
        if (job && typeof params.deltaBase64 === 'string') {
          this.appendJobBytes(job, Buffer.from(params.deltaBase64, 'base64'))
          if (params.capReached && !job.outputCapped) {
            job.outputCapped = true
            void this.store?.markJobOutputCapped(job.id).catch(() => {})
          }
        }
      }
    }
  }

  private handleDisconnect(): void {
    this.child = null
    this.readyPromise = null
    for (const [, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer)
      p.reject(new Error('Codex app-server connection closed.'))
    }
    this.pending.clear()
    if (this.codexHome) {
      fs.rmSync(this.codexHome, { recursive: true, force: true })
      this.codexHome = null
    }
  }

  private sendRequest(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<unknown> {
    if (!this.child?.stdin || this.child.stdin.destroyed) {
      return Promise.reject(new Error('Codex app-server is not connected.'))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const entry: PendingRpc = { resolve, reject }
      if (timeoutMs && timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (this.pending.delete(id)) {
            reject(new Error(`Codex RPC "${method}" timed out after ${timeoutMs} ms.`))
          }
        }, timeoutMs)
      }
      this.pending.set(id, entry)
      this.child!.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    if (!this.child?.stdin || this.child.stdin.destroyed) return
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }

  async describeTools(mode: RuntimeToolMode): Promise<RuntimeToolDefinition[]> {
    if (mode !== 'native') {
      throw new Error('CodexAppServerProvider supports mode="native" only.')
    }
    await this.ensureConnected()
    return [
      {
        name: 'exec_command',
        title: 'Codex Exec Command',
        description:
          'Run a shell command on a codex-bound workspace via Codex app-server (command/exec). Holds the workspace write lease while running; poll or interact via codex_write_stdin or job_status.',
        parameters: {
          type: 'object',
          properties: {
            command: { type: 'string', description: 'Shell command to execute inside the workspace.' },
            cwd: { type: 'string', description: 'Optional relative working directory inside the workspace.' },
            stdin_open: { type: 'boolean', description: 'Keep stdin stream open for subsequent writes (default false).' },
            timeout_ms: { type: 'integer', description: 'Optional execution timeout in ms (1000-1800000).' },
            sync_wait_ms: { type: 'integer', description: 'Initial wait in ms before returning job_id (default 3000, max 30000).' },
            max_output_bytes: { type: 'integer', description: 'Optional output page cap in bytes.' },
          },
          required: ['command'],
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: false,
        },
        sourceProvider: 'codex',
        sourceVersion: this.serverVersion,
      },
      {
        name: 'write_stdin',
        title: 'Codex Write Stdin / Poll Job',
        description:
          'Poll incremental output, write piped stdin or close EOF (command/exec/write), or terminate a running Codex job (command/exec/terminate) by job_id.',
        parameters: {
          type: 'object',
          properties: {
            job_id: { type: 'string', description: 'Job ID returned by codex_exec_command or exec.' },
            cursor: { type: 'integer', description: 'Byte offset cursor (default 0).' },
            max_output_bytes: { type: 'integer', description: 'Optional output page cap in bytes.' },
            stdin: { type: 'string', description: 'Optional UTF-8 text to write to stdin (max 64 KiB).' },
            close_stdin: { type: 'boolean', description: 'Close stdin (EOF) after writing.' },
            terminate: { type: 'boolean', description: 'Set true to terminate the running process.' },
            wait_ms: { type: 'integer', description: 'Optional ms to wait for new output (default 200, max 5000).' },
          },
          required: ['job_id'],
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
        sourceProvider: 'codex',
        sourceVersion: this.serverVersion,
      },
    ]
  }

  private async requireJob(jobId: string, principal?: string): Promise<JobRecord> {
    const notFound = () => new Error(`Job "${jobId}" not found.`)
    if (!this.store || !this.workspaces) throw new Error('Codex provider is not attached to RCM state store.')
    const job = await this.store.getJob(jobId)
    if (!job || job.runtimeProvider !== 'codex' || !await this.workspaces.canAccessJob(job, principal)) throw notFound()
    return job
  }

  async execCommand(input: {
    workspaceId: string
    command: string
    cwd?: string
    stdinOpen?: boolean
    timeoutMs?: number
    syncWaitMs?: number
    maxBytes?: number
    principal?: string
  }): Promise<ExecResult> {
    if (!this.store || !this.workspaces) throw new Error('Codex provider is not attached to RCM state store.')
    await this.workspaces.requireWorkspace(input.workspaceId, input.principal)
    if (this.active.size + this.pendingJobs >= this.config.maxConcurrentJobs) {
      throw new Error(
        `Concurrent job limit reached (${this.config.maxConcurrentJobs} running). Check job_status or cancel a running job first.`,
      )
    }

    await this.ensureConnected()
    await fsPromises.mkdir(this.logsDir, { recursive: true })
    const jobId = `job_${crypto.randomBytes(12).toString('hex')}`
    const processId = `proc_${crypto.randomBytes(10).toString('hex')}`
    const logPath = path.join(this.logsDir, `${jobId}.log`)
    const lease = await this.workspaces.acquireWorkspaceLease(input.workspaceId, 'write', { timeoutMs: 0 }).catch(() => {
      throw new Error('Workspace has an active operation; retry after it completes.')
    })
    const releaseWorkspace = () => lease.release()
    this.pendingJobs++
    let pending = true

    try {
      const ws = await this.workspaces.requireWorkspace(input.workspaceId, input.principal)
      const resolvedCwd = input.cwd
        ? (await resolveJailedPath(ws.checkoutDir, input.cwd)).absPath
        : await fsPromises.realpath(ws.checkoutDir)
      await fsPromises.writeFile(logPath, '', { mode: 0o600, flag: 'wx' })
      const timeoutMs = Math.min(
        this.config.maxJobTimeoutMs,
        Math.max(1000, input.timeoutMs ?? this.config.maxJobTimeoutMs),
      )
      const syncWaitMs = Math.min(30_000, Math.max(50, input.syncWaitMs ?? this.config.syncWaitMs))
      const stdinOpen = input.stdinOpen === true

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
        pid: null,
        containerName: null,
        runtimeProvider: 'codex',
      }
      await this.store.saveJob(record)

      const logStream = createWriteStream(logPath, { flags: 'a' })
      let resolveFinished!: (rec: JobRecord) => void
      let rejectFinished!: (err: unknown) => void
      const finished = new Promise<JobRecord>((resolve, reject) => { resolveFinished = resolve; rejectFinished = reject })
      void finished.catch(() => {})
      const activeJob: ActiveCodexJob = {
        id: jobId,
        processId,
        workspaceId: ws.id,
        stdinOpen,
        logStream,
        logBytes: 0,
        outputCapped: false,
        cancelRequested: false,
        releaseWorkspace,
        finished,
      }
      this.active.set(jobId, activeJob)
      this.byProcessId.set(processId, activeJob)

      const finalize = async (outcome: { exitCode: number | null; interrupted?: boolean; fallbackOut?: string }) => {
        if (outcome.fallbackOut && activeJob.logBytes === 0) {
          this.appendJobBytes(activeJob, Buffer.from(outcome.fallbackOut, 'utf8'))
        }
        if (!logStream.closed) {
          await new Promise<void>((closed) => {
            logStream.once('close', closed)
            logStream.end()
          })
        }
        const current = (await this.store!.getJob(jobId)) ?? record
        if (activeJob.outputCapped) current.outputCapped = true
        if (current.status === 'running') {
          if (activeJob.cancelRequested) current.status = 'cancelled'
          else if (outcome.interrupted) current.status = 'interrupted'
          else if (outcome.exitCode === 0) current.status = 'succeeded'
          else current.status = 'failed'
        }
        current.exitCode = outcome.exitCode
        current.endedAt = Date.now()
        await this.store!.saveJob(current)
        ws.updatedAt = Date.now()
        await this.store!.saveWorkspace(ws)
        return current
      }

      const shell = resolveShell()
      // Let the app-server enforce the execution deadline. An RPC-side timeout would
      // release the checkout while the process might still be writing to it.
      void this.sendRequest(
        'command/exec',
        {
          command: [shell.file, ...shell.argsFor(input.command)],
          cwd: resolvedCwd,
          processId,
          streamStdoutStderr: true,
          streamStdin: stdinOpen,
          timeoutMs,
          outputBytesCap: LOG_LIMIT_BYTES,
          sandboxPolicy: { type: 'dangerFullAccess' },
        },
      ).then(
        (res) => {
          const out = res as { exitCode?: number; stdout?: string; stderr?: string }
          const fallbackOut = `${out.stdout ?? ''}${out.stderr ?? ''}`
          return finalize({ exitCode: typeof out.exitCode === 'number' ? out.exitCode : 0, fallbackOut })
        },
        () => finalize({ exitCode: null, interrupted: true }),
      ).finally(() => {
        this.active.delete(jobId)
        this.byProcessId.delete(processId)
        releaseWorkspace()
      }).then(resolveFinished, rejectFinished)

      this.pendingJobs--
      pending = false
      await waitMs(finished, syncWaitMs)
      return await this.readJobWindow(jobId, 0, input.maxBytes, input.principal)
    } finally {
      if (pending) {
        this.pendingJobs--
        releaseWorkspace()
      }
    }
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
    if (!active.stdinOpen) {
      throw new Error(`Job "${input.jobId}" was not started with stdin_open=true.`)
    }
    let deltaBase64: string | undefined
    if (input.stdin !== undefined) {
      const buf = Buffer.from(input.stdin, 'utf8')
      if (buf.length > MAX_STDIN_BYTES) throw new Error(`stdin write exceeds the ${MAX_STDIN_BYTES} byte limit.`)
      deltaBase64 = buf.toString('base64')
    }
    await this.sendRequest(
      'command/exec/write',
      {
        processId: active.processId,
        ...(deltaBase64 !== undefined ? { deltaBase64 } : {}),
        ...(input.closeStdin === true ? { closeStdin: true } : {}),
      },
      CONTROL_RPC_TIMEOUT_MS,
    )
    const w = Math.min(5000, Math.max(0, Math.trunc(input.waitMs ?? 200)))
    if (w > 0) await waitMs(active.finished, w)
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
      active.cancelRequested = true
      await this.sendRequest('command/exec/terminate', { processId: active.processId }, CONTROL_RPC_TIMEOUT_MS).catch(() => {})
      await waitMs(active.finished, 5000)
    } else if (job.status === 'running') {
      job.status = 'cancelled'
      job.endedAt = Date.now()
      await this.store!.saveJob(job)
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
    const safeLimit = Math.max(
      MIN_PAGE_BYTES,
      Math.min(configuredLimit, Number.isFinite(maxBytes) ? Math.floor(maxBytes) : configuredLimit),
    )

    let totalBytes = 0
    let bytes: Buffer = Buffer.alloc(0)
    try {
      const fh = await fsPromises.open(job.logPath, 'r')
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

  async openWorkspace(ctx: AuthorizedWorkspaceContext): Promise<RuntimeHandle> {
    return {
      providerId: 'codex',
      workspaceId: ctx.workspaceId,
      checkoutDir: ctx.checkoutDir,
      readOnly: ctx.readOnly,
    }
  }

  async call(_handle: RuntimeHandle, _call: RuntimeToolCall): Promise<RuntimeResult> {
    return {
      isError: true,
      content: [{ type: 'text', text: 'Error: Codex commands must be invoked via execCommand / writeJobStdin / cancelJob.' }],
    }
  }

  async close(_handle: RuntimeHandle): Promise<void> {}

  async shutdown(): Promise<void> {
    for (const active of this.active.values()) {
      await this.sendRequest('command/exec/terminate', { processId: active.processId }, 2000).catch(() => {})
    }
    if (this.child && this.child.exitCode === null) {
      this.child.kill('SIGTERM')
    }
    this.handleDisconnect()
    for (const active of [...this.active.values()]) {
      await waitMs(active.finished, 2000)
    }
  }
}
