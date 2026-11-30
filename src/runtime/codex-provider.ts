/**
 * Codex App Server RuntimeProvider (`codex app-server` over JSON-RPC stdio).
 * Uses the real model-free `command/exec`, `command/exec/write`, and `command/exec/terminate`
 * protocol verified on codex-cli 0.172.0. Never invokes `codex exec` or model threads/turns.
 */
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsPromises from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { ServerConfig } from '../config.js'
import { resolveJailedPath } from './pareto-edit.js'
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

const LOG_CAP_BYTES = 2 * 1024 * 1024
const MAX_STDIN_BYTES = 64 * 1024

interface CodexJobState {
  id: string
  processId: string
  workspaceId: string
  principal?: string
  status: 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted'
  exitCode: number | null
  outputChunks: Buffer[]
  totalBytes: number
  outputCapped: boolean
  stdinOpen: boolean
  finished: Promise<void>
  resolveFinished: () => void
}

interface PendingRpc {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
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

function waitMs(promise: Promise<void>, ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  let timer: NodeJS.Timeout | undefined
  return Promise.race([
    promise,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms)
    }),
  ]).finally(() => clearTimeout(timer))
}

export class CodexAppServerProvider implements RuntimeProvider {
  readonly id = 'codex' as const
  private child: ChildProcess | null = null
  private codexHome: string | null = null
  private nextId = 1
  private lineBuffer = ''
  private readonly pending = new Map<number, PendingRpc>()
  private readonly jobs = new Map<string, CodexJobState>()
  private readonly byProcessId = new Map<string, CodexJobState>()
  private readyPromise: Promise<void> | null = null
  private serverVersion: string = 'unknown'

  constructor(
    private readonly config: Pick<
      ServerConfig,
      'runtimeInstallPath' | 'execBackend' | 'deploymentProfile' | 'maxJobTimeoutMs' | 'syncWaitMs' | 'maxOutputBytes'
    >,
  ) {}

  async probe(): Promise<RuntimeProbe> {
    const launch = resolveCodexLaunch(this.config.runtimeInstallPath)
    if (!launch) {
      return {
        id: 'codex',
        available: false,
        status: 'unavailable',
        version: null,
        installPath: this.config.runtimeInstallPath || null,
        supportedModes: ['native'],
        isolationModes: ['development', 'full-access'],
        reason: this.config.runtimeInstallPath
          ? `Codex executable not found at "${this.config.runtimeInstallPath}".`
          : 'RUNTIME_INSTALL_PATH is not set for Codex.',
        warnings: [],
      }
    }
    const version = probeCodexBinaryVersion(this.config.runtimeInstallPath)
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
          'Codex app-server adapter exposes exec_command and write_stdin (projection of command/exec); file tools remain RCM native because codex-cli has no standalone model-free apply_patch.',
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
    const launch = resolveCodexLaunch(this.config.runtimeInstallPath)
    if (!launch) {
      throw new Error(`Codex executable not found at "${this.config.runtimeInstallPath}".`)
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
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rcm-codex-home-'))
    this.codexHome = home
    this.lineBuffer = ''
    const child = spawn(launch.command, [...launch.prefixArgs, 'app-server'], {
      cwd: home,
      env: {
        PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
        LANG: process.env.LANG ?? 'C.UTF-8',
        HOME: home,
        CODEX_HOME: home,
        TERM: 'dumb',
        NO_COLOR: '1',
      },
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

    child.once('close', () => {
      this.handleDisconnect()
    })
    child.once('error', () => {
      this.handleDisconnect()
    })

    const initResult = (await this.sendRequest('initialize', {
      clientInfo: { name: 'remote-coding-mcp', version: '0.3.0' },
      capabilities: {},
    })) as { userAgent?: string }
    if (typeof initResult?.userAgent === 'string') {
      this.serverVersion = initResult.userAgent
    }
    this.sendNotification('initialized', {})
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
          const decoded = Buffer.from(params.deltaBase64, 'base64')
          const remaining = LOG_CAP_BYTES - job.totalBytes
          if (decoded.length > remaining) {
            job.outputCapped = true
          }
          if (remaining > 0) {
            const slice = decoded.subarray(0, remaining)
            job.outputChunks.push(slice)
            job.totalBytes += slice.length
          }
          if (params.capReached) job.outputCapped = true
        }
      }
    }
  }

