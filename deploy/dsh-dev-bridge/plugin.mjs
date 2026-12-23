// RCM -> existing dev DSH Web handoff.
//
// This plugin runs inside the user's existing Harness. It never receives an
// owner Web token, an OAuth token, a model key, or a GitHub credential. The
// private socket is fronted by a root-owned systemd proxy whose peer socket is
// readable only by the RCM service group.
import { createServer } from 'node:net'
import { existsSync, readFileSync, unlinkSync } from 'node:fs'
import { mkdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

const NAME = 'rcm-dev-agent-bridge'
const MAX_LINE = 1024 * 1024
const TASK_ID = /^agent_task_[a-f0-9]{24}$/
const WORKSPACE_ID = /^ws_[a-f0-9]{24}$/
/** Native DSH sessions use both bare UUIDs (legacy) and `session-<uuid>` identities. */
const NATIVE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/
const MAX_TOOL_NAME = 128
const MAX_SESSION_PAGE = 50
const MAX_SESSION_META = 50
const MAX_SESSION_OFFSET = 100_000
const MAX_HISTORY_PAGE = 20
const MAX_HISTORY_MESSAGE_CHARS = 8192
const MAX_HISTORY_OFFSET = 100_000_000
const MESSAGE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const MAX_SESSION_READ_FILE_BYTES = 4 * 1024 * 1024
const MAX_SESSION_READ_BYTES = 64 * 1024
const MAX_SESSION_READ_LINES = 500

export const name = NAME
export const inject = ['sessionController']

/**
 * Strip control/bidi characters and common credential shapes without truncating.
 * Keep the patterns in sync with RCM's `sanitizeDevText` so its second pass is
 * length-preserving and continuation offsets stay stable.
 */
export function sanitizeHistoryText(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/\b(authorization)\s*[:=]\s*(?:Bearer\s+)?[^\s,;]+/gi, '$1=[redacted]')
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{6,}\b/g, '[redacted]')
    .replace(/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|secret)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]')
    .replace(/https?:\/\/[^/\s:@]+:[^/\s@]+@/g, 'https://[redacted]@')
}

/** Strip control/bidi characters and common credential shapes from provider text. */
export function redactFailureText(value, max = 1000) {
  return sanitizeHistoryText(value).slice(0, max)
}

function cleanText(value, max = 1000) {
  return redactFailureText(value, max)
}

const RCM_TITLE_PREFIX = 'rcm_'
const RCM_TITLE_MAX_BYTES = 80
const RCM_TITLE_BODY_BYTES = RCM_TITLE_MAX_BYTES - Buffer.byteLength(RCM_TITLE_PREFIX, 'utf8')

/** Keep a title within DSH's configured title byte budget without splitting a code point. */
function truncateTitleBytes(value, maxBytes) {
  let result = ''
  for (const character of String(value ?? '')) {
    if (Buffer.byteLength(result + character, 'utf8') > maxBytes) break
    result += character
  }
  return result.trimEnd()
}

/**
 * Turn a model/task sentence into one readable RCM title body. Native DSH
 * title providers still own the wording; this only removes host identifiers
 * and enforces the title budget shared with the prefix.
 */
