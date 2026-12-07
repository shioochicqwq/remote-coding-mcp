// Delegate through the existing AGY Remote origin, not a second ACP process.
import fs from 'node:fs/promises'
import path from 'node:path'
import { request } from 'node:https'
import { setTimeout as delay } from 'node:timers/promises'
import type { AgentAdapter, AgentRunResult } from './manager.js'
import type { ServerConfig } from '../config.js'
import { isAgySessionClient } from '../config.js'
import { filterAndPageDevSessions, type DevSessionListOptions, type DevHarnessSessionInfo } from './dev-bridge.js'

export interface AgentAgyRemoteConfig {
  url: string
  tokenFile: string
  caFile?: string
  workspaceRoot: string
  models: string[]
  defaultModel: string
  clientIds: string[]
}
type Json = Record<string, any>
type Call = (route: string, body?: Json) => Promise<Json>
const ID = /^agy_[a-f0-9-]{36}$/i
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,95}$/
const FAILURE = (failure: string, failureCode = 'AGY_REMOTE_ERROR', failureStatus?: number): AgentRunResult =>
  ({ exitCode: null, failure, failureCode, failureStatus })

class RemoteError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super('AGY Remote: ' + code + ' (HTTP ' + status + ')')
  }
}
function codeOf(value: unknown): string {
  return typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value) ? value : 'AGY_REMOTE_ERROR'
}
function clean(text: unknown, token: string, max = 16000): string {
  return String(text ?? '').split(token).join('[redacted]')
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]')
    .replace(/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{6,}\b/g, '[redacted]').slice(0, max)
}
function routeFor(route: string, sessionId: string, extra: Record<string, string> = {}) {
  return route + '?' + new URLSearchParams({ sessionId, ...extra })
}
async function remote(config: AgentAgyRemoteConfig) {
  const base = new URL(config.url)
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) throw new Error('Invalid AGY Remote HTTPS origin.')
  const token = (await fs.readFile(config.tokenFile, 'utf8')).trim()
  if (token.length < 16 || /\s/.test(token)) throw new Error('AGY Remote credential unavailable.')
  const ca = config.caFile ? await fs.readFile(config.caFile) : undefined
  const prefix = base.pathname.replace(/\/+$/, '') + '/api'
  const call: Call = (route, body) => new Promise((resolve, reject) => {
    const target = new URL(base)
    const [pathname, query] = route.split('?', 2)
    target.pathname = prefix + pathname
    target.search = query ?? ''
    const payload = body === undefined ? undefined : JSON.stringify(body)
    const req = request(target, {
      ca, method: payload === undefined ? 'GET' : 'POST',
      headers: { 'x-mobile-token': token, ...(payload === undefined ? {} : {
        'content-type': 'application/json', 'content-length': Buffer.byteLength(payload),
      }) },
    }, res => {
      let size = 0
      const chunks: Buffer[] = []
      res.on('data', chunk => {
        const bytes = Buffer.from(chunk)
        size += bytes.length
        if (size > 8 * 1024 * 1024) { req.destroy(new Error('AGY Remote response exceeded its limit.')); return }
        chunks.push(bytes)
      })
      res.on('error', reject)
      res.on('end', () => {
        let data: Json
        try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {
          reject(new RemoteError(res.statusCode ?? 502, 'invalid-response')); return
        }
        if (res.statusCode !== 200 || data?.ok !== true) {
          reject(new RemoteError(res.statusCode ?? 502, codeOf(data?.error ?? data?.code))); return
        }
        resolve(data)
      })
    })
    // No redirect following, certificate verification remains enabled.
    const timer = setTimeout(() => req.destroy(new Error('AGY Remote request timed out.')), 60_000)
    req.on('close', () => clearTimeout(timer))
    req.on('error', reject)
    req.end(payload)
  })
  // Approval/elicitation stays with the existing Remote client. Observe only
  // that a request exists; never return its contents or auto-approve it.
  const watch = (id: string, notify: (text: string) => void) => {
    const target = new URL(base)
    target.pathname = prefix + '/events'
    target.search = new URLSearchParams({ sessions: id }).toString()
    const req = request(target, { ca, headers: { 'x-mobile-token': token } }, res => {
      if (res.statusCode !== 200) { res.resume(); return }
      let buffer = ''
      res.setEncoding('utf8').on('data', (chunk: string) => {
        buffer += chunk
        if (buffer.length > 2 * 1024 * 1024) { req.destroy(); return }
        let nl: number
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl).trimEnd()
          buffer = buffer.slice(nl + 1)
          if (!line.startsWith('data: ')) continue
          try {
            const frame = JSON.parse(line.slice(6))
            const item = frame.frame ?? frame
            if (item.sessionId !== id) continue
            if (item.type === 'approval/requested') notify('Antigravity is waiting for approval in Remote.')
            if (['question/requested', 'ask_user_question/requested', 'elicitation/requested'].includes(item.type)) notify('Antigravity is waiting for a user answer in Remote.')
          } catch { /* history polling is authoritative */ }
        }
      })
      res.on('error', () => {})
    })
    req.on('error', () => {})
    req.end()
    return () => req.destroy()
  }
  return { call, token, watch }
}

