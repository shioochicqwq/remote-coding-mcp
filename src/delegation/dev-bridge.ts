import { createConnection, type Socket } from 'node:net'
import path from 'node:path'
import type { ServerConfig } from '../config.js'
import type { WorkspaceManager } from '../workspace/manager.js'
import type { WorkspaceRecord } from '../workspace/store.js'
import type { AgentAdapter, AgentEvent, AgentWorkspaceSnapshot } from './manager.js'

export interface AgentDevBridgeConfig {
  socketPath: string
  models: string[]
  defaultModel: string
}

const MAX_LINE = 1024 * 1024
const CANCELLED = 'The delegated turn was cancelled.'

function clean(value: unknown, max: number): string {
  return String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').slice(0, max)
}

function send(socket: Socket, value: unknown): boolean {
  return !socket.destroyed && socket.writable && socket.write(JSON.stringify(value) + '\n')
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
  cwd?: string
  workspace_id?: string
  updated_at?: number
  running: boolean
  agent_available: boolean
  blank: boolean
  origin?: 'subagent'
  parent_session_id?: string
  format_status?: 'current' | 'migration-required'
  title?: string
  model?: { provider: string; model: string }
}

/** Read-only metadata from the dev DSH harness; no prompts, transcripts or tool output. */
export async function listDevSessions(socketPath: string, timeoutMs = 8000): Promise<DevHarnessSessionInfo[]> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath)
    let pending = Buffer.alloc(0)
    let settled = false
    const finish = (error?: Error, sessions?: DevHarnessSessionInfo[]) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (error) reject(error)
      else resolve(sessions ?? [])
    }
    const timer = setTimeout(() => finish(new Error('The dev DSH session list timed out.')), timeoutMs)
    socket.on('error', () => finish(new Error('The dev DSH session list is unavailable.')))
    socket.on('close', () => { if (!settled) finish(new Error('The dev DSH session list closed unexpectedly.')) })
    socket.on('connect', () => { socket.write(JSON.stringify({ type: 'list' }) + '\n') })
    socket.on('data', chunk => {
      pending = Buffer.concat([pending, chunk as Buffer])
      if (pending.length > MAX_LINE) return finish(new Error('The dev DSH session list exceeded its limit.'))
      const newline = pending.indexOf(10)
      if (newline < 0) return
      let message: Record<string, unknown>
      try { message = JSON.parse(pending.subarray(0, newline).toString('utf8')) } catch { return finish(new Error('The dev DSH session list returned invalid data.')) }
      if (message.type === 'error') return finish(new Error(typeof message.error === 'string' ? clean(message.error, 500) : 'The dev DSH session list is unavailable.'))
      if (message.type !== 'sessions' || !Array.isArray(message.sessions)) return finish(new Error('The dev DSH session list returned invalid data.'))
      const sessions: DevHarnessSessionInfo[] = []
      for (const raw of message.sessions.slice(0, 500)) {
        if (!raw || typeof raw !== 'object') continue
        const item = raw as Record<string, unknown>
        if (typeof item.session_id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{7,127}$/.test(item.session_id)) continue
        const model = item.model && typeof item.model === 'object' ? item.model as Record<string, unknown> : undefined
        sessions.push({
          session_id: item.session_id,
          cwd: typeof item.cwd === 'string' ? clean(item.cwd, 512) : undefined,
          workspace_id: typeof item.workspace_id === 'string' && /^ws_[a-f0-9]{24}$/.test(item.workspace_id) ? item.workspace_id : undefined,
          updated_at: Number.isSafeInteger(item.updated_at) ? Number(item.updated_at) : undefined,
          running: item.running === true,
          agent_available: item.agent_available === true,
          blank: item.blank === true,
          origin: item.origin === 'subagent' ? 'subagent' : undefined,
          parent_session_id: typeof item.parent_session_id === 'string' ? clean(item.parent_session_id, 128) : undefined,
          format_status: item.format_status === 'migration-required' ? 'migration-required' : item.format_status === 'current' ? 'current' : undefined,
          title: typeof item.title === 'string' ? clean(item.title, 240) : undefined,
          model: model && typeof model.provider === 'string' && typeof model.model === 'string'
            ? { provider: clean(model.provider, 80), model: clean(model.model, 120) } : undefined,
        })
      }
      finish(undefined, sessions)
    })
  })
}

/** Copy an existing dev DSH session into a new one rooted at the workspace, then discard the source. */
export async function adoptDevSession(socketPath: string, workspaceId: string, sessionId: string, timeoutMs = 60_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath)
    let pending = Buffer.alloc(0)
    let settled = false
    const finish = (error?: Error, id?: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (error) reject(error); else resolve(id!)
    }
    const timer = setTimeout(() => finish(new Error('The dev DSH bridge adoption timed out.')), timeoutMs)
    socket.on('error', () => finish(new Error('The dev DSH bridge is unavailable.')))
    socket.on('close', () => { if (!settled) finish(new Error('The dev DSH bridge closed before adopting the session.')) })
    socket.on('connect', () => { send(socket, { type: 'adopt', workspaceId, sessionId }) })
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
        if (message.type === 'session' && typeof message.sessionId === 'string' && /^session-[a-zA-Z0-9-]{8,}$/.test(message.sessionId)) {
          finish(undefined, message.sessionId)
        } else if (message.type === 'error') {
          finish(new Error(typeof message.error === 'string' ? clean(message.error, 1800) : 'The dev DSH bridge rejected the adoption.'))
        }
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
    adoptSession: (input: { nativeSessionId: string; workspaceId: string }) =>
      adoptDevSession(bridge.socketPath, input.workspaceId, input.nativeSessionId),
    run(input) {
      if (!models.includes(input.model)) return Promise.reject(new Error('Invalid dev DSH model.'))
      return new Promise(resolve => {
        const socket = createConnection(bridge.socketPath)
        let pending = Buffer.alloc(0)
        let settled = false
        let cancelTimer: NodeJS.Timeout | undefined
        const finish = (result: { exitCode: number | null; signal?: string | null; finalReport?: string; failure?: string }) => {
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
          if (!send(socket, { type: 'start', taskId: input.taskId, workspaceId: input.workspace.id,
            prompt: input.prompt, sessionId: input.nativeSessionId, model: input.model, principal: input.principal })) {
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
            if (message.type === 'session' && typeof message.sessionId === 'string' && /^session-[a-zA-Z0-9-]{8,}$/.test(message.sessionId)) {
              void input.emit({ kind: 'session', nativeSessionId: message.sessionId })
            } else if (message.type === 'progress' && typeof message.text === 'string') {
              void input.emit({ kind: 'progress', text: clean(message.text, 1024) })
            } else if (message.type === 'tool' && typeof message.name === 'string') {
              void input.emit({ kind: 'tool', name: clean(message.name, 128), status: typeof message.status === 'string' ? clean(message.status, 128) : undefined })
            } else if (message.type === 'approval') {
              void input.emit({ kind: 'approval', text: clean(message.text, 1024) })
            } else if (message.type === 'result') {
              const exitCode = Number.isSafeInteger(message.exitCode) ? Number(message.exitCode) : null
              finish({ exitCode, finalReport: typeof message.finalReport === 'string' ? clean(message.finalReport, 16000) : undefined,
                failure: typeof message.failure === 'string' ? clean(message.failure, 2048) : undefined })
            } else if (message.type === 'error') {
              finish({ exitCode: null, failure: typeof message.error === 'string' ? clean(message.error, 2048) : 'The dev DSH bridge rejected the request.' })
            }
          }
        })
        if (input.signal.aborted) onAbort()
      })
    },
  }
}
