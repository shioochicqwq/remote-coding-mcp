// RCM -> existing dev DSH Web handoff.
//
// This plugin runs inside the user's existing Harness. It never receives an
// owner Web token, an OAuth token, a model key, or a GitHub credential. The
// private socket is fronted by a root-owned systemd proxy whose peer socket is
// readable only by the RCM service group.
import { createServer } from 'node:net'
import { existsSync, readFileSync, unlinkSync } from 'node:fs'
import { mkdir, realpath, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'

const NAME = 'rcm-dev-agent-bridge'
const MAX_LINE = 1024 * 1024
const TASK_ID = /^agent_task_[a-f0-9]{24}$/
const WORKSPACE_ID = /^ws_[a-f0-9]{24}$/
/** Native DSH sessions use both bare UUIDs (legacy) and `session-<uuid>` identities. */
const NATIVE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/
const MAX_TOOL_NAME = 128
const MAX_SESSION_PAGE = 50
const MAX_SESSION_OFFSET = 100_000

export const name = NAME
export const inject = ['sessionController']

/** Strip control/bidi characters and common credential shapes from provider text. */
export function redactFailureText(value, max = 1000) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/\b(authorization)\s*[:=]\s*(?:Bearer\s+)?[^\s,;]+/gi, '$1=[redacted]')
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{6,}\b/g, '[redacted]')
    .replace(/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|secret)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]')
    .replace(/https?:\/\/[^/\s:@]+:[^/\s@]+@/g, 'https://[redacted]@')
    .slice(0, max)
}

function cleanText(value, max = 1000) {
  return redactFailureText(value, max)
}

/** Turn a DSH `turn/end` reason into bounded, redacted failure facts. */
export function turnFailure(reason) {
  const kind = typeof reason?.kind === 'string' ? reason.kind : 'unknown'
  if (kind === 'completed') return undefined
  if (kind === 'error') {
    const error = reason.error && typeof reason.error === 'object' ? reason.error : {}
    const code = typeof error.code === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(error.code) ? error.code : 'UNKNOWN_ERROR'
    const status = Number.isSafeInteger(error.status) && error.status >= 100 && error.status <= 599 ? error.status : undefined
    const message = cleanText(error.message || 'The DSH provider request failed.', 1000)
    const retryAfter = Number.isSafeInteger(error.providerRetryAfterMs) && error.providerRetryAfterMs >= 0
      ? ` (retry after ${error.providerRetryAfterMs} ms)` : ''
    return {
      code, status, message,
      failure: `DSH turn failed: ${code}${status === undefined ? '' : ` (HTTP ${status})`}: ${message}${retryAfter}`,
      exitCode: 1,
    }
  }
  const safeKind = /^[A-Za-z0-9_.:-]{1,80}$/.test(kind) ? kind : 'unknown'
  return {
    code: `TURN_${safeKind.toUpperCase()}`, message: `DSH turn ended with ${safeKind}.`,
    failure: `DSH turn ended with ${safeKind}.`, exitCode: kind === 'aborted' || kind === 'interrupted' ? null : 1,
  }
}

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

function messageText(message) {
  const content = message?.content
  if (!Array.isArray(content)) return ''
  return content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n').slice(0, 16000)
}

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,95}$/
const PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const PRESET_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const REASONING_EFFORT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/

const REMOTE_ERROR_CODES = new Map([
  ['session/model-unavailable', 'MODEL_UNAVAILABLE'],
  ['agent-preset/not-found', 'PRESET_UNAVAILABLE'],
  ['agent-preset/no-default', 'PRESET_UNAVAILABLE'],
  ['agent-preset/invalid', 'PRESET_INVALID'],
  ['agent-preset/locked', 'PRESET_LOCKED'],
])