async function getSessions(call: Call): Promise<Json[]> {
  const data = await call('/sessions')
  if (!Array.isArray(data.sessions)) throw new Error('AGY Remote session list unavailable.')
  return data.sessions.filter((s: Json) => typeof s?.id === 'string' && ID.test(s.id) &&
    typeof s.cwd === 'string' && path.isAbsolute(s.cwd))
}
export async function listAgySessions(config: AgentAgyRemoteConfig, options: DevSessionListOptions = {}) {
  const { call, token } = await remote(config)
  const sessions = await getSessions(call)
  const page = filterAndPageDevSessions(sessions.map(s => ({
    session_id: s.id, cwd: clean(s.cwd, token, 4096), original_cwd: clean(s.cwd, token, 4096),
    title: clean(s.title, token, 240), updated_at: Number.isSafeInteger(s.lastActivity) ? s.lastActivity : s.createdAt,
    running: false, agent_available: s.live === true, blank: false,
    ...(s.compacting === true ? { busy: true } : {}),
  }) as DevHarnessSessionInfo), options)
  // /sessions does not expose whether an ACP prompt is currently running.
  // Omit unknown values instead of misrepresenting an idle session.
  return { ...page, sessions: page.sessions.map(({ running, blank, ...s }) => ({ ...s, harness: 'antigravity' })) }
}

