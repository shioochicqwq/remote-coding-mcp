import { createConnection, type Socket } from 'node:net'
import path from 'node:path'
import type { ServerConfig } from '../config.js'
import type { WorkspaceManager } from '../workspace/manager.js'
import type { WorkspaceRecord } from '../workspace/store.js'
import type { AgentAdapter, AgentRunResult, AgentEvent, AgentWorkspaceSnapshot } from './manager.js'

export interface AgentDevBridgeConfig {
  socketPath: string
  models: string[]
  defaultModel: string
}

const MAX_LINE = 1024 * 1024
const CANCELLED = 'The delegated turn was cancelled.'
/** Native DSH sessions use both bare UUIDs (legacy) and `session-<uuid>` identities. */
export const NATIVE_DSH_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/
const WORKSPACE_ID = /^ws_[a-f0-9]{24}$/

function redactSecrets(text: string): string {
  return text
    .replace(/\b(authorization)\s*[:=]\s*(?:Bearer\s+)?[^\s,;]+/gi, '$1=[redacted]')
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{6,}\b/g, '[redacted]')
    .replace(/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|secret)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]')
    .replace(/https?:\/\/[^/\s:@]+:[^/\s@]+@/g, 'https://[redacted]@')
}

function clean(value: unknown, max: number): string {
  return redactSecrets(String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '')).slice(0, max)
}

function send(socket: Socket, value: unknown): boolean {
  return !socket.destroyed && socket.writable && socket.write(JSON.stringify(value) + '\n')
}

function bridgeError(message: Record<string, unknown>, fallback: string): Error {
  const text = typeof message.error === 'string' ? clean(message.error, 800) : fallback
  const code = typeof message.code === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(message.code) ? message.code : undefined
  return new Error(code ? `${code}: ${text}` : text)
}

async function snapshot(workspaces: WorkspaceManager, workspace: WorkspaceRecord): Promise<AgentWorkspaceSnapshot> {
  const run = (argv: string[]) => workspaces.runWorkspaceGit(workspace, argv, { maxOutputBytes: 64 * 1024 })
  const [status, head, branch, diff, index] = await Promise.all([
    run(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']),
    run(['rev-parse', '--verify', 'HEAD']), run(['symbolic-ref', '--short', '-q', 'HEAD']),
    run(['diff', '--no-ext-diff', '--no-textconv', '--stat', 'HEAD', '--']),
    run(['diff', '--no-ext-diff', '--no-textconv', '--stat', workspace.baseCommit, 'HEAD', '--']),
  ])
  if (status.code !== 0) throw new Error('Git status unavailable.')
  const entries = status.stdout.split('\0')
  const incomplete = entries.pop() !== ''
  const parsed = entries.filter(line => /^[ MADRCU?!]{2} /.test(line))
  return {
    changes: parsed.slice(0, 100).map(line => ({ path: clean(line.slice(3), 512), status: line.slice(0, 2) })),
    branch: branch.code === 0 ? clean(branch.stdout.trim(), 240) : undefined,
    commit: head.code === 0 && /^[a-f0-9]{40,64}\s*$/.test(head.stdout) ? head.stdout.trim() : undefined,
    diffStat: [diff.code === 0 && diff.stdout.trim() ? `Uncommitted:\n${diff.stdout.trim()}` : '',
      index.code === 0 && index.stdout.trim() ? `Commits since workspace base:\n${index.stdout.trim()}` : ''].filter(Boolean).map(text => clean(text, 1500)).join('\n') || undefined,
    truncated: Boolean(incomplete || parsed.length > 100 || status.stdout.length >= 63 * 1024),
  }
}


/** Fail startup if the systemd-proxied dev bridge is not reachable. */
export async function probeDevBridge(socketPath: string, timeoutMs = 3000): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection(socketPath)
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('dev DSH bridge probe timed out.')) }, timeoutMs)
    socket.once('connect', () => { clearTimeout(timer); socket.destroy(); resolve() })
    socket.once('error', () => { clearTimeout(timer); socket.destroy(); reject(new Error('dev DSH bridge is unavailable.')) })
  })
}