export function readableRcmTitle(value) {
  const cleaned = cleanText(value, 240)
    .replace(/\b(?:ws|agent_task|agent_session|session)_[A-Za-z0-9_-]+\b/gi, ' ')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, ' ')
    .replace(/[`*_#>]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(new RegExp(`^${RCM_TITLE_PREFIX}`, 'i'), '')
    .replace(/^RCM(?:\s+|$)/i, '')
  const bytes = Buffer.from(cleaned, 'utf8')
  const body = bytes.length <= RCM_TITLE_BODY_BYTES
    ? cleaned
    : truncateTitleBytes(cleaned, RCM_TITLE_BODY_BYTES)
  return body.replace(/[。.;；,，:：!?！？]+$/u, '').trim()
}

/** A readable pre-title derived from the RCM workspace task, never an internal ID. */
function readableTitleHint(value) {
  const firstClause = cleanText(value, 240).split(/[。.;；]\s*/u)[0] ?? ''
  return readableRcmTitle(firstClause)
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

function effectiveSessionCwd(item) {
  const values = item?.projections?.values ?? {}
  return typeof values.workingDirectory === 'string' ? values.workingDirectory : item?.cwd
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

/**
 * Only a running turn or a queued user prompt makes a Session busy. DSH keeps
 * an answered or timed-out owner-input request in its remote-event gateway
 * until that request settles, so `pendingInput` alone is not a blocking fact:
 * an `idle` Agent has no turn that could be waiting on it. Report pending input
 * only while the turn is running; otherwise a stale gateway entry makes an idle
 * Session look busy forever.
 */
export function sessionBusy(state) {
  const queuedUserMessages = Array.isArray(state?.queue)
    ? state.queue.filter(item => item?.placement === 'queued').length : 0
  const running = state?.running === true
  const pendingInput = running && Array.isArray(state?.pendingInput) ? state.pendingInput : []
  return { busy: running || queuedUserMessages > 0, running, queuedUserMessages, pendingInput }
}

function modelRoute(value) {
  if (!value || typeof value !== 'object') return undefined
  if (typeof value.provider !== 'string' || !value.provider || typeof value.model !== 'string' || !value.model) return undefined
  return {
    provider: cleanText(value.provider, 80),
    model: cleanText(value.model, 120),
    ...(typeof value.reasoningEffort === 'string' && value.reasoningEffort
      ? { reasoning_effort: cleanText(value.reasoningEffort, 32) } : {}),
  }
}

function sameModelRoute(left, right) {
  return Boolean(left && right && left.provider === right.provider && left.model === right.model)
}

function unknownModelState(extra = {}) {
  return {
    current: null,
    current_source: 'unknown',
    last_used: null,
    source: 'unknown',
    freshness: 'unknown',
    as_of_seq: null,
    ...extra,
  }
}

/**
 * DSH's wire projection exposes `next = pending ?? lastUsed`. `next` is the
 * current selection; `lastUsed` is the route recorded by the last
 * `request/header` and therefore a historical fact. Never use `lastUsed` as a
 * fallback for `next` on a provider that supports the pending selection.
 */
function projectionModelState(projections, source, freshness) {
  if (!projections || typeof projections !== 'object') return unknownModelState()
  const values = projections.values && typeof projections.values === 'object' ? projections.values : {}
  const selection = values.modelSelection && typeof values.modelSelection === 'object' ? values.modelSelection : undefined
  const current = modelRoute(selection?.next)
  const lastUsed = modelRoute(selection?.lastUsed)
  const currentSource = current === undefined
    ? 'unknown'
    : lastUsed !== undefined && sameModelRoute(current, lastUsed)
      ? 'last_used_request'
      : 'pending_selection'
  return {
    current: current ?? null,
    current_source: currentSource,
    last_used: lastUsed ?? null,
    source,
    freshness,
    as_of_seq: Number.isSafeInteger(projections.asOfSeq) ? projections.asOfSeq : null,
  }
}

function exactModelState(projections) {
  const kind = projections?.kind
  return projectionModelState(
    projections,
    kind === 'sequenced' ? 'dsh_projection' : kind === 'migration-required' ? 'dsh_projection_cache' : 'unknown',
    kind === 'sequenced' ? 'live' : kind === 'migration-required' ? 'cached' : 'unknown',
  )
}

function listedModelState(item) {
  const hints = item?.projections
  const kind = hints?.kind
  const values = hints?.values && typeof hints.values === 'object' ? hints.values : {}
  const selection = values.modelSelection && typeof values.modelSelection === 'object' ? values.modelSelection : undefined
  if (selection === undefined) return unknownModelState()
  // Older cached rows may only carry lastUsed. Mark that as a legacy snapshot
  // rather than pretending it is the current selection.
  if (selection.next === undefined) {
    return {
      ...unknownModelState({ last_used: modelRoute(selection.lastUsed) ?? null }),
      current_source: 'legacy_last_used',
      source: kind === 'cached' ? 'dsh_session_list_cache' : 'dsh_session_list_legacy',
      freshness: kind === 'cached' ? 'cached' : 'unknown',
      as_of_seq: Number.isSafeInteger(hints?.asOfSeq) ? hints.asOfSeq : null,
    }
  }
  return projectionModelState(
    { values: hints.values, asOfSeq: hints.asOfSeq },
    kind === 'cached' ? 'dsh_session_list_cache' : kind === 'sequenced' ? 'dsh_session_list' : 'dsh_session_list_legacy',
    kind === 'cached' ? 'cached' : kind === 'sequenced' ? 'live' : 'unknown',
  )
}

function visibleText(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join('\n')
}

/**
 * Convert one append-origin user/assistant surface event to bounded plain text.
 * Hidden reasoning, tool calls, tool results, developer/system prompts and
 * replacement copies are never returned. Offsets are UTF-16 code units into the
 * sanitized text so a continuation can resume the same message deterministically.
 */
export function historyRecordMessage(record, textSeq, textOffset) {
  const event = record?.event
  if (!event || typeof event !== 'object' || event.surfaceOp !== 'append') return undefined
  if (event.type !== 'user/message' && event.type !== 'assistant/message') return undefined
  if (!Number.isSafeInteger(event.seq) || event.seq < 0) return undefined
  let role
  let messageId
  let raw
  let interrupted = false
  if (event.type === 'user/message') {
    const data = event.data
    if (data?.source?.kind !== 'user') return undefined
    role = 'user'
    messageId = data?.id
    raw = visibleText(data?.content)
  } else {
    const data = event.data
    role = 'assistant'
    messageId = data?.message?.id
    raw = visibleText(data?.message?.content)
    interrupted = data?.interrupted === true
  }
  const text = sanitizeHistoryText(raw)
  if (!text) return undefined
  const offset = event.seq === textSeq && Number.isSafeInteger(textOffset) && textOffset >= 0
    ? Math.min(textOffset, text.length) : 0
  const chunk = text.slice(offset, offset + MAX_HISTORY_MESSAGE_CHARS)
  const truncated = offset + chunk.length < text.length
  return {
    seq: event.seq,
    ...(Number.isSafeInteger(event.time) && event.time >= 0 ? { time: event.time } : {}),
    role,
    ...(typeof messageId === 'string' && MESSAGE_ID.test(messageId) ? { message_id: messageId } : {}),
    text: chunk,
    offset,
    ...(truncated ? { truncated: true, next_offset: offset + chunk.length } : {}),
    ...(interrupted ? { interrupted: true } : {}),
  }
}

function historyErrorCode(error) {
  const raw = typeof error?.code === 'string' ? error.code : ''
  const message = String(error?.message ?? '')
  if (error?.name === 'TimeoutError') return 'HISTORY_TIMEOUT'
  if (raw === 'SESSION_QUERY_SESSION_NOT_FOUND' || raw === 'session/not-found') return 'SESSION_NOT_FOUND'
  if (raw === 'SESSION_QUERY_SOURCE_CONFLICT' || /revision.*(?:changed|conflict)|source conflict/i.test(message)) {
    return 'HISTORY_CONCURRENT_UPDATE'
  }
  if (raw === 'HISTORY_FORMAT_UNSUPPORTED' || /migration-required|format.*unsupported|unsupported.*format/i.test(`${raw} ${message}`)) {
    return 'HISTORY_FORMAT_UNSUPPORTED'
  }
  if (raw === 'SESSION_QUERY_CORRUPT_SESSION' || raw === 'SESSION_QUERY_PERSISTENCE_FAILED' || /corrupt/i.test(`${raw} ${message}`)) {
    return 'HISTORY_UNAVAILABLE'
  }
  if (/history cut|cut .*exceeds/i.test(message)) return 'HISTORY_CURSOR_STALE'
  return normalizeErrorCode(error, 'HISTORY_FAILED')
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
      const modelState = exactModelState(projections)
      const model = modelState.current === null ? undefined : {
        provider: modelState.current.provider,
        model: modelState.current.model,
        ...(modelState.current.reasoning_effort === undefined
          ? {} : { reasoningEffort: modelState.current.reasoning_effort }),
      }
      const raw = values.permissions && typeof values.permissions === 'object' ? values.permissions : undefined
      const preset = raw && typeof raw.currentValue === 'string' ? raw.currentValue
        : raw && typeof raw.preset === 'string' ? raw.preset : undefined
      const permissions = preset === undefined ? undefined : { preset: cleanText(preset, 80) }
      const agentPreset = typeof values.agentPreset === 'string' && values.agentPreset
        ? cleanText(values.agentPreset, 64) : undefined
      return {
        ...(model === undefined ? {} : { model }),
        modelState,
        ...(permissions === undefined ? {} : { permissions }),
        ...(agentPreset === undefined ? {} : { agentPreset }),
      }
    } catch { return { modelState: unknownModelState() } }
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

  /**
   * Let DSH's registered title provider (or its built-in fallback) name a
   * newly created RCM Session, then add the stable lowercase RCM namespace.
   * The final rename pins the title, so a later continuation never rewrites it.
   */
  const scheduleAutomaticTitle = (sessionId, agent) => {
    const titles = ctx.get('sessionTitle')
    if (!titles || typeof titles.get !== 'function' || typeof titles.refresh !== 'function') return
    void (async () => {
      try {
        const before = titles.get(agent.session)
        if (before?.source?.kind === 'user') return
        const generated = await titles.refresh(agent.session, AbortSignal.timeout(120_000))
        if (!generated || typeof generated.title !== 'string') {
          const fallback = titles.get(agent.session)
          if (fallback?.title && fallback.source?.kind !== 'user') {
            const body = readableRcmTitle(fallback.title)
            if (body) await ctx.sessionController.rename({ sessionId, title: `${RCM_TITLE_PREFIX}${body}` })
          }
          return
        }
        const latest = titles.get(agent.session)
        if (latest?.source?.kind === 'user' && latest.eventSeq !== generated.eventSeq) return
        const body = readableRcmTitle(generated.title)
        if (!body) return
        await ctx.sessionController.rename({ sessionId, title: `${RCM_TITLE_PREFIX}${body}` })
      } catch (error) {
        ctx.logger?.warn?.(`${NAME}: automatic session title failed: ${cleanText(error?.message ?? error, 300)}`)
        try {
          const fallback = titles.get(agent.session)
          if (fallback?.title && fallback.source?.kind !== 'user') {
            const body = readableRcmTitle(fallback.title)
            if (body) await ctx.sessionController.rename({ sessionId, title: `${RCM_TITLE_PREFIX}${body}` })
          }
        } catch {}
      }
    })()
  }

  /**
   * When this Harness has no title service, still give a new Session a
   * readable, ID-free title instead of the old hard-coded UUID placeholder.
   */
  const seedReadableTitle = async (sessionId, hint) => {
    const titles = ctx.get('sessionTitle')
    if (titles && typeof titles.refresh === 'function') return
    const body = readableTitleHint(hint)
    if (!body) return
    await ctx.sessionController.rename({ sessionId, title: `${RCM_TITLE_PREFIX}${body}` })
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
          const modelState = listedModelState(item)
          const model = modelState.current === null ? undefined : {
            provider: modelState.current.provider,
            model: modelState.current.model,
            ...(modelState.current.reasoning_effort === undefined
              ? {} : { reasoning_effort: modelState.current.reasoning_effort }),
          }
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
            ...(model === undefined ? {} : { model }),
            model_state: modelState,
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

  /**
   * Read exact model/permission projections for already-known native sessions.
   * This is the non-activating path used by RCM task/session status reads; it
   * never calls resolveAgent/create/prompt/selectModel or the state endpoint.
   */
  const sessionMeta = async (request, socket) => {
    const ids = Array.isArray(request?.sessionIds)
      ? [...new Set(request.sessionIds.filter(id => typeof id === 'string'))]
      : []
    if (ids.length === 0 || ids.length > MAX_SESSION_META || ids.some(id => !NATIVE_SESSION_ID.test(id))) {
      send(socket, { type: 'error', code: 'INVALID_SESSION_META_REQUEST', error: 'Invalid session metadata request.' })
      socket.end()
      return
    }
    const sessions = await Promise.all(ids.map(async sessionId => {
      try {
        const projections = await ctx.sessionController.projections({ sessionId }, AbortSignal.timeout(5000))
        const values = projections?.values && typeof projections.values === 'object' ? projections.values : {}
        const modelState = exactModelState(projections)
        const raw = values.permissions && typeof values.permissions === 'object' ? values.permissions : undefined
        const preset = raw && typeof raw.currentValue === 'string' ? raw.currentValue
          : raw && typeof raw.preset === 'string' ? raw.preset : undefined
        const agentPreset = typeof values.agentPreset === 'string' && values.agentPreset
          ? cleanText(values.agentPreset, 64) : undefined
        return {
          session_id: sessionId,
          found: projections !== null,
          model_state: modelState,
          ...(preset === undefined ? {} : { permission_preset: cleanText(preset, 80) }),
          ...(agentPreset === undefined ? {} : { agent_preset: agentPreset }),
        }
      } catch {
        return {
          session_id: sessionId,
          found: false,
          model_state: unknownModelState(),
          error_code: 'MODEL_STATE_UNAVAILABLE',
        }
      }
    }))
    send(socket, { type: 'session_meta', sessions })
    socket.end()
  }

  /**
   * Read one passive page through DSH's supported history API. This never calls
   * resolveAgent/create/prompt/state/selectModel and never waits for a turn: a
   * running or approval-blocked Session is read at its persisted cut.
   */
  const historySession = async (request, socket) => {
    const sessionId = request?.sessionId
    const limit = boundedInteger(request?.limit, 10, MAX_HISTORY_PAGE, 1)
    const beforeSeq = request?.beforeSeq === undefined
      ? undefined : boundedInteger(request.beforeSeq, undefined, Number.MAX_SAFE_INTEGER, 0)
    const throughSeq = request?.throughSeq === undefined
      ? undefined : boundedInteger(request.throughSeq, undefined, Number.MAX_SAFE_INTEGER, -1)
    const textSeq = request?.textSeq === undefined
      ? undefined : boundedInteger(request.textSeq, undefined, Number.MAX_SAFE_INTEGER, 0)
    const textOffset = request?.textOffset === undefined
      ? undefined : boundedInteger(request.textOffset, undefined, MAX_HISTORY_OFFSET, 0)
    if (!request || typeof sessionId !== 'string' || !NATIVE_SESSION_ID.test(sessionId) ||
        (request.beforeSeq !== undefined && beforeSeq === undefined) ||
        (request.throughSeq !== undefined && throughSeq === undefined) ||
        (request.textSeq !== undefined && textSeq === undefined) ||
        (request.textOffset !== undefined && textOffset === undefined)) {
      send(socket, { type: 'error', code: 'INVALID_HISTORY_REQUEST', error: 'Invalid dev DSH history request.' })
      socket.end()
      return
    }
    try {
      // Do not let a legacy-format cold read migrate a user's history as a side
      // effect. A live Session is current by definition and skips the stat.
      if (!ctx.get('sessions')?.get?.(sessionId)) {
        const persistence = ctx.get('sessionPersistence')
        if (!persistence || typeof persistence.stat !== 'function') {
          throw Object.assign(new Error('The DSH session persistence format cannot be checked read-only.'), {
            code: 'HISTORY_UNAVAILABLE',
          })
        }
        let stored
        try {
          stored = await persistence.stat(sessionId, { signal: AbortSignal.timeout(5000) })
        } catch (error) {
          if (error?.name === 'SessionPersistenceNotFoundError' || /not.?found/i.test(String(error?.message ?? ''))) {
            throw Object.assign(new Error('The native DSH session was not found.'), { code: 'SESSION_NOT_FOUND' })
          }
          throw Object.assign(new Error('The DSH session persistence format could not be checked read-only.'), {
            code: 'HISTORY_UNAVAILABLE',
          })
        }
        if (stored?.formatStatus === 'migration-required') {
          throw Object.assign(new Error('The native DSH session history uses a migration-required format.'), {
            code: 'HISTORY_FORMAT_UNSUPPORTED',
          })
        }
      }
      const controller = ctx.sessionController
      const read = typeof controller.events === 'function'
        ? controller.events.bind(controller)
        : typeof controller.page === 'function' ? controller.page.bind(controller) : undefined
      if (!read) {
        throw Object.assign(new Error('The DSH session history API is unavailable on this host.'), { code: 'HISTORY_UNAVAILABLE' })
      }
      const page = await read({
        address: { kind: 'session', sessionId },
        maxMessages: limit,
        ...(beforeSeq === undefined ? {} : { beforeSeq }),
        ...(throughSeq === undefined ? {} : { throughSeq }),
      }, AbortSignal.timeout(15_000))
      const records = Array.isArray(page?.records) ? page.records : []
      const messages = []
      for (const record of records) {
        const message = historyRecordMessage(record, textSeq, textOffset)
        if (message) messages.push(message)
      }
      const firstSeq = records.length > 0 && Number.isSafeInteger(records[0]?.event?.seq) ? records[0].event.seq : null
      send(socket, {
        type: 'history',
        session_id: sessionId,
        through_seq: Number.isSafeInteger(page?.cursor) ? page.cursor : (throughSeq ?? -1),
        before_seq: beforeSeq ?? null,
        has_more: page?.hasMore === true,
        next_before_seq: firstSeq,
        messages,
      })
    } catch (error) {
      const code = historyErrorCode(error)
      send(socket, { type: 'error', code,
        error: `The dev DSH session history could not be read: ${cleanText(error?.message ?? error ?? 'unknown error', 700)}` })
    }
    socket.end()
  }

  /**
   * Read a bounded text file from the effective cwd of an ordinary Session.
   * The bridge, not the MCP client, resolves the Session cwd and verifies the
   * real target stays inside it. This never writes, adopts, or resumes an Agent.
   */
  const readSessionFile = async (request, socket) => {
    const sessionId = request?.sessionId
    const filePath = request?.filePath
    const offset = boundedInteger(request?.offset, 1, 1_000_000, 1)
    const limit = boundedInteger(request?.limit, 200, MAX_SESSION_READ_LINES, 1)
    const maxBytes = boundedInteger(request?.maxBytes, 16 * 1024, MAX_SESSION_READ_BYTES, 1024)
    if (!request || typeof sessionId !== 'string' || !NATIVE_SESSION_ID.test(sessionId) ||
        typeof filePath !== 'string' || filePath.length === 0 || filePath.length > 1024 ||
        filePath.includes('\u0000') || path.isAbsolute(filePath) ||
        (request.offset !== undefined && request.offset !== offset) ||
        (request.limit !== undefined && request.limit !== limit) ||
        (request.maxBytes !== undefined && request.maxBytes !== maxBytes)) {
      send(socket, { type: 'error', code: 'INVALID_READ_REQUEST', error: 'Invalid session file read request.' })
      socket.end()
      return
    }
    try {
      const listed = await ctx.sessionController.list({}, AbortSignal.timeout(8000))
      const items = Array.isArray(listed?.items) ? listed.items : []
      const item = items.find(entry => entry?.sessionId === sessionId)
      if (!item) throw Object.assign(new Error('The native DSH session was not found.'), { code: 'SESSION_NOT_FOUND' })
      if (item.origin === 'subagent') throw Object.assign(new Error('Subagent sessions are not readable.'), { code: 'SESSION_NOT_READABLE' })
      if (item.blank === true) throw Object.assign(new Error('Blank sessions are not readable.'), { code: 'SESSION_NOT_READABLE' })
      const cwd = effectiveSessionCwd(item)
      if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) {
        throw Object.assign(new Error('The session has no readable working directory.'), { code: 'CWD_UNAVAILABLE' })
      }
      let root
      try { root = await realpath(cwd) } catch {
        throw Object.assign(new Error('The session working directory is unavailable.'), { code: 'CWD_UNAVAILABLE' })
      }
      let target
      try { target = await realpath(path.resolve(root, filePath)) } catch {
        throw Object.assign(new Error('The requested file was not found.'), { code: 'FILE_NOT_FOUND' })
      }
      const relative = path.relative(root, target)
      if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
        throw Object.assign(new Error('The requested path is outside the session working directory.'), { code: 'PATH_OUTSIDE_SESSION' })
      }
      const info = await stat(target)
      if (!info.isFile()) throw Object.assign(new Error('The requested path is not a regular file.'), { code: 'FILE_NOT_REGULAR' })
      if (info.size > MAX_SESSION_READ_FILE_BYTES) {
        throw Object.assign(new Error('The requested file is too large for read-only session access.'), { code: 'FILE_TOO_LARGE' })
      }
      const content = await readFile(target, 'utf8')
      if (content.includes('\u0000')) throw Object.assign(new Error('Binary files are not readable as text.'), { code: 'FILE_BINARY' })
      const lines = content.split(/\r?\n/)
      const start = offset - 1
      if (start >= lines.length) throw Object.assign(new Error('The requested line offset is beyond the file.'), { code: 'OFFSET_OUT_OF_RANGE' })
      const end = Math.min(lines.length, start + limit)
      let text = ''
      let nextOffset
      let truncated = false
      for (let index = start; index < end; index++) {
        const piece = (text ? '\n' : '') + lines[index]
        if (Buffer.byteLength(text + piece, 'utf8') > maxBytes) {
          nextOffset = index + 1
          truncated = true
          break
        }
        text += piece
      }
      if (!text && start < end && Buffer.byteLength(lines[start], 'utf8') > maxBytes) {
        throw Object.assign(new Error('A single line is too large for the requested byte budget.'), { code: 'FILE_LINE_TOO_LARGE' })
      }
      if (!truncated && end < lines.length) {
        nextOffset = end + 1
        truncated = true
      }
      send(socket, {
        type: 'session_read',
        session_id: sessionId,
        cwd: root,
        file_path: relative,
        offset,
        limit,
        max_bytes: maxBytes,
        size: info.size,
        total_lines: lines.length,
        text,
        truncated,
        ...(nextOffset === undefined ? {} : { next_offset: nextOffset }),
      })
    } catch (error) {
      const code = typeof error?.code === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(error.code)
        ? error.code : 'READ_FAILED'
      send(socket, { type: 'error', code, error: `The session file read failed: ${cleanText(error?.message ?? error, 700)}` })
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
        model_state: metadata.modelState,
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
        if (request?.type === 'session_meta') {
          headerSeen = true
          await sessionMeta(request, socket)
          return
        }
        if (request?.type === 'history') {
          headerSeen = true
          await historySession(request, socket)
          return
        }
        if (request?.type === 'session_read') {
          headerSeen = true
          await readSessionFile(request, socket)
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
            await seedReadableTitle(sessionId, request.titleHint ?? request.prompt)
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
          if (!resumed) scheduleAutomaticTitle(sessionId, agent)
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