export function createAgyRemoteAgentAdapter(config: ServerConfig): AgentAdapter | undefined {
  const agy = config.agentAgyRemote
  if (!agy) return undefined
  if (!agy.models.every(model => MODEL.test(model)) || !agy.models.includes(agy.defaultModel)) throw new Error('Invalid AGY model allowlist.')
  const allowed = (principal: string) => isAgySessionClient(config, principal)
  return {
    id: 'antigravity', isolation: 'existing_dev_harness', models: [...new Set(agy.models)], defaultModel: agy.defaultModel,
    async adoptSession(input) {
      if (input.migrateCwd) throw new Error('AGY native cwd migration is unsupported.')
      if (!ID.test(input.nativeSessionId)) throw new Error('Invalid AGY Remote session ID.')
      const { call } = await remote(agy)
      const row = (await getSessions(call)).find(s => s.id === input.nativeSessionId)
      if (!row) throw new Error('AGY Remote session not found.')
      return { nativeSessionId: row.id, binding: 'native', cwd: row.cwd, originalCwd: row.cwd }
    },
    async releaseSession(input) {
      if (input.restoreCwd) throw new Error('AGY native cwd migration is unsupported.')
      const { call } = await remote(agy)
      const row = (await getSessions(call)).find(s => s.id === input.nativeSessionId)
      if (!row) throw new Error('AGY Remote session not found.')
      return { nativeSessionId: row.id, cwd: row.cwd, originalCwd: row.cwd, restored: false, externalChange: false }
    },
    async run(input) {
      if (!allowed(input.principal) || !agy.models.includes(input.model)) return FAILURE('AGY delegation is not authorized.')
      let closeWatch: (() => void) | undefined
      try {
        const { call, token, watch } = await remote(agy)
        let id = input.nativeSessionId
        const cwd = input.workspace ? path.join(agy.workspaceRoot, input.workspace.id, 'checkout') : input.nativeCwd
        if (!cwd || !path.isAbsolute(cwd)) return FAILURE('AGY workspace is unavailable.')
        if (input.signal.aborted) return FAILURE('Task cancelled before sending.')
        if (!id) {
          const created = await call('/sessions', { harness: 'agy', cwd,
            ...(input.model === 'native-default' ? {} : { model: input.model }) })
          id = created.sessionId
          if (typeof id !== 'string' || !ID.test(id)) return FAILURE('AGY Remote returned an invalid session ID.')
          await input.emit({ kind: 'session', nativeSessionId: id })
        }
        if (!ID.test(id)) return FAILURE('Invalid AGY Remote session ID.')
        const row = (await getSessions(call)).find(s => s.id === id)
        if (!row || path.normalize(row.cwd) !== path.normalize(cwd)) return FAILURE('AGY Remote session cwd does not match the selected workspace.')
        if (row.archived || row.compacting) return FAILURE('AGY session is archived or compacting.', 'AGY_SESSION_UNAVAILABLE')
        if (input.workspace && input.model !== 'native-default') {
          const view = await call(routeFor('/session-config', id))
          if (view.config?.model !== input.model) return FAILURE('AGY Remote did not confirm the selected model.', 'AGY_MODEL_MISMATCH')
        }
        await input.emit({ kind: 'session', nativeSessionId: id })
        const prior = await call(routeFor('/history', id, { limit: '1' }))
        if (!Array.isArray(prior.events)) return FAILURE('AGY history is unavailable.')
        let cursor = Number(prior.events.at(-1)?.seq ?? 0)
        if (!Number.isSafeInteger(cursor) || cursor < 0) return FAILURE('Invalid AGY history cursor.')
        if (input.signal.aborted) return FAILURE('Task cancelled before sending.')
        closeWatch = watch(id, text => { void input.emit({ kind: 'approval', text }).catch(() => {}) })
        const requestId = input.taskId.replace(/_/g, '-')
        let sent: Json
        try { sent = await call('/send', { sessionId: id, text: input.prompt, mode: 'followup', requestId }) }
        catch (error) {
          // HTTP rejection is definitive. A transport failure may have accepted
          // the turn: query its receipt, never blindly submit the prompt twice.
          if (error instanceof RemoteError && error.status < 500) throw error
          try {
            const receipt = await call(routeFor('/send-receipt', id, { requestId }))
            sent = receipt.receipt?.result
          } catch { return FAILURE('AGY send acceptance is uncertain; inspect the same Remote session before retrying.', 'AGY_SEND_UNCERTAIN') }
        }
        if (sent?.accepted !== true || typeof sent.messageId !== 'string' || sent.mode !== 'followup') return FAILURE('AGY did not confirm the delegated turn.')
        await input.emit({ kind: 'progress', text: 'Antigravity accepted the turn in Remote.' })
        let matched = false
        let turn: number | undefined
        let report = ''
        let stopRequested = false
        let stopAt = 0
        let failures = 0
        for (;;) {
          let data: Json
          try {
            data = await call(routeFor('/history', id, { after: String(cursor), limit: '128' }))
            failures = 0
          } catch (error) {
            if (++failures > 4) return FAILURE('AGY history polling failed; the native turn may still be running.', 'AGY_STATUS_UNCERTAIN')
            await delay(1000)
            continue
          }
          if (!Array.isArray(data.events)) return FAILURE('Invalid AGY history response.')
          for (const event of data.events as Json[]) {
            if (!Number.isSafeInteger(event.seq) || event.seq <= cursor) continue
            if (event.seq !== cursor + 1) return FAILURE('AGY history was truncated before the delegated turn could be verified.', 'AGY_HISTORY_GAP')
            cursor = event.seq
            const payload = event.data ?? {}
            if (event.type === 'user/message' && payload.messageId === sent.messageId) matched = true
            if (!matched) continue
            if (event.type === 'turn/start' && turn === undefined && Number.isSafeInteger(payload.turn)) turn = payload.turn
            if (turn === undefined || payload.turn !== turn) continue
            if (event.type === 'assistant/message' && typeof payload.text === 'string' && payload.text.trim()) {
              report = clean(payload.text, token)
              await input.emit({ kind: 'progress', text: report.slice(0, 1024) })
            } else if (event.type === 'tool/call' || event.type === 'tool/result') {
              await input.emit({ kind: 'tool', name: clean(payload.name ?? 'AGY tool', token, 128), status: event.type === 'tool/call' ? 'running' : payload.isError ? 'failed' : 'completed' })
            } else if (event.type === 'turn/end') {
              if (payload.stopReason === 'end_turn' && !payload.error && payload.reason?.kind === 'completed') return { exitCode: 0, finalReport: report }
              const code = codeOf(payload.error ?? payload.reason?.error?.code ?? payload.stopReason)
              await input.emit({ kind: 'error', code, text: 'Antigravity turn ended: ' + code })
              return { ...FAILURE('Antigravity turn ended: ' + code, code), finalReport: report || undefined }
            }
          }
          if (input.signal.aborted && !stopRequested && turn !== undefined) {
            stopRequested = true
            stopAt = Date.now()
            // Check the accepted turn in the current history before stopping.
            // Old Remote servers without atomic turn-specific cancellation
            // cannot fully arbitrate simultaneous sends from another client.
            try { await call('/sessions/stop', { sessionId: id }) }
            catch { return FAILURE('AGY cancel could not be confirmed; inspect the Remote session.', 'AGY_CANCEL_UNCERTAIN') }
          }
          if (stopRequested && Date.now() - stopAt > 30_000) return FAILURE('AGY cancellation has not been confirmed.', 'AGY_CANCEL_UNCERTAIN')
          if (input.signal.aborted && turn === undefined) return FAILURE('AGY turn identity could not be confirmed; cancel it in Remote.', 'AGY_CANCEL_UNCERTAIN')
          await delay(data.events.length === 128 ? 0 : 750)
        }
      } catch (error) {
        if (error instanceof RemoteError) return FAILURE(error.message, error.code, error.status)
        return FAILURE('AGY Remote request failed; check the configured origin and its session state.')
      } finally { closeWatch?.() }
    },
  }
}