function normalizeErrorCode(error, fallback) {
  const raw = typeof error?.code === 'string' ? error.code : ''
  if (!raw) return fallback
  const mapped = REMOTE_ERROR_CODES.get(raw)
  if (mapped) return mapped
  if (/^[A-Za-z0-9_.:-]{1,80}$/.test(raw)) return raw
  if (/^[A-Za-z0-9_.:/-]{1,80}$/.test(raw)) return raw.replace(/\//g, '_').toUpperCase()
  return fallback
}

function parseConfiguredModels(config) {
  const entries = []
  const seen = new Set()
  for (const raw of Array.isArray(config?.models) ? config.models : []) {
    let id = ''
    let provider
    if (typeof raw === 'string') {
      id = raw.trim()
    } else if (raw && typeof raw === 'object') {
      if (typeof raw.id === 'string') id = raw.id.trim()
      if (typeof raw.provider === 'string' && raw.provider.trim()) provider = raw.provider.trim()
    }
    if (!id || !MODEL_ID.test(id)) continue
    if (provider !== undefined && !PROVIDER_ID.test(provider)) continue
    const dedupeKey = `${provider ?? ''}\0${id}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    entries.push(provider === undefined ? { id } : { id, provider })
  }
  return entries
}

function parseConfiguredPresets(config) {
  const presets = []
  const seen = new Set()
  for (const raw of Array.isArray(config?.presets) ? config.presets : []) {
    const id = typeof raw === 'string' ? raw.trim() : (raw && typeof raw === 'object' && typeof raw.id === 'string' ? raw.id.trim() : '')
    if (!id || !PRESET_ID.test(id) || seen.has(id)) continue
    seen.add(id)
    presets.push(id)
  }
  return presets
}

async function readHostModelCatalog(ctx) {
  if (typeof ctx.sessionController?.modelCatalog !== 'function') {
    throw Object.assign(new Error('The DSH model catalog is unavailable on this host.'), {
      code: 'MODEL_CATALOG_UNAVAILABLE',
    })
  }
  let catalog
  try {
    catalog = await ctx.sessionController.modelCatalog()
  } catch (error) {
    throw Object.assign(new Error(`The DSH model catalog could not be read: ${cleanText(error?.message ?? error ?? 'unknown error', 400)}`), {
      code: 'MODEL_CATALOG_UNAVAILABLE',
    })
  }
  const entries = []
  for (const group of Array.isArray(catalog?.groups) ? catalog.groups : []) {
    if (typeof group?.id !== 'string' || !PROVIDER_ID.test(group.id)) continue
    for (const model of Array.isArray(group.models) ? group.models : []) {
      if (typeof model?.id !== 'string' || !MODEL_ID.test(model.id)) continue
      const efforts = Array.isArray(model.reasoning?.efforts)
        ? model.reasoning.efforts
          .map(effort => (typeof effort?.id === 'string' ? effort.id : ''))
          .filter(effortId => REASONING_EFFORT_ID.test(effortId))
        : []
      const defaultEffort = typeof model.reasoning?.defaultEffort === 'string' && efforts.includes(model.reasoning.defaultEffort)
        ? model.reasoning.defaultEffort
        : undefined
      entries.push({
        provider: group.id,
        model: model.id,
        canonical: `${group.id}/${model.id}`,
        ...(typeof model.name === 'string' && model.name ? { name: cleanText(model.name, 120) } : {}),
        ...(efforts.length > 0 ? { reasoning: { efforts, ...(defaultEffort === undefined ? {} : { defaultEffort }) } } : {}),
      })
    }
  }
  return entries
}

function matchAllowlistEntryInCatalog(liveEntries, entry) {
  if (entry.provider !== undefined) {
    const match = liveEntries.find(item => item.provider === entry.provider && item.model === entry.id)
    if (!match) {
      return {
        status: 'unavailable',
        reason: `Model "${entry.id}" on provider "${entry.provider}" is not available in the DSH model catalog.`,
      }
    }
    return { status: 'ok', entry: match }
  }
  const bareMatches = liveEntries.filter(item => item.model === entry.id)
  if (bareMatches.length === 1) return { status: 'ok', entry: bareMatches[0] }
  if (bareMatches.length > 1) {
    return { status: 'ambiguous', providers: [...new Set(bareMatches.map(item => item.provider))].sort() }
  }
  const slash = entry.id.indexOf('/')
  if (slash > 0) {
    const provider = entry.id.slice(0, slash)
    const modelId = entry.id.slice(slash + 1)
    const match = liveEntries.find(item => item.provider === provider && item.model === modelId)
    if (match) return { status: 'ok', entry: match }
  }
  return { status: 'unavailable', reason: `Model "${entry.id}" is not available in the DSH model catalog.` }
}

/**
 * Resolve one RCM-facing model ID (and optional native reasoning effort) against
 * BOTH the bridge's explicit allowlist (`config.models`) and the live DSH model
 * catalog (`sessionController.modelCatalog()`). Never falls back silently and
 * never expands authorization beyond `config.models`.
 */
export async function resolveModel(ctx, config, requested, reasoningEffort) {
  if (reasoningEffort !== undefined && (typeof reasoningEffort !== 'string' || !REASONING_EFFORT_ID.test(reasoningEffort))) {
    throw Object.assign(new Error('Invalid DSH reasoning effort.'), { code: 'REASONING_EFFORT_UNAVAILABLE' })
  }
  const allowed = parseConfiguredModels(config)
  const id = requested === undefined ? (typeof config?.defaultModel === 'string' ? config.defaultModel.trim() : undefined) : requested
  if (id === undefined || id === '') {
    if (reasoningEffort !== undefined) {
      throw Object.assign(new Error('Selecting a reasoning effort requires an explicit or default model.'), { code: 'MODEL_UNAVAILABLE' })
    }
    if (allowed.length > 0) {
      throw Object.assign(new Error('No default model is configured in the DSH bridge; specify an allowlisted model.'), { code: 'MODEL_UNAVAILABLE' })
    }
    return undefined
  }
  if (typeof id !== 'string' || !MODEL_ID.test(id)) {
    throw Object.assign(new Error('Invalid DSH model ID.'), { code: 'MODEL_UNAVAILABLE' })
  }
  if (allowed.length === 0) {
    throw Object.assign(new Error(`Model "${id}" is not allowed by the DSH bridge configuration.`), { code: 'MODEL_NOT_ALLOWED' })
  }

  const liveEntries = await readHostModelCatalog(ctx)
  const candidates = []
  for (const entry of allowed) {
    const canonicalPinned = entry.provider !== undefined ? `${entry.provider}/${entry.id}` : undefined
    if (entry.id === id || canonicalPinned === id) {
      candidates.push(entry)
      continue
    }
    if (entry.provider === undefined) {
      const matched = matchAllowlistEntryInCatalog(liveEntries, entry)
      if (matched.status === 'ok' && matched.entry.canonical === id) {
        candidates.push(entry)
      }
    }
  }
  if (candidates.length === 0) {
    throw Object.assign(new Error(`Model "${id}" is not allowed by the DSH bridge configuration.`), { code: 'MODEL_NOT_ALLOWED' })
  }
  if (candidates.length > 1) {
    const providers = [...new Set(candidates.map(entry => entry.provider).filter(Boolean))].sort().join(', ')
    throw Object.assign(new Error(`Model "${id}" matches multiple allowlisted DSH providers${providers ? ` (${providers})` : ''}; specify provider/model.`), {
      code: 'MODEL_AMBIGUOUS',
    })
  }

  const resolved = matchAllowlistEntryInCatalog(liveEntries, candidates[0])
  if (resolved.status === 'ambiguous') {
    throw Object.assign(new Error(`Model "${id}" is provided by multiple DSH providers (${resolved.providers.join(', ')}); configure a provider in cordis.yml.`), {
      code: 'MODEL_AMBIGUOUS',
    })
  }
  if (resolved.status !== 'ok') {
    throw Object.assign(new Error(resolved.reason), { code: 'MODEL_UNAVAILABLE' })
  }
  const live = resolved.entry
  if (reasoningEffort !== undefined) {
    const efforts = live.reasoning?.efforts ?? []
    if (efforts.length === 0) {
      throw Object.assign(new Error(`Model "${live.canonical}" does not support reasoning effort selection.`), {
        code: 'REASONING_EFFORT_UNAVAILABLE',
      })
    }
    if (!efforts.includes(reasoningEffort)) {
      throw Object.assign(new Error(`Model "${live.canonical}" does not support reasoning effort "${reasoningEffort}" (supported: ${efforts.join(', ')}).`), {
        code: 'REASONING_EFFORT_UNAVAILABLE',
      })
    }
  }
  return {
    id: live.model,
    provider: live.provider,
    canonical: live.canonical,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  }
}

/**
 * Resolve one optional agent preset for a new Session against BOTH the bridge's
 * explicit preset allowlist (`config.presets`) and the live DSH preset registry.
 * Omitting a preset when no defaultPreset is configured keeps DSH's profile default.
 */
export async function resolvePreset(ctx, config, requestedPreset) {
  const allowed = parseConfiguredPresets(config)
  const wanted = requestedPreset === undefined
    ? (typeof config?.defaultPreset === 'string' && config.defaultPreset.trim() ? config.defaultPreset.trim() : undefined)
    : requestedPreset
  if (wanted === undefined) return undefined
  if (typeof wanted !== 'string' || !PRESET_ID.test(wanted)) {
    throw Object.assign(new Error('Invalid DSH agent preset ID.'), { code: 'PRESET_INVALID' })
  }
  if (allowed.length === 0 || !allowed.includes(wanted)) {
    throw Object.assign(new Error(`Agent preset "${wanted}" is not allowed by the DSH bridge configuration.`), {
      code: 'PRESET_NOT_ALLOWED',
    })
  }
  const registry = ctx.get?.('agentPresets')
  if (!registry || typeof registry.list !== 'function') {
    throw Object.assign(new Error('The DSH agent preset registry is unavailable on this host.'), {
      code: 'PRESET_UNAVAILABLE',
    })
  }
  let rows
  try {
    rows = await registry.list()
  } catch (error) {
    throw Object.assign(new Error(`The DSH agent preset registry could not be read: ${cleanText(error?.message ?? error ?? 'unknown error', 400)}`), {
      code: 'PRESET_UNAVAILABLE',
    })
  }
  const match = Array.isArray(rows) ? rows.find(item => item?.id === wanted) : undefined
  if (!match) {
    throw Object.assign(new Error(`Agent preset "${wanted}" is not available in this DSH profile.`), {
      code: 'PRESET_UNAVAILABLE',
    })
  }
  if (match.broken) {
    throw Object.assign(new Error(`Agent preset "${wanted}" is broken in this DSH profile: ${cleanText(match.broken, 240)}`), {
      code: 'PRESET_UNAVAILABLE',
    })
  }
  return wanted
}

/**
 * Compute the live authorized model & preset catalog (allowlist intersected with
 * the host DSH modelCatalog and agentPresets registry).
 */
export async function buildBridgeCatalog(ctx, config) {
  const allowedModels = parseConfiguredModels(config)
  const liveEntries = await readHostModelCatalog(ctx)
  const idCounts = new Map()
  for (const entry of allowedModels) {
    idCounts.set(entry.id, (idCounts.get(entry.id) ?? 0) + 1)
  }
  const models = []
  const seenCanonical = new Set()
  for (const entry of allowedModels) {
    const matched = matchAllowlistEntryInCatalog(liveEntries, entry)
    if (matched.status !== 'ok') continue
    const live = matched.entry
    if (seenCanonical.has(live.canonical)) continue
    seenCanonical.add(live.canonical)
    const exposedId = (idCounts.get(entry.id) ?? 0) > 1 ? live.canonical : entry.id
    models.push({
      id: exposedId,
      canonical: live.canonical,
      provider: live.provider,
      model: live.model,
      ...(live.name === undefined ? {} : { name: live.name }),
      ...(live.reasoning === undefined ? {} : {
        reasoning_efforts: [...live.reasoning.efforts],
        ...(live.reasoning.defaultEffort === undefined ? {} : { default_reasoning_effort: live.reasoning.defaultEffort }),
      }),
    })
  }
  let defaultModel = null
  let defaultCanonical = null
  if (typeof config?.defaultModel === 'string' && config.defaultModel.trim()) {
    try {
      const resolvedDefault = await resolveModel(ctx, config, config.defaultModel.trim())
      if (resolvedDefault) {
        const listed = models.find(item => item.canonical === resolvedDefault.canonical)
        defaultModel = listed?.id ?? resolvedDefault.canonical
        defaultCanonical = resolvedDefault.canonical
      }
    } catch {}
  }

  const allowedPresets = parseConfiguredPresets(config)
  const presets = []
  let hostDefaultPreset = null
  const registry = ctx.get?.('agentPresets')
  if (registry && typeof registry.list === 'function') {
    try {
      const rows = await registry.list()
      const defaultId = typeof registry.defaultId === 'string' ? registry.defaultId : undefined
      if (defaultId && PRESET_ID.test(defaultId)) hostDefaultPreset = defaultId
      const byId = new Map((Array.isArray(rows) ? rows : []).filter(row => row && typeof row.id === 'string' && !row.broken).map(row => [row.id, row]))
      for (const id of allowedPresets) {
        const row = byId.get(id)
        if (!row) continue
        presets.push({
          id,
          ...(typeof row.name === 'string' && row.name ? { name: cleanText(row.name, 120) } : {}),
          ...(typeof row.description === 'string' && row.description ? { description: cleanText(row.description, 240) } : {}),
          is_default: id === hostDefaultPreset,
        })
      }
    } catch {}
  }
  const configuredDefaultPreset = typeof config?.defaultPreset === 'string' && config.defaultPreset.trim() ? config.defaultPreset.trim() : undefined
  const defaultPreset = configuredDefaultPreset && presets.some(preset => preset.id === configuredDefaultPreset)
    ? configuredDefaultPreset
    : null
  return {
    models,
    default_model: defaultModel,
    default_canonical: defaultCanonical,
    presets,
    default_preset: defaultPreset,
    host_default_preset: hostDefaultPreset,
  }
}

function temporaryCwd(cwd) {
  if (typeof cwd !== 'string') return false
  const normalized = cwd.replace(/\\/g, '/').replace(/\/+$/, '')
  return normalized === '/tmp' || normalized.startsWith('/tmp/') || normalized === '/var/tmp' ||
    normalized.startsWith('/var/tmp/') || normalized === '/dev/shm' || normalized.startsWith('/dev/shm/')
}

function boundedInteger(value, fallback, max, min = 0) {
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback
}

function bindingOf(entry) {
  return entry?.binding === 'workspace' || entry?.binding === 'native'
    ? entry.binding
    : (typeof entry?.workspaceId === 'string' ? 'workspace' : 'native')
}

/** Keep valid native and workspace bindings across a bridge restart. */
export function parseSessionState(value) {
  const result = []
  if (!Array.isArray(value)) return result
  for (const entry of value) {
    if (!entry || typeof entry.sessionId !== 'string' || !NATIVE_SESSION_ID.test(entry.sessionId) ||
        typeof entry.cwd !== 'string') continue
    const binding = bindingOf(entry)
    const workspaceId = entry.workspaceId
    if (workspaceId !== undefined && !WORKSPACE_ID.test(workspaceId)) continue
    if (binding === 'workspace' && workspaceId === undefined) continue
    const originalCwd = typeof entry.originalCwd === 'string' ? entry.originalCwd : undefined
    result.push({ sessionId: entry.sessionId, binding,
      ...(workspaceId === undefined ? {} : { workspaceId }), cwd: entry.cwd,
      ...(originalCwd === undefined ? {} : { originalCwd }) })
  }
  return result
}

/** Only a running turn, a queued user prompt, or pending owner input makes a Session busy. */
export function sessionBusy(state) {
  const queuedUserMessages = Array.isArray(state?.queue)
    ? state.queue.filter(item => item?.placement === 'queued').length : 0
  const pendingInput = Array.isArray(state?.pendingInput) ? state.pendingInput : []
  return { busy: state?.running === true || queuedUserMessages > 0 || pendingInput.length > 0,
    running: state?.running === true, queuedUserMessages, pendingInput }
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
      for (const entry of parseSessionState(JSON.parse(readFileSync(statePath, 'utf8')))) {
        sessions.set(entry.sessionId, entry)
      }
    }
  } catch (error) {
    ctx.logger?.warn?.(`${NAME}: ignored invalid session state: ${cleanText(error, 500)}`)
  }

  const visibleWorkspace = async workspaceId => {
    if (!WORKSPACE_ID.test(workspaceId)) throw new Error('Invalid workspace ID.')
    const expected = path.join(visibleRoot, workspaceId, 'checkout')
    const parent = path.dirname(expected)
    if (await realpath(parent) !== parent) throw new Error('Unsafe workspace parent.')
    if (await realpath(expected) !== expected) throw new Error('Workspace checkout is not canonical.')
    return expected
  }

  const workspaceFromCwd = cwd => {
    if (typeof cwd !== 'string') return undefined
    const relative = path.relative(visibleRoot, cwd)
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return undefined
    const match = /^(ws_[a-f0-9]{24})\/checkout(?:\/|$)/.exec(relative)
    return match?.[1]
  }

  const currentDirectory = agent => {
    const workingDirectory = ctx.get('workingDirectory')
    try { return workingDirectory?.get?.(agent.session) ?? agent.session?.header?.cwd } catch { return agent.session?.header?.cwd }
  }

  const isSubagent = agent => agent.session?.header?.origin === 'subagent' ||
    (typeof agent.session?.header?.delegationDepth === 'number' && agent.session.header.delegationDepth > 0)

  const isBlank = agent => {
    const query = ctx.get('sessionQuery')
    try {
      const metadata = query?.getListMetadata?.(agent.session)
      if (typeof metadata?.blank === 'boolean') return metadata.blank
    } catch {}
    try {
      return !(agent.session?.snapshotEvents?.() ?? []).some(event => event.type === 'turn/start')
    } catch { return false }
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

  const fail = (consumer, message, code = 'BRIDGE_ERROR', status) => {
    if (consumer.finished) return
    finish(consumer, { exitCode: null, failure: cleanText(message, 1800), failureCode: code,
      ...(status === undefined ? {} : { failureStatus: status }) })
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
        fail(consumer, 'DSH ended the turn before the RCM prompt was claimed.', 'TURN_NOT_CLAIMED')
        return
      }
      const failure = turnFailure(event.data?.reason)
      if (failure === undefined) finish(consumer, { exitCode: 0, finalReport: consumer.finalReport })
      else {
        if (failure.message) {
          notify(consumer, { type: 'failure', code: failure.code, ...(failure.status === undefined ? {} : { status: failure.status }),
            message: failure.message })
        }
        finish(consumer, { exitCode: failure.exitCode, failure: failure.failure, failureCode: failure.code,
          ...(failure.status === undefined ? {} : { failureStatus: failure.status }) })
      }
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

  const nativeMetadata = async sessionId => {
    try {
      const projections = await ctx.sessionController.projections({ sessionId }, AbortSignal.timeout(5000))
      const values = projections?.values ?? {}
      const selection = values.modelSelection?.lastUsed ?? values.modelSelection?.next
      const model = selection && typeof selection.provider === 'string' && typeof selection.model === 'string'
        ? {
          provider: cleanText(selection.provider, 80),
          model: cleanText(selection.model, 120),
          ...(typeof selection.reasoningEffort === 'string' && selection.reasoningEffort
            ? { reasoningEffort: cleanText(selection.reasoningEffort, 32) } : {}),
        } : undefined
      const raw = values.permissions && typeof values.permissions === 'object' ? values.permissions : undefined
      const preset = raw && typeof raw.currentValue === 'string' ? raw.currentValue
        : raw && typeof raw.preset === 'string' ? raw.preset : undefined
      const permissions = preset === undefined ? undefined : { preset: cleanText(preset, 80) }
      const agentPreset = typeof values.agentPreset === 'string' && values.agentPreset
        ? cleanText(values.agentPreset, 64) : undefined
      return {
        ...(model === undefined ? {} : { model }),
        ...(permissions === undefined ? {} : { permissions }),
        ...(agentPreset === undefined ? {} : { agentPreset }),
      }
    } catch { return {} }
  }

  const cleanupOrphanSession = async (sessionId, hadBinding) => {
    if (hadBinding) {
      sessions.delete(sessionId)
      try { await saveSessions() } catch {}
    }
    const workspaceController = ctx.get('workspaceController')
    if (workspaceController && typeof workspaceController.archiveSession === 'function') {
      try { await workspaceController.archiveSession({ sessionId }) } catch {}
    }
  }

  const sendCatalog = async socket => {
    try {
      const catalog = await buildBridgeCatalog(ctx, config)
      send(socket, { type: 'catalog', ...catalog })
    } catch (error) {
      const code = normalizeErrorCode(error, 'CATALOG_FAILED')
      send(socket, { type: 'error', code,
        error: `The dev DSH catalog lookup failed: ${cleanText(error?.message ?? error ?? 'unknown error', 700)}` })
    }
    socket.end()
  }

  const listSessions = async (request, socket) => {
    const limit = boundedInteger(request.limit, 20, MAX_SESSION_PAGE, 1)
    const offset = boundedInteger(request.offset, 0, MAX_SESSION_OFFSET)
    try {
      const listed = await ctx.sessionController.list({}, AbortSignal.timeout(15_000))
      const mapped = (Array.isArray(listed?.items) ? listed.items : [])
        .filter(item => item && typeof item.sessionId === 'string' && NATIVE_SESSION_ID.test(item.sessionId))
        .map(item => {
          const values = item.projections?.values ?? {}
          const model = values.modelSelection?.lastUsed ?? values.modelSelection?.next
          const originalCwd = typeof item.cwd === 'string' ? cleanText(item.cwd, 512) : undefined
          const cwd = typeof values.workingDirectory === 'string' ? cleanText(values.workingDirectory, 512) : originalCwd
          const permissions = values.permissions && typeof values.permissions === 'object' ? values.permissions : undefined
          const permissionPreset = permissions && typeof permissions.currentValue === 'string'
            ? permissions.currentValue : permissions && typeof permissions.preset === 'string' ? permissions.preset : undefined
          const agentPreset = typeof values.agentPreset === 'string' && values.agentPreset ? cleanText(values.agentPreset, 64) : undefined
          return {
            session_id: item.sessionId,
            cwd,
            original_cwd: originalCwd,
            cwd_changed: cwd !== undefined && originalCwd !== undefined && cwd !== originalCwd,
            workspace_id: workspaceFromCwd(cwd),
            updated_at: Number.isSafeInteger(item.updatedAt) ? item.updatedAt : undefined,
            running: item.running === true,
            agent_available: item.agentAvailable === true,
            blank: item.blank === true,
            origin: item.origin === 'subagent' ? 'subagent' : undefined,
            parent_session_id: typeof item.parentSessionId === 'string' ? cleanText(item.parentSessionId, 128) : undefined,
            format_status: item.formatStatus === 'migration-required' ? 'migration-required' : item.formatStatus === 'current' ? 'current' : undefined,
            permission_preset: permissionPreset === undefined ? undefined : cleanText(permissionPreset, 80),
            ...(agentPreset === undefined ? {} : { agent_preset: agentPreset }),
            title: typeof values.title === 'string' ? cleanText(values.title, 240) : undefined,
            model: model && typeof model.provider === 'string' && typeof model.model === 'string'
              ? {
                provider: cleanText(model.provider, 80),
                model: cleanText(model.model, 120),
                ...(typeof model.reasoningEffort === 'string' && model.reasoningEffort
                  ? { reasoning_effort: cleanText(model.reasoningEffort, 32) } : {}),
              } : undefined,
          }
        })
        .filter(item => request.includeSubagent === true || item.origin !== 'subagent')
        .filter(item => request.includeBlank === true || item.blank !== true)
        .filter(item => request.includeTemporary === true || !temporaryCwd(item.cwd))
        .sort((a, b) => Number(b.updated_at ?? 0) - Number(a.updated_at ?? 0))
      const page = mapped.slice(offset, offset + limit)
      const detailed = await Promise.all(page.map(async item => {
        if (item.agent_available !== true) return item
        try {
          const state = await ctx.sessionController.state({ sessionId: item.session_id }, AbortSignal.timeout(5000))
          const busy = sessionBusy(state)
          return { ...item, running: busy.running, busy: busy.busy,
            queued_user_messages: busy.queuedUserMessages, pending_input: busy.pendingInput }
        } catch { return item }
      }))
      send(socket, { type: 'sessions', paged: true, total: mapped.length, offset, limit,
        count: detailed.length, next_offset: offset + detailed.length < mapped.length ? offset + detailed.length : null,
        sessions: detailed })
    } catch (error) {
      const code = error?.name === 'TimeoutError' ? 'LIST_TIMEOUT' : normalizeErrorCode(error, 'LIST_FAILED')
      send(socket, { type: 'error', code,
        error: `The dev DSH session list failed: ${cleanText(error?.message ?? error ?? 'unknown error', 700)}` })
    }
    socket.end()
  }

  const adoptSession = async (request, socket) => {
    const nativeSessionId = request?.sessionId
    const migrateCwd = request?.migrateCwd === true
    const workspaceId = request?.workspaceId
    if (!request || typeof nativeSessionId !== 'string' || !NATIVE_SESSION_ID.test(nativeSessionId) ||
        (workspaceId !== undefined && !WORKSPACE_ID.test(workspaceId)) || (migrateCwd && workspaceId === undefined)) {
      send(socket, { type: 'error', code: 'INVALID_ADOPT_REQUEST', error: 'Invalid session binding request.' })
      socket.end()
      return
    }
    try {
      const resolved = await ctx.sessionController.resolveAgent(nativeSessionId)
      if (resolved.error) throw new Error(resolved.error.message)
      const agent = resolved.agent
      if (isSubagent(agent)) throw new Error('Subagent sessions cannot be bound to an RCM client.')
      if (isBlank(agent)) throw new Error('Blank DSH sessions cannot be bound; start a new Agent session instead.')
      const state = await ctx.sessionController.state({ sessionId: nativeSessionId }, AbortSignal.timeout(5000))
      const busy = sessionBusy(state)
      if (busy.busy) {
        throw Object.assign(new Error(`The dev DSH session is busy (running=${busy.running}, queued_user_messages=${busy.queuedUserMessages}, pending_input=${busy.pendingInput.join(',') || 'none'}).`), { code: 'SESSION_BUSY' })
      }
      const known = sessions.get(nativeSessionId)
      const requestedBinding = migrateCwd ? 'workspace' : 'native'
      if (known) {
        const knownBinding = bindingOf(known)
        if (knownBinding !== requestedBinding || (known.workspaceId ?? undefined) !== (workspaceId ?? undefined)) {
          throw new Error('That native DSH session is already bound with different RCM semantics; unbind it before rebinding.')
        }
      }
      const originalCwd = agent.session?.header?.cwd || currentDirectory(agent)
      let cwd = currentDirectory(agent)
      if (migrateCwd) {
        const target = await visibleWorkspace(workspaceId)
        const sourceWorkspace = workspaceFromCwd(cwd) ?? workspaceFromCwd(originalCwd)
        if (sourceWorkspace && sourceWorkspace !== workspaceId) {
          throw new Error('That native DSH session already belongs to a different RCM workspace.')
        }
        const workingDirectory = ctx.get('workingDirectory')
        if (!workingDirectory?.set) throw new Error('The DSH working-directory service is unavailable; explicit cwd migration cannot be performed.')
        const bound = await workingDirectory.set(agent, target, AbortSignal.timeout(10_000))
        if (bound !== target) throw new Error('DSH did not bind the session to the requested workspace.')
        cwd = target
      }
      const metadata = await nativeMetadata(nativeSessionId)
      const binding = migrateCwd ? 'workspace' : 'native'
      sessions.set(nativeSessionId, { sessionId: nativeSessionId, binding,
        ...(workspaceId === undefined ? {} : { workspaceId }), cwd, originalCwd })
      await saveSessions()
      send(socket, { type: 'session', sessionId: nativeSessionId, adopted: true, binding, cwd, originalCwd,
        migrated: migrateCwd, ...(metadata.model === undefined ? {} : { model: metadata.model }),
        ...(metadata.permissions === undefined ? {} : { permissions: metadata.permissions }),
        ...(metadata.agentPreset === undefined ? {} : { agentPreset: metadata.agentPreset }) })
    } catch (error) {
      const code = normalizeErrorCode(error, 'ADOPT_FAILED')
      send(socket, { type: 'error', code, error: cleanText(error?.message ?? 'Session binding failed.', 1800) })
    }
    socket.end()
  }

  const releaseSession = async (request, socket) => {
    const nativeSessionId = request?.sessionId
    const restoreCwd = request?.restoreCwd === true
    if (!request || typeof nativeSessionId !== 'string' || !NATIVE_SESSION_ID.test(nativeSessionId)) {
      send(socket, { type: 'error', code: 'INVALID_RELEASE_REQUEST', error: 'Invalid session unbind request.' })
      socket.end()
      return
    }
    try {
      const known = sessions.get(nativeSessionId)
      if (!known) throw new Error('That native DSH session is not bound by this bridge.')
      const resolved = await ctx.sessionController.resolveAgent(nativeSessionId)
      if (resolved.error) throw new Error(resolved.error.message)
      const agent = resolved.agent
      const state = await ctx.sessionController.state({ sessionId: nativeSessionId }, AbortSignal.timeout(5000))
      const busy = sessionBusy(state)
      if (busy.busy) {
        throw Object.assign(new Error(`The dev DSH session is busy (running=${busy.running}, queued_user_messages=${busy.queuedUserMessages}, pending_input=${busy.pendingInput.join(',') || 'none'}).`), { code: 'SESSION_BUSY' })
      }
      let cwd = currentDirectory(agent)
      const originalCwd = typeof agent.session?.header?.cwd === 'string' ? agent.session.header.cwd
        : (typeof known.originalCwd === 'string' ? known.originalCwd : cwd)
      let restored = false
      let externalChange = false
      if (restoreCwd && bindingOf(known) === 'workspace' && cwd !== originalCwd) {
        if (cwd === known.cwd) {
          const workingDirectory = ctx.get('workingDirectory')
          if (!workingDirectory?.set) throw new Error('The DSH working-directory service is unavailable; the RCM binding was left intact.')
          cwd = await workingDirectory.set(agent, originalCwd, AbortSignal.timeout(10_000))
          if (cwd !== originalCwd) throw new Error('DSH did not restore the original working directory; the RCM binding was left intact.')
          restored = true
        } else {
          externalChange = true
        }
      }
      sessions.delete(nativeSessionId)
      await saveSessions()
      send(socket, { type: 'released', sessionId: nativeSessionId, restored, cwd, originalCwd, externalChange })
    } catch (error) {
      const code = normalizeErrorCode(error, 'RELEASE_FAILED')
      send(socket, { type: 'error', code, error: cleanText(error?.message ?? 'Session unbind failed.', 1800) })
    }
    socket.end()
  }

  const handle = async (socket) => {
    let consumer
    let headerSeen = false
    lineReader(socket, async request => {
      if (!consumer) {
        if (request?.type === 'catalog') {
          headerSeen = true
          await sendCatalog(socket)
          return
        }
        if (request?.type === 'list') {
          headerSeen = true
          await listSessions(request, socket)
          return
        }
        if (request?.type === 'adopt') {
          headerSeen = true
          await adoptSession(request, socket)
          return
        }
        if (request?.type === 'release') {
          headerSeen = true
          await releaseSession(request, socket)
          return
        }
        if (!request || request.type !== 'start' || !TASK_ID.test(request.taskId) ||
            typeof request.prompt !== 'string' || !request.prompt.trim() || request.prompt.length > 32768 ||
            (request.sessionId === undefined && !WORKSPACE_ID.test(request.workspaceId)) ||
            (request.workspaceId !== undefined && !WORKSPACE_ID.test(request.workspaceId))) {
          socket.end(JSON.stringify({ type: 'error', code: 'INVALID_REQUEST', error: 'Invalid RCM bridge request.' }) + '\n')
          return
        }
        headerSeen = true
        let createdNewSessionId
        let savedNewBinding = false
        try {
          let sessionId = typeof request.sessionId === 'string' ? request.sessionId : ''
          let resumed = false
          let agent
          let binding = 'workspace'
          let boundCwd
          let selectedModel
          let selectedPreset
          let effectivePreset
          if (sessionId) {
            if (request.agentPreset !== undefined || request.reasoningEffort !== undefined) {
              throw Object.assign(new Error('Cannot change agent preset or reasoning effort when continuing an existing session.'), {
                code: 'INVALID_REQUEST',
              })
            }
            if (!NATIVE_SESSION_ID.test(sessionId)) throw new Error('Invalid native DSH session ID.')
            const known = sessions.get(sessionId)
            if (!known) throw new Error('Unknown native session binding; call agent_adopt first.')
            binding = bindingOf(known)
            const resolved = await ctx.sessionController.resolveAgent(sessionId)
            if (resolved.error) throw new Error(resolved.error.message)
            agent = resolved.agent
            if (binding === 'workspace') {
              if (!WORKSPACE_ID.test(request.workspaceId) || known.workspaceId !== request.workspaceId) {
                throw new Error('Workspace-bound native session does not match this RCM workspace.')
              }
              const cwd = await visibleWorkspace(request.workspaceId)
              if (currentDirectory(agent) !== cwd) {
                throw new Error('Native session working directory changed; unbind/rebind it or restore the original cwd before continuing.')
              }
              boundCwd = cwd
            } else {
              boundCwd = currentDirectory(agent)
            }
            resumed = true
          } else {
            const cwd = await visibleWorkspace(request.workspaceId)
            selectedModel = await resolveModel(ctx, config, request.model, request.reasoningEffort)
            selectedPreset = await resolvePreset(ctx, config, request.agentPreset)
            const createRequest = selectedPreset === undefined ? { cwd } : { cwd, agentPreset: selectedPreset }
            const created = await ctx.sessionController.create(createRequest)
            sessionId = created.sessionId
            if (!NATIVE_SESSION_ID.test(sessionId)) throw new Error('DSH returned an invalid native session ID.')
            createdNewSessionId = sessionId
            if (selectedPreset !== undefined && typeof created.agentPreset === 'string' && created.agentPreset !== selectedPreset) {
              throw Object.assign(new Error(`DSH created session with preset "${created.agentPreset}" instead of requested "${selectedPreset}".`), {
                code: 'PRESET_MISMATCH',
              })
            }
            effectivePreset = typeof created.agentPreset === 'string' ? created.agentPreset : selectedPreset
            const resolved = await ctx.sessionController.resolveAgent(sessionId)
            if (resolved.error) throw new Error(resolved.error.message)
            agent = resolved.agent
            binding = 'workspace'
            boundCwd = cwd
          }
          if (!resumed) {
            if (selectedModel) {
              const selectionRequest = {
                sessionId,
                provider: selectedModel.provider,
                model: selectedModel.id,
                ...(selectedModel.reasoningEffort === undefined ? {} : { reasoningEffort: selectedModel.reasoningEffort }),
              }
              const selectionResult = await ctx.sessionController.selectModel(selectionRequest)
              const confirmed = selectionResult?.selected
              if (confirmed && (confirmed.provider !== selectedModel.provider || confirmed.model !== selectedModel.id ||
                  (selectedModel.reasoningEffort !== undefined && confirmed.reasoningEffort !== selectedModel.reasoningEffort))) {
                throw Object.assign(new Error('DSH did not confirm the requested model selection.'), { code: 'MODEL_MISMATCH' })
              }
            }
            const presets = ctx.get('permissionPresets')
            if (presets && config.permissionPreset) presets.set(agent.session, config.permissionPreset)
            const approval = ctx.get('approval')
            if (approval) approval.setPolicy(agent, config.approvalPolicy ?? 'ask')
            await ctx.sessionController.rename({ sessionId, title: `RCM ${request.workspaceId} ${request.taskId}` })
          }
          const state = await ctx.sessionController.state({ sessionId }, AbortSignal.timeout(5000))
          const busy = sessionBusy(state)
          if (busy.busy) {
            throw Object.assign(new Error(`The dev DSH session is busy (running=${busy.running}, queued_user_messages=${busy.queuedUserMessages}, pending_input=${busy.pendingInput.join(',') || 'none'}).`), { code: 'SESSION_BUSY' })
          }
          if (!resumed) {
            sessions.set(sessionId, { sessionId, binding: 'workspace', workspaceId: request.workspaceId,
              cwd: boundCwd, originalCwd: boundCwd })
            await saveSessions()
            savedNewBinding = true
          }
          consumer = {
            socket, sessionId, binding, cwd: boundCwd, workspaceId: request.workspaceId, requestId: request.taskId,
            prompt: request.prompt, turn: undefined, startedTurn: undefined, messageId: undefined,
            toolNames: new Map(), finalReport: '', finished: false, lastApproval: 0,
          }
          consumers.set(sessionId, consumer)
          send(socket, {
            type: 'session',
            sessionId,
            binding,
            cwd: boundCwd,
            ...(effectivePreset === undefined ? {} : { agentPreset: effectivePreset }),
          })
          send(socket, { type: 'progress', text: resumed ? 'Resumed the existing DSH session; submitting the RCM turn.' : 'Created a new DSH session; submitting the RCM turn.' })
          await ctx.sessionController.prompt({ requestId: request.taskId, sessionId, mode: 'queue', content: [{ type: 'text', text: request.prompt }] }, AbortSignal.timeout(10000))
          send(socket, { type: 'progress', text: 'DSH accepted the RCM prompt.' })
          return
        } catch (error) {
          if (createdNewSessionId && (!consumer || consumer.turn === undefined)) {
            await cleanupOrphanSession(createdNewSessionId, savedNewBinding)
          }
          const code = normalizeErrorCode(error, 'START_FAILED')
          if (consumer) fail(consumer, error?.message ?? 'The DSH bridge could not start the turn.', code)
          else socket.end(JSON.stringify({ type: 'error', code,
            error: cleanText(error?.message ?? 'The DSH bridge could not start the turn.', 1800) }) + '\n')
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
    })).catch(error => ctx.logger?.error?.(`${NAME}: socket startup failed: ${cleanText(error, 500)}`))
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
