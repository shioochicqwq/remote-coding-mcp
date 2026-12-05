// RCM -> existing dev DSH Web handoff.
//
// This plugin runs inside the user's existing Harness. It never receives an
// owner Web token, an OAuth token, a model key, or a GitHub credential. The
// private socket is fronted by a root-owned systemd proxy whose peer socket is
// readable only by the RCM service group.
import { createServer } from 'node:net'
import { existsSync, readFileSync, unlinkSync } from 'node:fs'
import { mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import zlib from 'node:zlib'
import path from 'node:path'

const NAME = 'rcm-dev-agent-bridge'
const MAX_LINE = 1024 * 1024
const TASK_ID = /^agent_task_[a-f0-9]{24}$/
const WORKSPACE_ID = /^ws_[a-f0-9]{24}$/
const MAX_TOOL_NAME = 128

export const name = NAME
export const inject = ['sessionController']

function lineReader(socket, onLine) {
  let buffer = ''
  let failed = false
  socket.setEncoding('utf8')
  socket.on('data', chunk => {
    if (failed) return
    buffer += chunk
    if (buffer.length > MAX_LINE) { failed = true; socket.destroy(); return }
    for (;;) {
      const newline = buffer.indexOf('\n')
      if (newline < 0) break
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      if (!line) continue
      try { onLine(JSON.parse(line)) } catch { failed = true; socket.end(JSON.stringify({ type: 'error', error: 'Invalid bridge request.' }) + '\n'); return }
    }
  })
  socket.on('error', () => { failed = true })
}

function send(socket, value) {
  if (socket.destroyed || !socket.writable) return false
  return socket.write(JSON.stringify(value) + '\n')
}

function cleanText(value, max = 1000) {
  return String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').slice(0, max)
}

function messageText(message) {
  const content = message?.content
  if (!Array.isArray(content)) return ''
  return content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n').slice(0, 16000)
}

const SESSION_ID_RE = /^session-[A-Za-z0-9-]{8,}$/

/** Same escaping as @deepseek-ai/dsh-session-persistence-jsonl. */
function sessionDirName(cwd) {
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < cwd.length; i++) {
    const code = cwd.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0')
      separatorRun = false
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`
}

function sessionsRoot() {
  return path.join(process.env.DSH_HOME || path.join(homedir(), '.dsh'), 'sessions')
}

async function findSessionLog(sessionId) {
  const root = sessionsRoot()
  let projects = []
  try { projects = await readdirSafe(root) } catch { return undefined }
  for (const project of projects) {
    const file = path.join(root, project, sessionId, 'session.v4.jsonl.zstd')
    try {
      const stat = await statSafe(file)
      if (stat?.isFile()) return { file, dir: path.join(root, project, sessionId) }
    } catch { /* keep looking */ }
  }
  return undefined
}

async function readdirSafe(dir) {
  const { readdir } = await import('node:fs/promises')
  return readdir(dir)
}
async function statSafe(file) {
  const { lstat } = await import('node:fs/promises')
  try { return await lstat(file) } catch { return undefined }
}

function modelFor(config, id) {
  return (config.models ?? []).find(model => model.id === id) ?? (config.models ?? []).find(model => model.id === config.defaultModel)
}

export function apply(ctx, config = {}) {

  const socketPath = typeof config.socketPath === 'string' ? config.socketPath : ''
  const visibleRoot = typeof config.visibleRoot === 'string' ? config.visibleRoot : ''
  const statePath = typeof config.statePath === 'string' ? config.statePath : path.join(path.dirname(socketPath), 'sessions.json')
  if (!path.isAbsolute(socketPath) || !path.isAbsolute(visibleRoot)) {
    throw new Error('rcm-dev-agent-bridge requires an absolute socket path and visible workspace root.')
  }
  if (socketPath.length > 100) throw new Error('rcm-dev-agent-bridge socket path is too long.')
  const consumers = new Map()
  const sessions = new Map()

  const saveSessions = async () => {
    await mkdir(path.dirname(statePath), { recursive: true, mode: 0o700 })
    const tmp = `${statePath}.${process.pid}.tmp`
    await writeFile(tmp, JSON.stringify([...sessions.values()]), { mode: 0o600 })
    await rename(tmp, statePath)
  }
  try {
    if (existsSync(statePath)) {
      const parsed = JSON.parse(readFileSync(statePath, 'utf8'))
      if (Array.isArray(parsed)) for (const entry of parsed) {
        if (entry && typeof entry.sessionId === 'string' && WORKSPACE_ID.test(entry.workspaceId) && typeof entry.cwd === 'string') {
          sessions.set(entry.sessionId, { sessionId: entry.sessionId, workspaceId: entry.workspaceId, cwd: entry.cwd })
        }
      }
    }
  } catch (error) {
    ctx.logger?.warn?.(`${NAME}: ignored invalid session state: ${String(error)}`)
  }

  const visibleWorkspace = async workspaceId => {
    if (!WORKSPACE_ID.test(workspaceId)) throw new Error('Invalid workspace ID.')
    const expected = path.join(visibleRoot, workspaceId, 'checkout')
    const parent = path.dirname(expected)
    if (await realpath(parent) !== parent) throw new Error('Unsafe workspace parent.')
    if (await realpath(expected) !== expected) throw new Error('Workspace checkout is not canonical.')
    return expected
  }

  const notify = (consumer, event) => {
    if (consumer.finished) return
    send(consumer.socket, event)
  }

  const finish = (consumer, result) => {
    if (consumer.finished) return
    send(consumer.socket, { type: 'result', ...result })
    consumer.finished = true
    consumer.socket.end()
    consumers.delete(consumer.sessionId)
  }

  const fail = (consumer, message) => {
    if (consumer.finished) return
    finish(consumer, { exitCode: null, failure: cleanText(message, 1800) })
  }

  const cancelConsumer = (consumer) => {
    if (consumer.finished) return
    consumer.cancelled = true
    if (consumer.messageId && !consumer.turn) {
      void Promise.resolve(ctx.sessionController.updateQueue({ sessionId: consumer.sessionId, itemId: consumer.messageId, action: { kind: 'remove' } }))
        .catch(() => {})
    }
    try { ctx.sessionController.cancel({ sessionId: consumer.sessionId }) } catch {}
  }

  const onInserted = ({ agent, message }) => {
    const consumer = [...consumers.values()].find(item => item.sessionId === agent?.id && item.requestId === message?.source?.rpcId)
    if (consumer) consumer.messageId = message.id
  }
  const onClaimed = ({ agent, message, turn }) => {
    const consumer = [...consumers.values()].find(item => item.sessionId === agent?.id && item.requestId === message?.source?.rpcId)
    if (!consumer || consumer.finished) return
    consumer.messageId = message.id
    consumer.turn = turn
    send(consumer.socket, { type: 'progress', text: 'DSH claimed the RCM prompt.' })
  }
  const onEvent = (session, event) => {
    const consumer = consumers.get(session?.id)
    if (!consumer || consumer.finished) return
    if (event.type === 'turn/start') {
      if (consumer.turn === undefined) consumer.startedTurn = event.data?.turn
      return
    }
    if (event.type === 'tool/call') {
      consumer.toolNames.set(event.data.callId, event.data.name)
      notify(consumer, { type: 'tool', name: cleanText(event.data.name, MAX_TOOL_NAME), status: 'started' })
      return
    }
    if (event.type === 'tool/result') {
      const name = consumer.toolNames.get(event.data.callId)
      if (name) notify(consumer, { type: 'tool', name: cleanText(name, MAX_TOOL_NAME), status: 'reported_completed' })
      return
    }
    if (event.type === 'assistant/message' && event.data?.turn === (consumer.turn ?? consumer.startedTurn)) {
      const text = messageText(event.data.message)
      if (text) consumer.finalReport = text
      return
    }
    if (event.type === 'turn/end' && event.data?.turn === (consumer.turn ?? consumer.startedTurn)) {
      if (consumer.turn === undefined) {
        fail(consumer, 'DSH ended the turn before the RCM prompt was claimed.')
        return
      }
      const reason = event.data?.reason?.kind
      if (reason === 'completed') finish(consumer, { exitCode: 0, finalReport: consumer.finalReport })
      else if (reason === 'aborted' || reason === 'interrupted') finish(consumer, { exitCode: null, failure: `DSH turn ${reason}.` })
      else finish(consumer, { exitCode: 1, failure: `DSH turn ended with ${cleanText(reason, 80)}.` })
    }
  }

  // The native owner approval answerer is deliberately not called here. An
  // approval remains pending until the user answers it in the DSH Web UI.
  const approvalTimer = setInterval(() => {
    for (const consumer of consumers.values()) {
      if (consumer.finished || !consumer.sessionId) continue
      void ctx.sessionController.state({ sessionId: consumer.sessionId }, AbortSignal.timeout(5000)).then(state => {
        if (state?.pendingInput?.includes?.('approval')) {
          const now = Date.now()
          if (!consumer.lastApproval || now - consumer.lastApproval > 5000) {
            consumer.lastApproval = now
            notify(consumer, { type: 'approval', text: 'A native DSH approval is pending in the dev Web UI.' })
          }
        }
      }).catch(() => {})
    }
  }, 1000)
  approvalTimer.unref?.()

  const adoptSession = async (sourceSessionId, cwd, workspaceId) => {
    if (!SESSION_ID_RE.test(sourceSessionId)) throw new Error('Invalid session id.')
    const found = await findSessionLog(sourceSessionId)
    if (!found) throw new Error('Source session was not found in this harness home.')
    const compressed = await readFile(found.file)
    if (compressed.length > 64 * 1024 * 1024) throw new Error('Source session is too large to import.')
    const text = zlib.zstdDecompressSync(compressed).toString('utf8')
    const lines = []
    for (const line of text.split('\n')) {
      if (!line) continue
      try { const parsed = JSON.parse(line); if (parsed && typeof parsed === 'object') lines.push(parsed) } catch { /* skip damaged record */ }
    }
    const header = lines.find(line => line.type === 'session')
    if (!header || header.id !== sourceSessionId) throw new Error('Source session is malformed.')
    if (header.origin === 'subagent' || (typeof header.delegationDepth === 'number' && header.delegationDepth > 0)) {
      throw new Error('Sub-sessions cannot be adopted.')
    }
    const sourceCwd = typeof header.cwd === 'string' ? header.cwd : ''
    if (!sourceCwd) throw new Error('Source session recorded no working directory.')
    if (sourceCwd === '/tmp' || sourceCwd.startsWith('/tmp/') || sourceCwd === '/var/tmp' || sourceCwd.startsWith('/var/tmp/')) {
      throw new Error('Temporary test sessions cannot be adopted.')
    }
    const userText = lines.some(line => line.type === 'user/message' && Array.isArray(line.data?.content) &&
      line.data.content.some(part => part?.type === 'text' && typeof part.text === 'string' && part.text.trim()))
    if (!userText) throw new Error('Blank sessions cannot be adopted.')
    const childId = `session-${randomUUID()}`
    const rewritten = []
    for (const line of lines) {
      if (line.type === 'session') {
        line.cwd = cwd
        rewritten.push(JSON.stringify(line))
        continue
      }
      if (line.type === 'user/message' && Array.isArray(line.data?.content)) {
        for (const part of line.data.content) {
          if (part?.type === 'text' && typeof part.text === 'string' && part.text.includes(sourceCwd)) {
            part.text = part.text.split(sourceCwd).join(cwd)
          }
        }
      }
      rewritten.push(JSON.stringify(line))
    }
    // DSH expects the header in its own leading zstd frame.
    const headerLine = rewritten.shift()
    const payload = Buffer.concat([
      zlib.zstdCompressSync(Buffer.from(headerLine + '\n')),
      ...(rewritten.length ? [zlib.zstdCompressSync(Buffer.from(rewritten.join('\n') + '\n'))] : []),
    ])
    const directory = path.join(sessionsRoot(), sessionDirName(cwd), childId)
    await mkdir(path.dirname(directory), { recursive: true, mode: 0o700 })
    await mkdir(directory, { mode: 0o700 })
    const target = path.join(directory, 'session.v4.jsonl.zstd')
    await writeFile(target, payload, { mode: 0o600, flag: 'wx' })
    const resolved = await ctx.sessionController.resolveAgent(childId)
    if (resolved?.error) {
      await rm(directory, { recursive: true, force: true }).catch(() => {})
      throw new Error('The imported session could not be loaded by this harness.')
    }
    // The old session is discarded only after the copy is durable and loadable.
    await rm(found.dir, { recursive: true, force: true })
    sessions.set(childId, { sessionId: childId, workspaceId, cwd })
    await saveSessions()
    try { await ctx.sessionController.rename({ sessionId: childId, title: `RCM imported ${workspaceId}` }) } catch {}
    return childId
  }

  const handle = async (socket) => {
    let consumer
    let headerSeen = false
    lineReader(socket, async request => {
      if (!consumer) {
        if (request?.type === 'list') {
          headerSeen = true
          try {
            const listed = await ctx.sessionController.list({}, AbortSignal.timeout(5000))
            const workspaceFromCwd = cwd => {
              if (typeof cwd !== 'string') return undefined
              const relative = path.relative(visibleRoot, cwd)
              const match = /^(ws_[a-f0-9]{24})\/checkout(?:\/|$)/.exec(relative)
              return match?.[1]
            }
            const sessions = (Array.isArray(listed?.items) ? listed.items : [])
              .filter(item => item && typeof item.sessionId === 'string')
              .sort((a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0))
              .slice(0, 500)
              .map(item => {
                const values = item.projections?.values ?? {}
                const model = values.modelSelection?.lastUsed ?? values.modelSelection?.next
                return {
                  session_id: item.sessionId,
                  cwd: typeof item.cwd === 'string' ? cleanText(item.cwd, 512) : undefined,
                  workspace_id: workspaceFromCwd(item.cwd),
                  updated_at: Number.isSafeInteger(item.updatedAt) ? item.updatedAt : undefined,
                  running: item.running === true,
                  agent_available: item.agentAvailable === true,
                  blank: item.blank === true,
                  origin: item.origin === 'subagent' ? 'subagent' : undefined,
                  parent_session_id: typeof item.parentSessionId === 'string' ? item.parentSessionId : undefined,
                  format_status: item.formatStatus === 'migration-required' ? 'migration-required' : item.formatStatus === 'current' ? 'current' : undefined,
                  title: typeof values.title === 'string' ? cleanText(values.title, 240) : undefined,
                  model: model && typeof model.provider === 'string' && typeof model.model === 'string'
                    ? { provider: cleanText(model.provider, 80), model: cleanText(model.model, 120) } : undefined,
                }
              })
            send(socket, { type: 'sessions', sessions })
          } catch {
            send(socket, { type: 'error', error: 'The dev DSH session list is unavailable.' })
          }
          socket.end()
          return
        }
        if (request?.type === 'adopt') {
          headerSeen = true
          try {
            if (!WORKSPACE_ID.test(request.workspaceId) || typeof request.sessionId !== 'string') throw new Error('Invalid adopt request.')
            const cwd = await visibleWorkspace(request.workspaceId)
            const childId = await adoptSession(request.sessionId, cwd, request.workspaceId)
            send(socket, { type: 'session', sessionId: childId })
          } catch (error) {
            send(socket, { type: 'error', error: cleanText(error?.message ?? 'Adoption failed.', 1800) })
          }
          socket.end()
          return
        }
        if (!request || request.type !== 'start' || !TASK_ID.test(request.taskId) || !WORKSPACE_ID.test(request.workspaceId) ||
            typeof request.prompt !== 'string' || !request.prompt.trim() || request.prompt.length > 32768) {
          socket.end(JSON.stringify({ type: 'error', error: 'Invalid RCM bridge request.' }) + '\n')
          return
        }
        headerSeen = true
        try {
          const cwd = await visibleWorkspace(request.workspaceId)
          let sessionId = typeof request.sessionId === 'string' ? request.sessionId : ''
          let resumed = false
          if (sessionId) {
            const known = sessions.get(sessionId)
            if (!known || known.workspaceId !== request.workspaceId) throw new Error('Unknown bridge session for this workspace.')
            const resolved = await ctx.sessionController.resolveAgent(sessionId)
            if (resolved.error) throw new Error(resolved.error.message)
            if (resolved.agent.session.header.cwd !== cwd) throw new Error('Bridge session changed working directory.')
            resumed = true
          } else {
            const created = await ctx.sessionController.create({ cwd })
            sessionId = created.sessionId
            sessions.set(sessionId, { sessionId, workspaceId: request.workspaceId, cwd })
            await saveSessions()
          }
          const resolved = await ctx.sessionController.resolveAgent(sessionId)
          if (resolved.error) throw new Error(resolved.error.message)
          const agent = resolved.agent
          const model = modelFor(config, request.model)
          if (!resumed) {
            if (model) await ctx.sessionController.selectModel({ sessionId, provider: model.provider, model: model.id })
            const presets = ctx.get('permissionPresets')
            if (presets && config.permissionPreset) presets.set(agent.session, config.permissionPreset)
            const approval = ctx.get('approval')
            if (approval) approval.setPolicy(agent, config.approvalPolicy ?? 'ask')
            await ctx.sessionController.rename({ sessionId, title: `RCM ${request.workspaceId} ${request.taskId}` })
          }
          const state = await ctx.sessionController.state({ sessionId }, AbortSignal.timeout(5000))
          if (state?.running || (state?.queue?.length ?? 0) > 0) throw new Error('The dev DSH session is already busy; choose an idle session.')
          consumer = {
            socket, sessionId, workspaceId: request.workspaceId, requestId: request.taskId,
            prompt: request.prompt, turn: undefined, startedTurn: undefined, messageId: undefined,
            toolNames: new Map(), finalReport: '', finished: false, lastApproval: 0,
          }
          consumers.set(sessionId, consumer)
          send(socket, { type: 'session', sessionId })
          send(socket, { type: 'progress', text: resumed ? 'Resumed the existing DSH session; submitting the RCM turn.' : 'Created a new DSH session; submitting the RCM turn.' })
          await ctx.sessionController.prompt({ requestId: request.taskId, sessionId, mode: 'queue', content: [{ type: 'text', text: request.prompt }] }, AbortSignal.timeout(10000))
          send(socket, { type: 'progress', text: 'DSH accepted the RCM prompt.' })
          return
        } catch (error) {
          if (consumer) fail(consumer, error?.message ?? 'The DSH bridge could not start the turn.')
          else socket.end(JSON.stringify({ type: 'error', error: cleanText(error?.message ?? 'The DSH bridge could not start the turn.', 1800) }) + '\n')
          return
        }
      }
      if (request.type === 'cancel') {
        cancelConsumer(consumer)
        send(socket, { type: 'cancelled' })
        consumer.finished = true
        consumers.delete(consumer.sessionId)
        socket.end()
      }
    })
    socket.on('close', () => {
      if (!headerSeen) return
      if (consumer && !consumer.finished) cancelConsumer(consumer)
      if (consumer) consumers.delete(consumer.sessionId)
    })
  }

  ctx.effect(() => {
    const server = createServer(socket => { void handle(socket) })
    void mkdir(path.dirname(socketPath), { recursive: true, mode: 0o700 }).then(() => new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(socketPath, () => { server.removeListener('error', reject); resolve() })
    })).catch(error => ctx.logger?.error?.(`${NAME}: socket startup failed: ${String(error)}`))
    const inserted = ctx.on('agent/inbox/inserted', onInserted)
    const claimed = ctx.on('agent/inbox/claimed', onClaimed)
    const events = ctx.on('session/event', onEvent)
    return () => {
      clearInterval(approvalTimer)
      try { inserted?.() } catch {}
      try { claimed?.() } catch {}
      try { events?.() } catch {}
      server.close()
      try { unlinkSync(socketPath) } catch {}
    }
  }, 'rcm-dev-agent-bridge: listener')
}