export interface DevHarnessSessionInfo {
  session_id: string
  /** Effective DSH working directory, not the immutable Session header cwd. */
  cwd?: string
  /** Immutable original project directory recorded in the DSH Session header. */
  original_cwd?: string
  workspace_id?: string
  cwd_changed?: boolean
  updated_at?: number
  running: boolean
  agent_available: boolean
  busy?: boolean
  queued_user_messages?: number
  pending_input?: string[]
  blank: boolean
  origin?: 'subagent'
  parent_session_id?: string
  format_status?: 'current' | 'migration-required'
  permission_preset?: string
  title?: string
  model?: { provider: string; model: string }
}

export interface DevSessionListOptions {
  limit?: number
  offset?: number
  includeSubagent?: boolean
  includeBlank?: boolean
  includeTemporary?: boolean
  timeoutMs?: number
}

export interface DevSessionPage {
  total: number
  offset: number
  count: number
  next_offset: number | null
  sessions: DevHarnessSessionInfo[]
}

export function isTemporaryDevSession(session: Pick<DevHarnessSessionInfo, 'cwd'>): boolean {
  const cwd = session.cwd?.replace(/\\/g, '/').replace(/\/+$/, '') ?? ''
  return cwd === '/tmp' || cwd.startsWith('/tmp/') || cwd === '/var/tmp' || cwd.startsWith('/var/tmp/') ||
    cwd === '/dev/shm' || cwd.startsWith('/dev/shm/')
}

export function filterAndPageDevSessions(sessions: DevHarnessSessionInfo[], options: DevSessionListOptions = {}): DevSessionPage {
  const limit = Number.isSafeInteger(options.limit) && options.limit! >= 1 ? Math.min(options.limit!, 50) : 20
  const offset = Number.isSafeInteger(options.offset) && options.offset! >= 0 ? Math.min(options.offset!, 100_000) : 0
  const filtered = sessions
    .filter(session => options.includeSubagent === true || session.origin !== 'subagent')
    .filter(session => options.includeBlank === true || !session.blank)
    .filter(session => options.includeTemporary === true || !isTemporaryDevSession(session))
    .sort((a, b) => Number(b.updated_at ?? 0) - Number(a.updated_at ?? 0))
  const page = filtered.slice(offset, offset + limit)
  return { total: filtered.length, offset, count: page.length,
    next_offset: offset + page.length < filtered.length ? offset + page.length : null, sessions: page }
}

function parseDevSession(raw: unknown): DevHarnessSessionInfo | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const item = raw as Record<string, unknown>
  if (typeof item.session_id !== 'string' || !NATIVE_DSH_SESSION_ID.test(item.session_id)) return undefined
  const model = item.model && typeof item.model === 'object' ? item.model as Record<string, unknown> : undefined
  const pendingInput = Array.isArray(item.pending_input)
    ? item.pending_input.filter((value): value is string => typeof value === 'string').slice(0, 8).map(value => clean(value, 32))
    : undefined
  return {
    session_id: item.session_id,
    cwd: typeof item.cwd === 'string' ? clean(item.cwd, 512) : undefined,
    original_cwd: typeof item.original_cwd === 'string' ? clean(item.original_cwd, 512) : undefined,
    workspace_id: typeof item.workspace_id === 'string' && WORKSPACE_ID.test(item.workspace_id) ? item.workspace_id : undefined,
    cwd_changed: item.cwd_changed === true,
    updated_at: Number.isSafeInteger(item.updated_at) ? Number(item.updated_at) : undefined,
    running: item.running === true,
    agent_available: item.agent_available === true,
    busy: typeof item.busy === 'boolean' ? item.busy : undefined,
    queued_user_messages: Number.isSafeInteger(item.queued_user_messages) ? Number(item.queued_user_messages) : undefined,
    pending_input: pendingInput,
    blank: item.blank === true,
    origin: item.origin === 'subagent' ? 'subagent' : undefined,
    parent_session_id: typeof item.parent_session_id === 'string' ? clean(item.parent_session_id, 128) : undefined,
    format_status: item.format_status === 'migration-required' ? 'migration-required' : item.format_status === 'current' ? 'current' : undefined,
    permission_preset: typeof item.permission_preset === 'string' ? clean(item.permission_preset, 80) : undefined,
    title: typeof item.title === 'string' ? clean(item.title, 240) : undefined,
    model: model && typeof model.provider === 'string' && typeof model.model === 'string'
      ? { provider: clean(model.provider, 80), model: clean(model.model, 120) } : undefined,
  }
}