  private handleDisconnect(): void {
    this.child = null
    this.readyPromise = null
    for (const [, p] of this.pending) {
      p.reject(new Error('Codex app-server connection closed.'))
    }
    this.pending.clear()
    for (const job of this.jobs.values()) {
      if (job.status === 'running') {
        job.status = 'interrupted'
        job.resolveFinished()
      }
    }
    if (this.codexHome) {
      fs.rmSync(this.codexHome, { recursive: true, force: true })
      this.codexHome = null
    }
  }

  private sendRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (!this.child?.stdin || this.child.stdin.destroyed) {
      return Promise.reject(new Error('Codex app-server is not connected.'))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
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
          'Run a shell command via Codex app-server (command/exec projection). Returns job_id, status, exit_code and bounded output; poll or interact with write_stdin.',
        parameters: {
          type: 'object',
          properties: {
            command: { type: 'string', description: 'Shell command to execute inside the workspace.' },
            cwd: { type: 'string', description: 'Optional relative working directory inside the workspace.' },
            stdin_open: { type: 'boolean', description: 'Keep stdin stream open for subsequent write_stdin calls (default false).' },
            timeout_ms: { type: 'integer', description: 'Optional execution timeout in ms (1000-1800000).' },
            sync_wait_ms: { type: 'integer', description: 'Initial wait in ms before returning job_id (default 3000, max 30000).' },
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
          'Read incremental output from a Codex app-server job, optionally write piped stdin or close EOF (command/exec/write), or terminate it (command/exec/terminate).',
        parameters: {
          type: 'object',
          properties: {
            job_id: { type: 'string', description: 'Job ID returned by exec_command.' },
            cursor: { type: 'integer', description: 'Byte offset cursor (default 0).' },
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

  async openWorkspace(ctx: AuthorizedWorkspaceContext): Promise<RuntimeHandle> {
    return {
      providerId: 'codex',
      workspaceId: ctx.workspaceId,
      checkoutDir: ctx.checkoutDir,
      readOnly: ctx.readOnly,
    }
  }

  private formatJobWindow(job: CodexJobState, cursor = 0): string {
    const full = Buffer.concat(job.outputChunks, job.totalBytes)
    const safeCursor = Math.max(0, Math.min(full.length, Math.trunc(cursor)))
    const limit = Math.max(512, Math.min(256 * 1024, this.config.maxOutputBytes))
    const slice = full.subarray(safeCursor, safeCursor + limit)
    const nextCursor = safeCursor + slice.length
    const lines = [
      `job_id: ${job.id}`,
      `workspace_id: ${job.workspaceId}`,
      `status: ${job.status}`,
      `exit_code: ${job.exitCode === null ? 'null' : job.exitCode}`,
      `next_cursor: ${nextCursor}`,
      `has_more: ${nextCursor < full.length}`,
      `output_capped: ${job.outputCapped}`,
      `bytes: ${safeCursor}-${nextCursor} of ${full.length}`,
      '--- output ---',
      slice.toString('utf8') || '(no output in this window)',
    ]
    return lines.join('\n')
  }

  async call(handle: RuntimeHandle, call: RuntimeToolCall): Promise<RuntimeResult> {
    if (handle.readOnly) {
      return { isError: true, content: [{ type: 'text', text: 'Error: Codex command tools require write scope.' }] }
    }
    try {
      await this.ensureConnected()
      if (call.name === 'exec_command') {
        const command = String(call.arguments.command ?? '')
        if (!command) throw new Error('command is required.')
        const cwdArg = typeof call.arguments.cwd === 'string' && call.arguments.cwd ? call.arguments.cwd : undefined
        const resolvedCwd = cwdArg
          ? (await resolveJailedPath(handle.checkoutDir, cwdArg)).absPath
          : await fsPromises.realpath(handle.checkoutDir)
        const stdinOpen = call.arguments.stdin_open === true
        const timeoutMs = Math.min(
          this.config.maxJobTimeoutMs,
          Math.max(1000, typeof call.arguments.timeout_ms === 'number' ? Math.trunc(call.arguments.timeout_ms) : this.config.maxJobTimeoutMs),
        )
        const syncWaitMs = Math.min(
          30_000,
          Math.max(50, typeof call.arguments.sync_wait_ms === 'number' ? Math.trunc(call.arguments.sync_wait_ms) : this.config.syncWaitMs),
        )

        const id = `cjob_${crypto.randomBytes(10).toString('hex')}`
        const processId = `proc_${crypto.randomBytes(10).toString('hex')}`
        let resolveFinished!: () => void
        const finished = new Promise<void>((r) => { resolveFinished = r })
        const job: CodexJobState = {
          id,
          processId,
          workspaceId: handle.workspaceId,
          status: 'running',
          exitCode: null,
          outputChunks: [],
          totalBytes: 0,
          outputCapped: false,
          stdinOpen,
          finished,
          resolveFinished,
        }
        this.jobs.set(id, job)
        this.byProcessId.set(processId, job)

        void this.sendRequest('command/exec', {
          command: ['/bin/bash', '--noprofile', '--norc', '-c', command],
          cwd: resolvedCwd,
          processId,
          streamStdoutStderr: true,
          streamStdin: stdinOpen,
          timeoutMs,
          outputBytesCap: LOG_CAP_BYTES,
          sandboxPolicy: { type: 'dangerFullAccess' },
        }).then(
          (res) => {
            const out = res as { exitCode?: number; stdout?: string; stderr?: string }
            if (job.totalBytes === 0 && (out.stdout || out.stderr)) {
              const combined = Buffer.from(`${out.stdout ?? ''}${out.stderr ?? ''}`, 'utf8')
              job.outputChunks.push(combined)
              job.totalBytes = combined.length
            }
            job.exitCode = typeof out.exitCode === 'number' ? out.exitCode : 0
            if (job.status === 'running') {
              job.status = job.exitCode === 0 ? 'succeeded' : 'failed'
            }
            job.resolveFinished()
          },
          () => {
            if (job.status === 'running') job.status = 'interrupted'
            job.resolveFinished()
          },
        )

        await waitMs(job.finished, syncWaitMs)
        return { content: [{ type: 'text', text: this.formatJobWindow(job, 0) }] }
      }

      if (call.name === 'write_stdin') {
        const jobId = String(call.arguments.job_id ?? '')
        const job = this.jobs.get(jobId)
        if (!job || job.workspaceId !== handle.workspaceId) {
          throw new Error(`Job "${jobId}" not found.`)
        }
        const cursor = typeof call.arguments.cursor === 'number' ? call.arguments.cursor : 0
        if (call.arguments.terminate === true) {
          if (job.status === 'running') {
            job.status = 'cancelled'
            await this.sendRequest('command/exec/terminate', { processId: job.processId }).catch(() => {})
            await waitMs(job.finished, 2000)
          }
          return { content: [{ type: 'text', text: this.formatJobWindow(job, cursor) }] }
        }
        if (call.arguments.stdin !== undefined || call.arguments.close_stdin === true) {
          if (job.status !== 'running') {
            throw new Error(`Job "${jobId}" is not running (status: ${job.status}).`)
          }
          if (!job.stdinOpen) {
            throw new Error(`Job "${jobId}" was not started with stdin_open=true.`)
          }
          let deltaBase64: string | undefined
          if (typeof call.arguments.stdin === 'string') {
            const buf = Buffer.from(call.arguments.stdin, 'utf8')
            if (buf.length > MAX_STDIN_BYTES) throw new Error(`stdin exceeds ${MAX_STDIN_BYTES} bytes.`)
            deltaBase64 = buf.toString('base64')
          }
          await this.sendRequest('command/exec/write', {
            processId: job.processId,
            ...(deltaBase64 !== undefined ? { deltaBase64 } : {}),
            ...(call.arguments.close_stdin === true ? { closeStdin: true } : {}),
          })
          const w = Math.min(5000, Math.max(0, typeof call.arguments.wait_ms === 'number' ? Math.trunc(call.arguments.wait_ms) : 200))
          await waitMs(job.finished, w)
        }
        return { content: [{ type: 'text', text: this.formatJobWindow(job, cursor) }] }
      }

      throw new Error(`Unknown Codex tool "${call.name}".`)
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: `Error: ${err instanceof Error ? err.message : String(err)}` }] }
    }
  }

  async close(_handle: RuntimeHandle): Promise<void> {}

  async shutdown(): Promise<void> {
    if (this.child && this.child.exitCode === null) {
      this.child.kill('SIGTERM')
    }
    this.handleDisconnect()
  }
}