/** Read-only metadata from the dev DSH harness; no prompts, transcripts or tool output. */
export async function listDevSessions(socketPath: string, options: DevSessionListOptions = {}): Promise<DevSessionPage> {
  const limit = Number.isSafeInteger(options.limit) && options.limit! >= 1 ? Math.min(options.limit!, 50) : 20
  const offset = Number.isSafeInteger(options.offset) && options.offset! >= 0 ? Math.min(options.offset!, 100_000) : 0
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath)
    let pending = Buffer.alloc(0)
    let settled = false
    const finish = (error?: Error, page?: DevSessionPage) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (error) reject(error)
      else resolve(page!)
    }
    const timeoutMs = options.timeoutMs ?? 15_000
    const timer = setTimeout(() => finish(new Error('The dev DSH session list timed out.')), timeoutMs)
    socket.on('error', () => finish(new Error('The dev DSH session list is unavailable.')))
    socket.on('close', () => { if (!settled) finish(new Error('The dev DSH session list closed unexpectedly.')) })
    socket.on('connect', () => {
      socket.write(JSON.stringify({ type: 'list', limit, offset, includeSubagent: options.includeSubagent === true,
        includeBlank: options.includeBlank === true, includeTemporary: options.includeTemporary === true }) + '\n')
    })
    socket.on('data', chunk => {
      pending = Buffer.concat([pending, chunk as Buffer])
      if (pending.length > MAX_LINE) return finish(new Error('The dev DSH session list exceeded its limit.'))
      const newline = pending.indexOf(10)
      if (newline < 0) return
      let message: Record<string, unknown>
      try { message = JSON.parse(pending.subarray(0, newline).toString('utf8')) } catch { return finish(new Error('The dev DSH session list returned invalid data.')) }
      if (message.type === 'error') return finish(bridgeError(message, 'The dev DSH session list is unavailable.'))
      if (message.type !== 'sessions' || !Array.isArray(message.sessions)) return finish(new Error('The dev DSH session list returned invalid data.'))
      const sessions: DevHarnessSessionInfo[] = []
      for (const raw of message.sessions.slice(0, 500)) {
        const session = parseDevSession(raw)
        if (session) sessions.push(session)
      }
      if (message.paged === true) {
        const total = Number.isSafeInteger(message.total) && Number(message.total) >= 0 ? Number(message.total) : sessions.length
        const responseOffset = Number.isSafeInteger(message.offset) && Number(message.offset) >= 0 ? Number(message.offset) : offset
        finish(undefined, { total, offset: responseOffset, count: sessions.length,
          next_offset: responseOffset + sessions.length < total ? responseOffset + sessions.length : null, sessions })
      } else {
        // Compatibility with the deployed pre-pagination plugin: it returns a bounded flat list.
        finish(undefined, filterAndPageDevSessions(sessions, { ...options, limit, offset }))
      }
    })
  })
}

export interface DevAdoptedSession {
  nativeSessionId: string
  binding: 'workspace' | 'native'
  cwd: string
  originalCwd: string
  model?: { provider: string; model: string }
  permissions?: { preset?: string; sandbox?: string; approval?: string }
}

/** Bind an existing native DSH session; workspace migration is opt-in. */
export async function adoptDevSession(socketPath: string, workspaceId: string | undefined, nativeSessionId: string,
  migrateCwd = false, timeoutMs = 15_000): Promise<DevAdoptedSession> {
  if (workspaceId !== undefined && !WORKSPACE_ID.test(workspaceId)) return Promise.reject(new Error('Invalid workspace ID.'))
  if (migrateCwd && workspaceId === undefined) return Promise.reject(new Error('migrate_cwd requires a workspace ID.'))
  if (!NATIVE_DSH_SESSION_ID.test(nativeSessionId)) return Promise.reject(new Error('Invalid native DSH session ID.'))
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath)
    let pending = Buffer.alloc(0)
    let settled = false
    const finish = (error?: Error, adopted?: DevAdoptedSession) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (error) reject(error)
      else resolve(adopted!)
    }
    const timer = setTimeout(() => finish(new Error('The dev DSH session binding timed out.')), timeoutMs)
    socket.on('error', () => finish(new Error('The dev DSH bridge is unavailable.')))
    socket.on('close', () => { if (!settled) finish(new Error('The dev DSH bridge closed before binding the session.')) })
    socket.on('connect', () => {
      send(socket, { type: 'adopt', sessionId: nativeSessionId, migrateCwd,
        ...(workspaceId === undefined ? {} : { workspaceId }) })
    })
    socket.on('data', chunk => {
      if (settled) return
      pending = Buffer.concat([pending, chunk as Buffer])
      if (pending.length > MAX_LINE) return finish(new Error('The dev DSH bridge response exceeded its limit.'))
      for (;;) {
        const newline = pending.indexOf(10)
        if (newline < 0) break
        const line = pending.subarray(0, newline).toString('utf8')
        pending = pending.subarray(newline + 1)
        let message: Record<string, unknown>
        try { message = JSON.parse(line) } catch { return finish(new Error('The dev DSH bridge returned an invalid response.')) }
        if (message.type === 'session' && typeof message.sessionId === 'string') {
          if (!NATIVE_DSH_SESSION_ID.test(message.sessionId)) return finish(new Error('The dev DSH bridge returned an invalid native session ID.'))
          if (message.sessionId !== nativeSessionId) return finish(new Error('The dev DSH bridge did not preserve the native session identity.'))
          const binding = message.binding === 'workspace' || message.binding === 'native'
            ? message.binding : (migrateCwd ? 'workspace' : 'native')
          const cwd = typeof message.cwd === 'string' ? clean(message.cwd, 1024) : ''
          const originalCwd = typeof message.originalCwd === 'string' ? clean(message.originalCwd, 1024) : cwd
          if (!cwd) return finish(new Error('The dev DSH bridge did not report the native working directory.'))
          const rawModel = message.model && typeof message.model === 'object' ? message.model as Record<string, unknown> : undefined
          const model = rawModel && typeof rawModel.provider === 'string' && typeof rawModel.model === 'string'
            ? { provider: clean(rawModel.provider, 80), model: clean(rawModel.model, 120) } : undefined
          const rawPermissions = message.permissions && typeof message.permissions === 'object'
            ? message.permissions as Record<string, unknown> : undefined
          const permissions = rawPermissions ? {
            ...(typeof rawPermissions.preset === 'string' ? { preset: clean(rawPermissions.preset, 80) } : {}),
            ...(typeof rawPermissions.sandbox === 'string' ? { sandbox: clean(rawPermissions.sandbox, 80) } : {}),
            ...(typeof rawPermissions.approval === 'string' ? { approval: clean(rawPermissions.approval, 80) } : {}),
          } : undefined
          return finish(undefined, { nativeSessionId: message.sessionId, binding, cwd, originalCwd, model,
            ...(permissions === undefined ? {} : { permissions }) })
        }
        if (message.type === 'error') return finish(bridgeError(message, 'The dev DSH bridge rejected the session binding.'))
      }
    })
  })
}

export interface DevReleasedSession {
  nativeSessionId: string
  restored: boolean
  cwd: string
  originalCwd: string
  externalChange: boolean
}

/** Remove only the RCM bridge mapping and optionally restore the original native cwd. */
export async function releaseDevSession(socketPath: string, nativeSessionId: string, restoreCwd: boolean,
  timeoutMs = 15_000): Promise<DevReleasedSession> {
  if (!NATIVE_DSH_SESSION_ID.test(nativeSessionId)) return Promise.reject(new Error('Invalid native DSH session ID.'))
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath)
    let pending = Buffer.alloc(0)
    let settled = false
    const finish = (error?: Error, released?: DevReleasedSession) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (error) reject(error)
      else resolve(released!)
    }
    const timer = setTimeout(() => finish(new Error('The dev DSH session unbind timed out.')), timeoutMs)
    socket.on('error', () => finish(new Error('The dev DSH bridge is unavailable.')))
    socket.on('close', () => { if (!settled) finish(new Error('The dev DSH bridge closed before unbinding the session.')) })
    socket.on('connect', () => { send(socket, { type: 'release', sessionId: nativeSessionId, restoreCwd }) })
    socket.on('data', chunk => {
      if (settled) return
      pending = Buffer.concat([pending, chunk as Buffer])
      if (pending.length > MAX_LINE) return finish(new Error('The dev DSH bridge response exceeded its limit.'))
      for (;;) {
        const newline = pending.indexOf(10)
        if (newline < 0) break
        const line = pending.subarray(0, newline).toString('utf8')
        pending = pending.subarray(newline + 1)
        let message: Record<string, unknown>
        try { message = JSON.parse(line) } catch { return finish(new Error('The dev DSH bridge returned an invalid response.')) }
        if (message.type === 'released' && typeof message.sessionId === 'string') {
          if (message.sessionId !== nativeSessionId) return finish(new Error('The dev DSH bridge changed the native session identity.'))
          if (typeof message.cwd !== 'string' || typeof message.originalCwd !== 'string') return finish(new Error('The dev DSH bridge returned invalid cwd metadata.'))
          return finish(undefined, { nativeSessionId, restored: message.restored === true,
            cwd: clean(message.cwd, 1024), originalCwd: clean(message.originalCwd, 1024),
            externalChange: message.externalChange === true })
        }
        if (message.type === 'error') return finish(bridgeError(message, 'The dev DSH bridge rejected the session unbind.'))
      }
    })
  })
}

export function createDevBridgeAgentAdapter(config: ServerConfig, workspaces: WorkspaceManager): AgentAdapter | undefined {
  const bridge = config.agentDevBridge
  if (!bridge) return undefined
  if (process.platform !== 'linux' || process.getuid?.() === 0 || config.deploymentProfile !== 'isolated' ||
      config.execBackend !== 'local' || !config.allowUnsandboxedExec || config.authMode !== 'oauth21' ||
      !config.oauthClientRegistry || !config.workerIdentity) {
    throw new Error('The dev DSH bridge requires non-root isolated Linux Full Access with a separate ordinary worker and manual OAuth.')
  }
  if (bridge.models.length === 0 || bridge.models.length > 8 || bridge.models.some(model => !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,95}$/.test(model))) {
    throw new Error('Provide one to eight approved dev DSH model IDs.')
  }
  const models = [...new Set(bridge.models)]
  if (!models.includes(bridge.defaultModel)) throw new Error('The dev DSH default model must be in the approved model list.')
  if (!path.isAbsolute(bridge.socketPath) || path.normalize(bridge.socketPath) !== bridge.socketPath) {
    throw new Error('The dev DSH bridge socket must be a normalized absolute path.')
  }
  return {
    id: 'dsh', isolation: 'existing_dev_harness', models, defaultModel: bridge.defaultModel,
    snapshot: workspace => snapshot(workspaces, workspace),
    adoptSession: input => adoptDevSession(bridge.socketPath, input.workspaceId, input.nativeSessionId, input.migrateCwd),
    releaseSession: input => releaseDevSession(bridge.socketPath, input.nativeSessionId, input.restoreCwd),
    run(input) {
      if (!models.includes(input.model)) return Promise.reject(new Error('Invalid dev DSH model.'))
      return new Promise(resolve => {
        const socket = createConnection(bridge.socketPath)
        let pending = Buffer.alloc(0)
        let settled = false
        let cancelTimer: NodeJS.Timeout | undefined
        const finish = (result: AgentRunResult) => {
          if (settled) return
          settled = true
          clearTimeout(cancelTimer)
          socket.destroy()
          resolve(result)
        }
        const onAbort = () => {
          if (settled) return
          send(socket, { type: 'cancel' })
          cancelTimer = setTimeout(() => finish({ exitCode: null, failure: CANCELLED }), 2000)
        }
        input.signal.addEventListener('abort', onAbort, { once: true })
        socket.on('error', () => finish({ exitCode: null, failure: 'The dev DSH bridge is unavailable.' }))
        socket.on('close', () => {
          input.signal.removeEventListener('abort', onAbort)
          if (!settled) finish({ exitCode: null, failure: 'The dev DSH bridge closed before the turn completed.' })
        })
        socket.on('connect', () => {
          if (!send(socket, { type: 'start', taskId: input.taskId, workspaceId: input.workspace?.id,
            cwd: input.nativeCwd, prompt: input.prompt, sessionId: input.nativeSessionId, model: input.model, principal: input.principal })) {
            finish({ exitCode: null, failure: 'The dev DSH bridge request could not be sent.' })
          }
        })
        socket.on('data', chunk => {
          if (settled) return
          pending = Buffer.concat([pending, chunk as Buffer])
          if (pending.length > MAX_LINE) return finish({ exitCode: null, failure: 'The dev DSH bridge response exceeded its limit.' })
          for (;;) {
            const newline = pending.indexOf(10)
            if (newline < 0) break
            const line = pending.subarray(0, newline).toString('utf8')
            pending = pending.subarray(newline + 1)
            let message: Record<string, unknown>
            try { message = JSON.parse(line) } catch { return finish({ exitCode: null, failure: 'The dev DSH bridge returned an invalid response.' }) }
            if (message.type === 'session' && typeof message.sessionId === 'string' && NATIVE_DSH_SESSION_ID.test(message.sessionId)) {
              if (input.nativeSessionId && message.sessionId !== input.nativeSessionId) {
                return finish({ exitCode: null, failure: 'The dev DSH bridge changed the native session identity.' })
              }
              void input.emit({ kind: 'session', nativeSessionId: message.sessionId })
            } else if (message.type === 'progress' && typeof message.text === 'string') {
              void input.emit({ kind: 'progress', text: clean(message.text, 1024) })
            } else if (message.type === 'tool' && typeof message.name === 'string') {
              void input.emit({ kind: 'tool', name: clean(message.name, 128), status: typeof message.status === 'string' ? clean(message.status, 128) : undefined })
            } else if (message.type === 'approval') {
              void input.emit({ kind: 'approval', text: clean(message.text, 1024) })
            } else if (message.type === 'failure') {
              const status = Number.isSafeInteger(message.status) && Number(message.status) >= 100 && Number(message.status) <= 599
                ? Number(message.status) : undefined
              void input.emit({ kind: 'error', code: clean(message.code, 128) || 'UNKNOWN_ERROR', status,
                text: clean(message.message, 1024) })
            } else if (message.type === 'result') {
              const exitCode = Number.isSafeInteger(message.exitCode) ? Number(message.exitCode) : null
              const failureStatus = Number.isSafeInteger(message.failureStatus) && Number(message.failureStatus) >= 100 && Number(message.failureStatus) <= 599
                ? Number(message.failureStatus) : undefined
              finish({ exitCode, finalReport: typeof message.finalReport === 'string' ? clean(message.finalReport, 16000) : undefined,
                failure: typeof message.failure === 'string' ? clean(message.failure, 2048) : undefined,
                failureCode: typeof message.failureCode === 'string' ? clean(message.failureCode, 128) : undefined,
                failureStatus })
            } else if (message.type === 'error') {
              const error = bridgeError(message, 'The dev DSH bridge rejected the request.')
              const code = typeof message.code === 'string' ? clean(message.code, 128) : undefined
              finish({ exitCode: null, failure: error.message, failureCode: code })
            }
          }
        })
        if (input.signal.aborted) onAbort()
      })
    },
  }
}
