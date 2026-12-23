import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { isDevSessionClient, type ServerConfig } from '../config.js'
import { listManualClients } from '../auth/client-registry.js'
import { WORKSPACE_ID } from '../workspace/grants.js'
import type { WorkspaceManager, WorkspaceLease } from '../workspace/manager.js'
import type { WorkspaceRecord } from '../workspace/store.js'
import { startExecutionTimeout } from './execution-timeout.js'
import {
  DelegationStore, isLegacyPersistedHarness, NATIVE_ID, SESSION_ID, TASK_ID,
  type ActiveAgentHarnessId, type DelegationTask, type DelegationEvent, type PersistedAgentHarnessId, type SnapshotDto, type StoredAgentSession,
} from './store.js'

export type AgentIsolation = NonNullable<DelegationTask['isolation']>
export type AgentHarnessId = ActiveAgentHarnessId
export type AgentBinding = 'workspace' | 'native'
export interface NativeModel { provider: string; model: string; reasoningEffort?: string }
export type NativeModelCurrentSource = 'pending_selection' | 'last_used_request' | 'legacy_last_used' | 'unknown'
export type NativeModelSource = 'dsh_projection' | 'dsh_projection_cache' | 'dsh_session_list' |
  'dsh_session_list_cache' | 'dsh_session_list_legacy' | 'legacy_bridge' | 'legacy_adoption' | 'unknown'
export type NativeModelFreshness = 'live' | 'cached' | 'unknown'
export interface NativeModelState {
  current: NativeModel | null
  current_source: NativeModelCurrentSource
  last_used: NativeModel | null
  source: NativeModelSource
  freshness: NativeModelFreshness
  as_of_seq: number | null
}
export interface NativePermissions { preset?: string; sandbox?: string; approval?: string }
export interface NativeSessionInspection {
  nativeSessionId: string
  found: boolean
  modelState: NativeModelState
  permissions?: NativePermissions
  agentPreset?: string
  errorCode?: string
}
export interface AgentModelInfo {
  id: string
  provider?: string
  model?: string
  canonical?: string
  name?: string
  reasoning_efforts?: readonly string[]
  default_reasoning_effort?: string
}
export interface AgentPresetInfo {
  id: string
  name?: string
  description?: string
  is_default?: boolean
}
export interface AgentLiveCapabilities {
  models: readonly string[]
  defaultModel: string | null
  modelDetails?: readonly AgentModelInfo[]
  presets?: readonly string[]
  defaultPreset?: string | null
  presetDetails?: readonly AgentPresetInfo[]
  liveCatalog: boolean
  catalogError?: string
}
export type AgentEvent =
  | { kind: 'session'; nativeSessionId: string }
  | { kind: 'progress'; text: string }
  | { kind: 'tool'; name: string; command?: string; exitCode?: number; status?: string }
  | { kind: 'approval'; text: string }
  | { kind: 'error'; code: string; status?: number; text: string }
export interface AgentWorkspaceSnapshot {
  branch?: string
  commit?: string
  changes: { path: string; status: string }[]
  diffStat?: string
  truncated?: boolean
}
export interface AgentRunResult {
  exitCode: number | null
  signal?: string | null
  finalReport?: string
  failure?: string
  failureCode?: string
  failureStatus?: number
}
export interface AgentAdapter {
  id: AgentHarnessId
  models: readonly string[]
  defaultModel: string
  presets?: readonly string[]
  defaultPreset?: string
  isolation?: AgentIsolation
  liveCapabilities?(): Promise<AgentLiveCapabilities>
  resolveNewSession?(input: { model?: string; agentPreset?: string; reasoningEffort?: string }): Promise<{
    model: string; agentPreset?: string; reasoningEffort?: string
  }>
  run(input: {
    taskId: string
    principal: string
    workspace?: WorkspaceRecord
    nativeCwd?: string
    sessionDirectory: string
    nativeSessionId?: string
    model: string
    agentPreset?: string
    reasoningEffort?: string
    prompt: string
    signal: AbortSignal
    emit: (event: AgentEvent) => Promise<void>
  }): Promise<AgentRunResult>
  /** Optional offline read-only observation, called while the manager holds the write lease. */
  snapshot?(workspace: WorkspaceRecord): Promise<AgentWorkspaceSnapshot>
  /** Optional binding of an existing native harness session; cwd migration is explicit. */
  adoptSession?(input: { nativeSessionId: string; workspaceId?: string; migrateCwd: boolean }): Promise<{
    nativeSessionId: string; binding: AgentBinding; cwd: string; originalCwd: string;
    model?: NativeModel; modelState?: NativeModelState; permissions?: NativePermissions; agentPreset?: string
  }>
  /** Optional non-activating projection read for already-bound native sessions. */
  inspectSessions?(nativeSessionIds: readonly string[]): Promise<ReadonlyMap<string, NativeSessionInspection>>
  /** Optional unbinding that may restore the native session's original working directory. */
  releaseSession?(input: { nativeSessionId: string; restoreCwd: boolean }): Promise<{
    nativeSessionId: string; restored: boolean; cwd: string; originalCwd: string; externalChange: boolean
  }>
}

type SubmitInput = {
  workspaceId?: string; prompt: string; harness?: string; model?: string; agentPreset?: string; reasoningEffort?: string;
  sessionId?: string; timeoutMs?: number; requestId?: string;
}
type Stop = 'cancelled' | 'timed_out' | 'interrupted'
type Session = {
  id: string; principal: string; sharedWith?: string[]; binding: AgentBinding; workspaceId?: string; cwd?: string; originalCwd?: string;
  harness: PersistedAgentHarnessId; model: string; agentPreset?: string; reasoningEffort?: string;
  isolation: AgentIsolation; nativeId?: string; nativeModel?: NativeModel; nativeModelState?: NativeModelState;
  modelLabelSource?: 'new_session_selection' | 'native_selection_at_adoption' | 'native_unknown' | 'legacy_default';
  nativePermissions?: NativePermissions; nativeAgentPreset?: string; createdAt: number; updatedAt: number
}
interface Pending {
  id: string
  queueKey: string
  binding: AgentBinding
  workspaceId?: string
  cwd?: string
  sessionId: string
  principal: string
  prompt: string
  controller: AbortController
  clearExecutionTimeout?: () => void
  launched: boolean
  finalizing: boolean
  stop?: Stop
  done: Promise<void>
  resolve: () => void
}

const MAX_PENDING = 32
export const MAX_TASK_RECORDS = 1024
const MAX_PENDING_PER_PRINCIPAL = 8
const MAX_PROMPT_BYTES = 32 * 1024
const MAX_EVENT_COUNT = 128
const MAX_EVENT_BYTES = 64 * 1024
const MAX_REPORT_BYTES = 16 * 1024
const MAX_PAGE = 32
const MAX_WAITERS = 128
const MAX_WAIT_MS = 10_000
const MAX_LIST = 50
const MAX_SNAPSHOT_CHANGES = 64
const SANDBOX: AgentIsolation = 'rcm_linux_bubblewrap'
const TERMINAL = (task: DelegationTask): boolean => task.status !== 'queued' && task.status !== 'running'

function id(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(12).toString('hex')}`
}

function hash(parts: readonly unknown[]): string {
  return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

function boundedInteger(value: number | undefined, fallback: number, max: number, min = 0): number {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Value must be an integer between ${min} and ${max}.`)
  return value
}

function legacyNativeModelState(model: NativeModel | undefined): NativeModelState {
  return {
    current: model ?? null,
    current_source: 'unknown',
    last_used: null,
    source: model === undefined ? 'unknown' : 'legacy_adoption',
    freshness: 'unknown',
    as_of_seq: null,
  }
}

/** Stable RCM label for an adopted native route; distinct from the live native model fields. */
function nativeModelLabel(model: NativeModel | undefined): string {
  return model === undefined ? 'native:unknown' : `native:${model.provider}/${model.model}`
}

function modelLabelMatchesNative(session: Pick<Session, 'model' | 'nativeModelState'>): boolean | null {
  const current = session.nativeModelState?.current
  return current === undefined || current === null ? null : nativeModelLabel(current) === session.model
}

function excerpt(text: string, maxBytes: number): string {
  // Limit the initial allocation even if a faulty adapter sends an enormous string.
  const bytes = Buffer.from(text.slice(0, maxBytes), 'utf8')
  if (bytes.length <= maxBytes) return bytes.toString('utf8')
  let end = maxBytes
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--
  return bytes.subarray(0, end).toString('utf8')
}

export class AgentManager {
  private readonly store: DelegationStore
  private readonly tasks = new Map<string, DelegationTask>()
  private readonly sessions = new Map<string, Session>()
  private readonly nativeSessions = new Map<string, string>()
  private readonly requests = new Map<string, string>()
  private readonly pending = new Map<string, Pending>()
  private readonly dispatching = new Set<string>()
  private readonly waiters = new Map<string, Set<() => void>>()
  private readonly slotWaiters: (() => void)[] = []
  private waiterCount = 0
  private slots = 0
  private mutation: Promise<unknown> = Promise.resolve()
  private initialized = false
  private closing = false
  private storageFailed = false
  private readonly maxRunning: number
  private readonly adapters: readonly AgentAdapter[]
  private adapterFor(harness: string): AgentAdapter | undefined {
    return this.adapters.find(a => a.id === harness)
  }
  private canUse(harness: string, _principal?: string): boolean {
    return !isLegacyPersistedHarness(harness)
  }
  private canBind(harness: string, principal: string): boolean {
    return !isLegacyPersistedHarness(harness) && isDevSessionClient(this.config, principal)
  }

  constructor(
    private readonly config: ServerConfig,
    private readonly workspaces: WorkspaceManager,
    adapter: AgentAdapter | readonly AgentAdapter[],
  ) {
    this.adapters = Array.isArray(adapter) ? adapter : [adapter as AgentAdapter]
    if (!this.adapters.length || new Set(this.adapters.map(a => a.id)).size !== this.adapters.length) throw new Error('Invalid Agent adapters.')
    this.store = new DelegationStore(config.dataDir)
    this.maxRunning = Math.min(MAX_PENDING, config.maxConcurrentJobs)
  }

  async init(): Promise<number> {
    if (this.initialized || this.closing) throw new Error('Agent manager cannot be initialized twice.')
    let count = 0
    const saved = await this.store.init(MAX_TASK_RECORDS)
    const storedSessions = await this.store.loadAgentSessions(MAX_TASK_RECORDS)
    const storedSessionIds = new Set<string>()
    for (const stored of storedSessions) {
      const binding: AgentBinding = stored.binding ?? 'workspace'
      if (binding === 'workspace' && !stored.workspaceId) throw new Error('Workspace-bound agent session has no workspace.')
      const { sharedWith: storedSharedWith, ...storedBase } = stored
      const sharedWith = Array.isArray(storedSharedWith)
        ? [...new Set(storedSharedWith)].filter(client => client.length > 0 && client !== stored.principal)
        : []
      const session: Session = { ...storedBase, binding, ...(sharedWith.length ? { sharedWith } : {}) }
      if (session.nativeId) {
        session.nativeModelState ??= legacyNativeModelState(session.nativeModel)
        session.modelLabelSource ??= 'legacy_default'
      }
      this.sessions.set(stored.id, session)
      this.nativeSessions.set(stored.harness + ':' + stored.nativeId, stored.id)
      storedSessionIds.add(stored.id)
    }
    for (const task of saved.sort((a, b) => a.createdAt - b.createdAt)) {
      const previous = this.sessions.get(task.sessionId)
      const binding: AgentBinding = task.binding ?? (task.workspaceId ? 'workspace' : 'native')
      if (binding === 'workspace' && !task.workspaceId) throw new Error('Workspace-bound agent task has no workspace.')
      const isolation = task.isolation ?? SANDBOX
      const principalMatches = previous !== undefined &&
        (previous.principal === task.principal || previous.sharedWith?.includes(task.principal) === true)
      if (previous && ((!principalMatches && storedSessionIds.has(task.sessionId)) || previous.binding !== binding ||
          previous.harness !== task.harness || previous.model !== task.model || previous.isolation !== isolation ||
          (binding === 'workspace' && previous.workspaceId !== task.workspaceId) ||
          (previous.nativeId && task.nativeSessionId && previous.nativeId !== task.nativeSessionId))) {
        throw new Error('Inconsistent saved agent session.')
      }
      if (previous && !principalMatches) {
        previous.sharedWith = [...new Set([...(previous.sharedWith ?? []), task.principal])]
      }
      const session: Session = previous ?? { id: task.sessionId, principal: task.principal, binding,
        workspaceId: task.workspaceId, cwd: task.cwd, harness: task.harness, model: task.model,
        ...(task.agentPreset === undefined ? {} : { agentPreset: task.agentPreset }),
        ...(task.reasoningEffort === undefined ? {} : { reasoningEffort: task.reasoningEffort }),
        isolation, nativeId: task.nativeSessionId, createdAt: task.createdAt, updatedAt: task.endedAt ?? task.startedAt ?? task.createdAt }
      if (session.nativeId) {
        session.nativeModelState ??= task.nativeModelState ?? legacyNativeModelState(session.nativeModel ?? task.nativeModel)
        session.modelLabelSource ??= 'legacy_default'
      }
      this.sessions.set(task.sessionId, session)
      if (session.nativeId) {
        const bound = this.nativeSessions.get(session.harness + ':' + session.nativeId)
        if (bound && bound !== session.id) throw new Error('Duplicate saved native agent session.')
        this.nativeSessions.set(session.harness + ':' + session.nativeId, session.id)
      }
      if (task.requestKey) {
        if (this.requests.has(task.requestKey)) throw new Error('Duplicate saved agent request.')
        this.requests.set(task.requestKey, task.id)
      }
      if (!TERMINAL(task)) {
        task.status = 'interrupted'
        task.endedAt = Date.now()
        task.failure = 'The service stopped before the turn completed.'
        await this.save(task)
        count++
      } else this.tasks.set(task.id, task)
    }
    this.initialized = true
    return count
  }

  capabilities(principal?: string) {
    const available = this.adapters.filter(a => this.canUse(a.id, principal))
    return {
      isolation: available[0]?.isolation ?? SANDBOX,
      harnesses: available.map(a => ({
        id: a.id,
        models: [...a.models],
        default_model: a.defaultModel as string | null,
        ...(a.presets?.length ? { presets: [...a.presets], ...(a.defaultPreset ? { default_preset: a.defaultPreset } : {}) } : {}),
        interactive_approval: false,
      })),
      native_session_adoption: typeof principal === 'string' && available.some(a => a.adoptSession && this.canBind(a.id, principal)),
      native_session_unbind: typeof principal === 'string' && available.some(a => a.releaseSession && this.canBind(a.id, principal)),
      native_session_binding_modes: ['native', 'workspace'],
      limits: {
        max_saved_tasks: MAX_TASK_RECORDS, max_pending: MAX_PENDING, max_pending_per_principal: MAX_PENDING_PER_PRINCIPAL,
        max_running: this.maxRunning, max_prompt_bytes: MAX_PROMPT_BYTES, max_timeout_ms: null,
        default_timeout_ms: null, max_event_count: MAX_EVENT_COUNT, max_event_bytes: MAX_EVENT_BYTES,
        max_status_events: MAX_PAGE, max_status_wait_ms: MAX_WAIT_MS, max_list: MAX_LIST,
      },
    }
  }

  async getCapabilities(principal?: string) {
    const base = this.capabilities(principal)
    const available = this.adapters.filter(a => this.canUse(a.id, principal))
    const harnesses = await Promise.all(available.map(async adapter => {
      if (!adapter.liveCapabilities) {
        return {
          id: adapter.id,
          models: [...adapter.models],
          default_model: adapter.defaultModel as string | null,
          ...(adapter.presets?.length ? { presets: [...adapter.presets], ...(adapter.defaultPreset ? { default_preset: adapter.defaultPreset } : {}) } : {}),
          interactive_approval: false,
        }
      }
      const live = await adapter.liveCapabilities()
      return {
        id: adapter.id,
        models: [...live.models],
        default_model: live.defaultModel,
        ...(live.modelDetails ? { model_details: live.modelDetails } : {}),
        ...(live.presets !== undefined ? { presets: [...live.presets] } : {}),
        ...(live.defaultPreset !== undefined ? { default_preset: live.defaultPreset } : {}),
        ...(live.presetDetails ? { preset_details: live.presetDetails } : {}),
        live_catalog: live.liveCatalog,
        ...(live.catalogError ? { catalog_error: live.catalogError } : {}),
        interactive_approval: false,
      }
    }))
    return { ...base, harnesses }
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.mutation.then(fn, fn)
    this.mutation = next.catch(() => {})
    return next
  }

  private async ownerWorkspace(principal: string, workspaceId: string, allowShared = false): Promise<WorkspaceRecord> {
    const unavailable = () => new Error('Owned workspace not found.')
    if (typeof principal !== 'string' || !principal || principal.length > 256 || !WORKSPACE_ID.test(workspaceId)) throw unavailable()
    try {
      if (this.config.oauthClientRegistry && !(await listManualClients(this.config.oauthClientRegistry))
        .some(client => client.clientId === principal)) throw unavailable()
      const ws = await this.workspaces.requireWorkspace(workspaceId, principal)
      // In isolated mode requireWorkspace already checks registry membership and the current sharing policy.
      const shared = allowShared && this.config.deploymentProfile === 'isolated' && Boolean(this.config.oauthClientRegistry) && ws.principal !== undefined
      if (ws.id !== workspaceId || (!shared && ws.principal !== principal) ||
          path.resolve(ws.checkoutDir) !== path.resolve(this.config.workspaceDir, workspaceId, 'checkout')) throw unavailable()
      return ws
    } catch { throw unavailable() }
  }

  private canAccessSession(principal: string, session: Session): boolean {
    if (session.principal === principal) return true
    return session.sharedWith?.includes(principal) === true &&
      !isLegacyPersistedHarness(session.harness) && this.canBind(session.harness, principal)
  }

  private async requireSharedWorkspace(principal: string, workspaceId: string): Promise<WorkspaceRecord> {
    const ws = await this.workspaces.requireWorkspace(workspaceId, principal)
    if (ws.id !== workspaceId || ws.principal === undefined ||
        path.resolve(ws.checkoutDir) !== path.resolve(this.config.workspaceDir, workspaceId, 'checkout')) {
      throw new Error('Agent session is unavailable.')
    }
    return ws
  }

  private async sharedSessionWorkspace(principal: string, workspaceId: string, session: Session): Promise<WorkspaceRecord> {
    if (session.principal === principal || !this.canAccessSession(principal, session)) {
      throw new Error('Agent session is unavailable.')
    }
    return this.requireSharedWorkspace(principal, workspaceId)
  }

  private async sessionWorkspace(principal: string, workspaceId: string, session: Session): Promise<WorkspaceRecord> {
    return session.principal === principal
      ? this.ownerWorkspace(principal, workspaceId, true)
      : this.sharedSessionWorkspace(principal, workspaceId, session)
  }

  private async authorizeSharedAttach(existing: Session, principal: string, ws: WorkspaceRecord | undefined, migrateCwd: boolean): Promise<void> {
    if (ws !== undefined || migrateCwd) throw new Error('That native DSH session is already bound to another Agent session.')
    if (existing.binding === 'workspace') {
      if (!existing.workspaceId) throw new Error('Workspace-bound Agent session is unavailable.')
      await this.requireSharedWorkspace(principal, existing.workspaceId)
    }
    if (existing.sharedWith?.includes(principal)) return
    const previous = existing.sharedWith
    existing.sharedWith = [...(existing.sharedWith ?? []), principal]
    try {
      await this.persistSessions()
    } catch {
      existing.sharedWith = previous
      this.storageFailed = true
      throw new Error('Agent session state could not be saved.')
    }
  }

  private async checkCheckout(ws: WorkspaceRecord): Promise<void> {
    const root = await fs.realpath(this.config.workspaceDir)
    const parent = path.join(root, ws.id)
    if (!(await fs.lstat(parent)).isDirectory()) throw new Error('Unsafe workspace checkout parent.')
    const canonical = path.join(parent, 'checkout')
    if (await fs.realpath(ws.checkoutDir) !== canonical || !(await fs.lstat(canonical)).isDirectory()) {
      throw new Error('Unsafe workspace checkout.')
    }
  }

  private assertAccepting(): void {
    if (!this.initialized || this.closing || this.storageFailed) throw new Error('Agent delegation is unavailable.')
  }

  private async save(task: DelegationTask, create = false): Promise<void> {
    try { await this.store.save(task, create) } catch {
      this.storageFailed = true
      throw new Error('Agent task state could not be saved.')
    }
    this.tasks.set(task.id, task)
    this.notify(task.id)
  }

  async submit(principal: string, input: SubmitInput) {
    this.assertAccepting()
    if (typeof input.prompt !== 'string' || !input.prompt.trim() || input.prompt.includes('\0') ||
        Buffer.byteLength(input.prompt) > MAX_PROMPT_BYTES) throw new Error(`Provide a non-empty prompt up to ${MAX_PROMPT_BYTES} bytes.`)
    if (input.requestId !== undefined && (typeof input.requestId !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(input.requestId))) {
      throw new Error('request_id must contain 1–128 visible ASCII characters without spaces.')
    }
    const timeoutMs = boundedInteger(input.timeoutMs, 0, Number.MAX_SAFE_INTEGER, 1)
    const session = input.sessionId === undefined ? undefined : this.sessions.get(input.sessionId)
    if (input.sessionId !== undefined && (!session || !this.canAccessSession(principal, session))) throw new Error('Agent session not found.')
    let binding: AgentBinding
    let workspaceId: string | undefined
    let cwd: string | undefined
    let ws: WorkspaceRecord | undefined
    if (session) {
      binding = session.binding
      workspaceId = session.workspaceId
      cwd = session.cwd
      if (binding === 'workspace') {
        if (!workspaceId) throw new Error('Workspace-bound Agent session is unavailable.')
        if (input.workspaceId !== undefined && input.workspaceId !== workspaceId) throw new Error('Agent session belongs to a different workspace.')
        ws = await this.sessionWorkspace(principal, workspaceId, session)
      } else if (isLegacyPersistedHarness(session.harness)) {
        throw new Error(`Legacy ${session.harness} sessions are read-only and cannot be resumed because the transitional adapter has been removed. Start a new session with the dsh harness instead.`)
      } else if (!this.canBind(session.harness, principal)) {
        throw new Error('Agent session not found.')
      } else if (input.workspaceId !== undefined) {
        throw new Error('Native Agent sessions are not tied to an RCM workspace; use agent_message.')
      }
    } else {
      if (!input.workspaceId) throw new Error('workspace_id is required for a new Agent session.')
      ws = await this.ownerWorkspace(principal, input.workspaceId, true)
      binding = 'workspace'
      workspaceId = ws.id
      cwd = ws.checkoutDir
    }
    return this.serialize(async () => {
      this.assertAccepting()
      if (input.sessionId !== undefined) {
        const current = this.sessions.get(input.sessionId)
        if (!current || !this.canAccessSession(principal, current) || current.binding !== binding ||
            current.workspaceId !== workspaceId) throw new Error('Agent session not found.')
      }
      if (session && isLegacyPersistedHarness(session.harness)) {
        throw new Error(`Legacy ${session.harness} sessions are read-only and cannot be resumed because the transitional adapter has been removed. Start a new session with the dsh harness instead.`)
      }
      const selected = input.harness ?? session?.harness ?? this.adapters.find(a => this.canUse(a.id, principal))?.id
      const adapter = selected && this.adapterFor(selected)
      if (!adapter || !this.canUse(adapter.id, principal) || (session && adapter.id !== session.harness)) throw new Error('Agent harness is unavailable.')
      const harness = adapter.id
      let model: string
      let agentPreset: string | undefined
      let reasoningEffort: string | undefined
      let taskNativeModel: NativeModel | undefined
      let taskNativeModelState: NativeModelState | undefined
      if (session) {
        if (input.agentPreset !== undefined || input.reasoningEffort !== undefined) {
          throw new Error('Cannot change agent_preset or reasoning_effort when continuing an existing Agent session.')
        }
        if (input.model !== undefined && input.model !== session.model) {
          throw new Error('Agent model is unavailable.')
        }
        model = session.model
        agentPreset = session.agentPreset
        reasoningEffort = session.reasoningEffort
        if (session.nativeId) {
          const nativeId = session.nativeId
          const inspected = adapter.inspectSessions
            ? await adapter.inspectSessions([nativeId]).then(result => result.get(nativeId), () => undefined)
            : undefined
          if (inspected?.found) {
            session.nativeModel = inspected.modelState.current ?? session.nativeModel
            session.nativeModelState = inspected.modelState
          }
          taskNativeModel = session.nativeModelState?.current ?? session.nativeModel
          taskNativeModelState = session.nativeModelState ?? legacyNativeModelState(session.nativeModel)
        }
      } else if (adapter.resolveNewSession) {
        const resolved = await adapter.resolveNewSession({
          model: input.model,
          agentPreset: input.agentPreset,
          reasoningEffort: input.reasoningEffort,
        })
        model = resolved.model
        agentPreset = resolved.agentPreset
        reasoningEffort = resolved.reasoningEffort
      } else {
        if (input.agentPreset !== undefined) throw new Error('Agent preset selection is not supported by this harness.')
        if (input.reasoningEffort !== undefined) throw new Error('Reasoning effort selection is not supported by this harness.')
        model = input.model ?? adapter.defaultModel
        if (!adapter.models.includes(model)) throw new Error('Agent model is unavailable.')
      }
      const fingerprintParts: unknown[] = [binding, workspaceId ?? null, cwd ?? null, input.sessionId ?? null, harness, model, timeoutMs, input.prompt]
      if (!session && (agentPreset !== undefined || reasoningEffort !== undefined)) {
        fingerprintParts.push({ agentPreset: agentPreset ?? null, reasoningEffort: reasoningEffort ?? null })
      }
      const fingerprint = hash(fingerprintParts)
      const requestKey = input.requestId === undefined ? undefined : hash([principal, input.requestId])
      const previousId = requestKey ? this.requests.get(requestKey) : undefined
      if (previousId) {
        const previous = this.tasks.get(previousId)!
        const legacyReplay = binding === 'workspace' && previous.binding === undefined && input.timeoutMs === undefined &&
          previous.timeoutMs === Math.min(15 * 60_000, this.config.maxJobTimeoutMs) &&
          previous.fingerprint === hash([workspaceId, input.sessionId ?? null, harness, model, previous.timeoutMs, input.prompt])
        if (previous.fingerprint !== fingerprint && !legacyReplay) throw new Error('request_id already refers to a different agent request.')
        return this.summary(previous)
      }
      const isolation = adapter.isolation ?? SANDBOX
      if (session && session.isolation !== isolation) throw new Error('This session belongs to a different execution mode. Start a new Agent session or restore the original mode.')
      if (session && [...this.pending.values()].some(task => task.sessionId === session.id)) {
        throw new Error('An agent turn is already active for this session.')
      }
      if (session && !session.nativeId) throw new Error('This agent session did not establish a resumable session.')
      if (this.pending.size >= MAX_PENDING || [...this.pending.values()].filter(task => task.principal === principal).length >= MAX_PENDING_PER_PRINCIPAL) {
        throw new Error('Agent task queue is full. Try again after a pending task completes.')
      }
      if (this.tasks.size >= MAX_TASK_RECORDS) throw new Error('Agent history is full; ask the operator to archive completed task records offline.')
      const task: DelegationTask = {
        id: id('agent_task'), sessionId: session?.id ?? id('agent_session'), binding, workspaceId, cwd,
        principal, harness, model,
        ...(agentPreset === undefined ? {} : { agentPreset }),
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        ...(taskNativeModel === undefined ? {} : { nativeModel: taskNativeModel }),
        ...(taskNativeModelState === undefined ? {} : { nativeModelState: taskNativeModelState }),
        isolation, status: 'queued', createdAt: Date.now(), startedAt: null, endedAt: null,
        timeoutMs, exitCode: null, signal: null, requestKey, fingerprint, events: [], outputCapped: false,
      }
      await this.save(task, true)
      if (requestKey) this.requests.set(requestKey, task.id)
      if (!session) {
        const now = Date.now()
        this.sessions.set(task.sessionId, { id: task.sessionId, principal, binding, workspaceId,
          cwd, harness, model, modelLabelSource: 'new_session_selection',
          ...(agentPreset === undefined ? {} : { agentPreset }),
          ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
          isolation, createdAt: now, updatedAt: now })
      }
      const controller = new AbortController()
      let resolve!: () => void
      const done = new Promise<void>(finish => { resolve = finish })
      const queueKey = binding === 'workspace' ? `workspace:${workspaceId}` : `session:${task.sessionId}`
      const pending: Pending = { id: task.id, queueKey, binding, workspaceId, cwd, sessionId: task.sessionId, principal,
        prompt: input.prompt, controller, launched: false, finalizing: false, done, resolve }
      this.pending.set(task.id, pending)
      if (this.closing) this.stop(pending, 'interrupted')
      else this.dispatch(queueKey)
      return this.summary(task)
    })
  }

  async message(principal: string, sessionId: string, prompt: string, options: { timeoutMs?: number; requestId?: string } = {}) {
    this.assertAccepting()
    const session = SESSION_ID.test(sessionId) ? this.sessions.get(sessionId) : undefined
    if (!session || !this.canAccessSession(principal, session)) throw new Error('Agent session not found.')
    return this.submit(principal, session.binding === 'workspace'
      ? { workspaceId: session.workspaceId, sessionId, prompt, ...options }
      : { sessionId, prompt, ...options })
  }

  private storedSession(session: Session): StoredAgentSession {
    return { id: session.id, principal: session.principal, binding: session.binding, workspaceId: session.workspaceId,
      cwd: session.cwd, originalCwd: session.originalCwd, harness: session.harness, model: session.model,
      ...(session.agentPreset === undefined ? {} : { agentPreset: session.agentPreset }),
      ...(session.reasoningEffort === undefined ? {} : { reasoningEffort: session.reasoningEffort }),
      isolation: session.isolation, nativeId: session.nativeId!, nativeModel: session.nativeModel,
      nativeModelState: session.nativeModelState,
      ...(session.sharedWith?.length ? { sharedWith: [...session.sharedWith] } : {}),
      ...(session.modelLabelSource === undefined ? {} : { modelLabelSource: session.modelLabelSource }),
      nativePermissions: session.nativePermissions,
      ...(session.nativeAgentPreset === undefined ? {} : { nativeAgentPreset: session.nativeAgentPreset }),
      createdAt: session.createdAt, updatedAt: session.updatedAt }
  }

  private async persistSessions(): Promise<void> {
    const sessions = [...this.sessions.values()].filter((session): session is Session & { nativeId: string } => Boolean(session.nativeId))
    await this.store.saveAgentSessions(sessions.map(session => this.storedSession(session)))
  }

  /** Refresh only cached native model metadata; never activates or changes the native session. */
  private async refreshNativeSessions(input: Iterable<Session>): Promise<void> {
    const groups = new Map<string, Session[]>()
    for (const session of input) {
      if (!session.nativeId) continue
      const list = groups.get(session.harness) ?? []
      list.push(session)
      groups.set(session.harness, list)
    }
    await Promise.all([...groups].map(async ([harness, sessions]) => {
      const adapter = this.adapterFor(harness)
      if (!adapter?.inspectSessions) return
      const inspected = await adapter.inspectSessions(sessions.map(session => session.nativeId!)).catch(() => undefined)
      if (!inspected) return
      for (const session of sessions) {
        const meta = inspected.get(session.nativeId!)
        if (!meta?.found) continue
        session.nativeModel = meta.modelState.current ?? session.nativeModel
        session.nativeModelState = meta.modelState
      }
    }))
  }

  private async refreshNativeSession(session: Session): Promise<void> {
    await this.refreshNativeSessions([session])
  }

  /** Bind an existing native harness session; migration to an RCM checkout is opt-in, not implied by binding. */
  async adopt(principal: string, input: { workspaceId?: string; nativeSessionId: string; migrateCwd?: boolean; harness?: AgentHarnessId }) {
    this.assertAccepting()
    const adapter = this.adapterFor(input.harness ?? 'dsh')
    if (!adapter?.adoptSession || !this.canBind(adapter.id, principal)) {
      throw new Error('Native Agent session binding is not authorized for this OAuth client.')
    }
    if (typeof input.nativeSessionId !== 'string' || !NATIVE_ID.test(input.nativeSessionId)) throw new Error('Invalid native DSH session ID.')
    const migrateCwd = input.migrateCwd === true
    if (migrateCwd && !input.workspaceId) throw new Error('migrate_cwd=true requires workspace_id.')
    const ws = input.workspaceId ? await this.ownerWorkspace(principal, input.workspaceId) : undefined
    return this.serialize(async () => {
      this.assertAccepting()
      const existingId = this.nativeSessions.get(adapter.id + ':' + input.nativeSessionId)
      if (existingId) {
        const existing = this.sessions.get(existingId)!
        if (existing.principal !== principal) {
          await this.authorizeSharedAttach(existing, principal, ws, migrateCwd)
          await this.refreshNativeSession(existing)
          return this.adoptionSummary(existing, principal)
        }
        if (existing.workspaceId !== ws?.id) {
          throw new Error('That native DSH session is already bound to another Agent session.')
        }
        await this.refreshNativeSession(existing)
        return this.adoptionSummary(existing, principal)
      }
      const adopted = await adapter.adoptSession!({ nativeSessionId: input.nativeSessionId,
        workspaceId: ws?.id, migrateCwd })
      const nativeId = adopted.nativeSessionId
      if (!NATIVE_ID.test(nativeId)) throw new Error('The Agent harness returned an invalid native session ID.')
      if (adopted.binding !== (migrateCwd ? 'workspace' : 'native')) throw new Error('The Agent harness returned an unexpected binding mode.')
      const bound = this.nativeSessions.get(adapter.id + ':' + nativeId)
      if (bound) {
        const existing = this.sessions.get(bound)!
        if (existing.principal !== principal) {
          await this.authorizeSharedAttach(existing, principal, ws, migrateCwd)
          return this.adoptionSummary(existing, principal)
        }
        if (existing.workspaceId !== ws?.id) {
          throw new Error('That native DSH session is already bound to another Agent session.')
        }
        return this.adoptionSummary(existing, principal)
      }
      const now = Date.now()
      const nativeModelState = adopted.modelState ?? legacyNativeModelState(adopted.model)
      const session: Session = { id: id('agent_session'), principal, binding: adopted.binding, workspaceId: ws?.id,
        cwd: adopted.cwd, originalCwd: adopted.originalCwd, harness: adapter.id,
        model: nativeModelLabel(adopted.model),
        modelLabelSource: adopted.model === undefined ? 'native_unknown' : 'native_selection_at_adoption',
        isolation: adapter.isolation ?? SANDBOX, nativeId, nativeModel: adopted.model, nativeModelState,
        nativePermissions: adopted.permissions,
        ...(adopted.agentPreset === undefined ? {} : { nativeAgentPreset: adopted.agentPreset }),
        createdAt: now, updatedAt: now }
      this.sessions.set(session.id, session)
      this.nativeSessions.set(adapter.id + ':' + nativeId, session.id)
      let directory: string | undefined
      try {
        directory = await this.store.sessionDirectory(session.id, true)
        await this.persistSessions()
      } catch {
        this.sessions.delete(session.id)
        this.nativeSessions.delete(adapter.id + ':' + nativeId)
        if (directory) await fs.rm(directory, { recursive: true, force: true }).catch(() => {})
        this.storageFailed = true
        throw new Error('Agent session state could not be saved.')
      }
      return this.adoptionSummary(session, principal)
    })
  }

  /** Remove one RCM binding without deleting native history, RCM tasks, or operator files. */
  async unbind(principal: string, sessionId: string, options: { restoreCwd?: boolean } = {}) {
    this.assertAccepting()
    return this.serialize(async () => {
      this.assertAccepting()
      const session = SESSION_ID.test(sessionId) ? this.sessions.get(sessionId) : undefined
      if (!session || session.principal !== principal) throw new Error('Agent session not found.')
      if (isLegacyPersistedHarness(session.harness)) {
        throw new Error(`Legacy ${session.harness} sessions are read-only; the transitional adapter has been removed and historical records were preserved.`)
      }
      const adapter = this.adapterFor(session.harness)
      if (!adapter?.releaseSession || !this.canBind(session.harness, principal)) throw new Error('Native Agent session unbinding is not authorized for this OAuth client.')
      if ([...this.pending.values()].some(task => task.sessionId === session.id)) {
        throw new Error('An agent turn is still active for this session; cancel it before unbinding.')
      }
      if (!session.nativeId) throw new Error('Agent session has no native binding.')
      const released = await adapter.releaseSession!({ nativeSessionId: session.nativeId,
        restoreCwd: options.restoreCwd === true })
      if (!NATIVE_ID.test(released.nativeSessionId) || released.nativeSessionId !== session.nativeId) {
        throw new Error('The Agent harness returned an invalid native session identity.')
      }
      this.sessions.delete(session.id)
      this.nativeSessions.delete(session.harness + ':' + session.nativeId)
      try {
        await this.persistSessions()
      } catch {
        this.storageFailed = true
        throw new Error('Agent session state could not be saved.')
      }
      return {
        session_id: session.id, binding: session.binding, workspace_id: session.workspaceId ?? null,
        cwd: released.cwd, original_cwd: released.originalCwd,
        cwd_restored: released.restored, external_cwd_change: released.externalChange,
        native_history_preserved: true, tasks_preserved: true,
        note: 'The native DSH session and all RCM task records were preserved. Only the RCM binding was removed.',
      }
    })
  }

  private adoptionSummary(session: Session, principal: string = session.principal) {
    return {
      session_id: session.id, binding: session.binding, workspace_id: session.workspaceId ?? null,
      access: session.principal === principal ? 'owner' : 'shared',
      cwd: session.cwd, original_cwd: session.originalCwd,
      migrated: session.binding === 'workspace',
      workspace_association: session.workspaceId ?? null,
      harness: session.harness, model_label: session.model,
      model_label_source: session.modelLabelSource ?? 'legacy_default',
      model_label_matches_native: modelLabelMatchesNative(session),
      native_model: session.nativeModelState?.current ?? session.nativeModel ?? null,
      native_model_state: session.nativeModelState ?? legacyNativeModelState(session.nativeModel),
      native_permissions: session.nativePermissions ?? null,
      ...(session.nativeAgentPreset === undefined ? {} : { native_agent_preset: session.nativeAgentPreset }),
      model_changed: false,
      model_semantics: (session.nativeModelState?.current ?? session.nativeModel)
        ? 'model_label is the stable RCM binding label. native_model_state.current is the DSH selected route at the reported source/freshness; native_model_state.last_used is the last request route. No model was changed.'
        : 'The native session current model was not reported; native_model_state.current is unknown. model_label is an RCM binding label, not an observed native model. No model was changed.',
      isolation: session.isolation, adopted_existing_session: true, native_history_preserved: true,
      workspace_binding: session.binding === 'workspace' ? 'rcm_checkout' : 'native_cwd',
      next: 'Use agent_message with this session_id to submit the next turn in the existing native conversation.',
    }
  }

  private dispatch(queueKey: string): void {
    if (this.closing || this.dispatching.has(queueKey)) return
    const next = [...this.pending.values()].find(item => item.queueKey === queueKey && !item.stop && !item.launched)
    if (!next) return
    this.dispatching.add(queueKey)
    next.launched = true
    void this.run(next).finally(() => {
      this.dispatching.delete(queueKey)
      this.complete(next)
      this.dispatch(queueKey)
    }).catch(() => { /* runner and storage errors are handled inside run */ })
  }

  private async acquireSlot(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return false
    if (this.slots < this.maxRunning) {
      this.slots++
      return true
    }
    return new Promise<boolean>(resolve => {
      const grant = () => {
        signal.removeEventListener('abort', cancel)
        this.slots++
        resolve(true)
      }
      const cancel = () => {
        const index = this.slotWaiters.indexOf(grant)
        if (index !== -1) this.slotWaiters.splice(index, 1)
        resolve(false)
      }
      this.slotWaiters.push(grant)
      signal.addEventListener('abort', cancel, { once: true })
    })
  }

  private releaseSlot(): void {
    this.slots--
    this.slotWaiters.shift()?.()
  }

  private async run(pending: Pending): Promise<void> {
    const { signal } = pending.controller
    let lease: WorkspaceLease | undefined
    let hasSlot = false
    let result: Awaited<ReturnType<AgentAdapter['run']>> | undefined
    let failure: string | undefined
    let before: SnapshotDto | undefined
    let after: SnapshotDto | undefined
    let ws: WorkspaceRecord | undefined
    try {
      if (signal.aborted) return
      if (pending.binding === 'workspace') {
        if (!pending.workspaceId) throw new Error('Workspace binding is incomplete.')
        lease = await this.workspaces.acquireWorkspaceLease(pending.workspaceId, 'write', { timeoutMs: Infinity, signal })
      }
      hasSlot = await this.acquireSlot(signal)
      if (!hasSlot || signal.aborted) return
      if (this.storageFailed) throw new Error('Agent task storage failed.')
      const session = this.sessions.get(pending.sessionId)
      if (!session || session.binding !== pending.binding || !this.canAccessSession(pending.principal, session)) {
        throw new Error('Agent session is unavailable.')
      }
      const adapter = this.adapterFor(session.harness)
      if (!adapter || !this.canUse(session.harness, pending.principal)) throw new Error('Agent harness is unavailable.')
      if (pending.binding === 'workspace') {
        if (!pending.workspaceId) throw new Error('Workspace binding is incomplete.')
        ws = await this.sessionWorkspace(pending.principal, pending.workspaceId, session)
        await this.checkCheckout(ws)
        before = await this.snapshot(ws, session)
      }
      const directory = await this.store.sessionDirectory(session.id, !session.nativeId)
      if (signal.aborted) return
      await this.serialize(async () => {
        if (signal.aborted) return
        const task = this.tasks.get(pending.id)!
        await this.save({ ...task, status: 'running', startedAt: Date.now() })
      })
      if (ws) {
        // Revalidate after a potentially slow snapshot, state write, and lease/slot wait.
        ws = await this.sessionWorkspace(pending.principal, pending.workspaceId!, session)
        await this.checkCheckout(ws)
      }
      if (signal.aborted) return
      const timeoutMs = this.tasks.get(pending.id)!.timeoutMs
      if (timeoutMs > 0) pending.clearExecutionTimeout = startExecutionTimeout(timeoutMs, () => this.stop(pending, 'timed_out'))
      let acceptingEvents = true
      try {
        result = await adapter.run({ taskId: pending.id, principal: pending.principal, workspace: ws,
          nativeCwd: pending.binding === 'native' ? session.cwd : undefined,
          sessionDirectory: directory, nativeSessionId: session.nativeId,
          model: session.model,
          ...(session.nativeId === undefined && session.agentPreset !== undefined ? { agentPreset: session.agentPreset } : {}),
          ...(session.nativeId === undefined && session.reasoningEffort !== undefined ? { reasoningEffort: session.reasoningEffort } : {}),
          prompt: pending.prompt, signal,
          emit: event => acceptingEvents ? this.emit(pending, session, event) : Promise.resolve() })
      } finally {
        acceptingEvents = false
        // This timer bounds the turn, not the best-effort observation after the child exits.
        pending.clearExecutionTimeout?.()
        pending.finalizing = true
        if (ws) after = await this.snapshot(ws, session)
      }
    } catch {
      if (!signal.aborted) failure = 'The agent turn could not be completed.'
    } finally {
      pending.clearExecutionTimeout?.()
      pending.finalizing = true
      try { await this.finish(pending, result, failure, before, after) }
      finally {
        lease?.release()
        if (hasSlot) this.releaseSlot()
      }
    }
  }

  private async snapshot(ws: WorkspaceRecord, session: Session): Promise<SnapshotDto | undefined> {
    const adapter = this.adapterFor(session.harness)
    if (!adapter?.snapshot) return undefined
    try {
      const result = await adapter.snapshot(ws)
      const clean = (s: string, n: number) => this.clean(s, n, session.nativeId)
      return {
        branch: result.branch === undefined ? undefined : clean(result.branch, 256),
        commit: result.commit === undefined ? undefined : clean(result.commit, 128),
        changes: result.changes.slice(0, MAX_SNAPSHOT_CHANGES).map(change => ({ path: clean(change.path, 512), status: clean(change.status, 16) })),
        diff_stat: result.diffStat === undefined ? undefined : clean(result.diffStat, 2048),
        truncated: Boolean(result.truncated || result.changes.length > MAX_SNAPSHOT_CHANGES),
      }
    } catch { return undefined }
  }

  private clean(value: string, maxBytes: number, nativeId?: string): string {
    let text = value.slice(0, maxBytes * 2)
    for (const secret of [nativeId, this.config.githubToken, this.config.oauthAdminPassword, this.config.bearerToken,
      this.config.dataDir, this.config.workspaceDir]) {
      if (secret && secret !== path.parse(secret).root) text = text.split(secret).join('[redacted]')
    }
    return excerpt(text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ''), maxBytes)
  }

  private emit(pending: Pending, session: Session, event: AgentEvent): Promise<void> {
    return this.serialize(async () => {
      const task = this.tasks.get(pending.id)!
      if (TERMINAL(task)) return
      if (event.kind === 'session') {
        if (typeof event.nativeSessionId !== 'string' || !NATIVE_ID.test(event.nativeSessionId) ||
          (session.nativeId && session.nativeId !== event.nativeSessionId)) throw new Error('The agent reported an invalid session identifier.')
        if (task.nativeSessionId !== event.nativeSessionId) {
          const binding = this.nativeSessions.get(session.harness + ':' + event.nativeSessionId)
          if (binding && binding !== session.id) throw new Error('The native session is already bound.')
          await this.save({ ...task, nativeSessionId: event.nativeSessionId })
          session.nativeId = event.nativeSessionId
          this.nativeSessions.set(session.harness + ':' + event.nativeSessionId, session.id)
        }
        return
      }
      if (task.outputCapped) return
      const cursor = task.events.length + 1
      const at = Date.now()
      const clean = (value: string, max: number) => this.clean(value, max, session.nativeId)
      const entry: DelegationEvent = event.kind === 'tool' ? {
        kind: 'tool', cursor, at, name: clean(event.name, 128),
        command: event.command === undefined ? undefined : clean(event.command, 1024),
        exit_code: Number.isSafeInteger(event.exitCode) ? event.exitCode : undefined,
        status: event.status === undefined ? undefined : clean(event.status, 128),
      } : event.kind === 'error' ? {
        kind: 'error', cursor, at, code: clean(event.code, 128) || 'UNKNOWN_ERROR',
        status: Number.isSafeInteger(event.status) && event.status! >= 100 && event.status! <= 599 ? event.status : undefined,
        text: clean(event.text, 1024),
      } : { kind: event.kind, cursor, at, text: clean(event.text, 1024) }
      const events = [...task.events, entry]
      if (events.length > MAX_EVENT_COUNT || Buffer.byteLength(JSON.stringify(events)) > MAX_EVENT_BYTES) {
        await this.save({ ...task, outputCapped: true })
      } else await this.save({ ...task, events })
    })
  }

  private finish(pending: Pending, result?: Awaited<ReturnType<AgentAdapter['run']>>, runnerFailure?: string,
    before?: SnapshotDto, after?: SnapshotDto): Promise<void> {
    return this.serialize(async () => {
      const task = this.tasks.get(pending.id)!
      if (TERMINAL(task)) return
      const nativeId = this.sessions.get(task.sessionId)?.nativeId
      const exitCode = result && typeof result.exitCode === 'number' && Number.isSafeInteger(result.exitCode) ? result.exitCode : null
      const failure = pending.stop === 'interrupted' ? 'The service stopped before the turn completed.'
        : pending.stop === 'timed_out' ? 'The agent task timed out.'
        : runnerFailure ?? (result?.failure && this.clean(result.failure, 2048, nativeId)) ?? (exitCode !== 0 && !pending.stop ? 'The agent did not complete successfully.' : undefined)
      const failureCode = result?.failureCode ? this.clean(result.failureCode, 128, nativeId) : undefined
      const failureStatus = Number.isSafeInteger(result?.failureStatus) && result!.failureStatus! >= 100 && result!.failureStatus! <= 599
        ? result!.failureStatus : undefined
      await this.save({ ...task,
        status: pending.stop ?? (!failure && exitCode === 0 && !result?.signal ? 'completed' : 'failed'),
        endedAt: Date.now(), exitCode,
        signal: result?.signal ? this.clean(result.signal, 64, nativeId) : null,
        finalReport: result?.finalReport === undefined ? undefined : this.clean(result.finalReport, MAX_REPORT_BYTES, nativeId),
        failure: failure || undefined, failureCode, failureStatus,
        changes: before || after ? { before, after } : undefined,
      })
    })
  }

  private complete(pending: Pending): void {
    pending.clearExecutionTimeout?.()
    this.pending.delete(pending.id)
    pending.prompt = ''
    pending.resolve()
    this.notify(pending.id)
  }

  private stop(pending: Pending, reason: Stop): void {
    if (pending.stop || pending.finalizing) return
    pending.stop = reason
    pending.clearExecutionTimeout?.()
    pending.controller.abort()
    this.notify(pending.id)
    if (!pending.launched) {
      pending.finalizing = true
      void this.finish(pending).finally(() => this.complete(pending)).catch(() => {})
    }
  }

  private notify(taskId: string): void {
    for (const fn of this.waiters.get(taskId) ?? []) fn()
  }

  private async requireTask(principal: string, taskId: string): Promise<DelegationTask> {
    const task = TASK_ID.test(taskId) ? this.tasks.get(taskId) : undefined
    if (!task || task.principal !== principal) throw new Error('Agent task not found.')
    const binding: AgentBinding = task.binding ?? (task.workspaceId ? 'workspace' : 'native')
    if (binding === 'workspace') {
      if (!task.workspaceId) throw new Error('Agent task not found.')
      const session = this.sessions.get(task.sessionId)
      try {
        if (session && this.canAccessSession(principal, session)) {
          await this.sessionWorkspace(principal, task.workspaceId, session)
        } else {
          await this.ownerWorkspace(principal, task.workspaceId, true)
        }
      } catch { throw new Error('Agent task not found.') }
    } else if (!isLegacyPersistedHarness(task.harness) && !this.canBind(task.harness, principal)) {
      throw new Error('Agent task not found.')
    }
    if (!isLegacyPersistedHarness(task.harness) && !this.canUse(task.harness, principal)) throw new Error('Agent task not found.')
    return this.tasks.get(taskId)!
  }

  private summary(task: DelegationTask) {
    const nativeId = this.sessions.get(task.sessionId)?.nativeId
    const cleanSnapshot = (snapshot: SnapshotDto | undefined): SnapshotDto | undefined => snapshot && ({
      ...snapshot, branch: snapshot.branch === undefined ? undefined : this.clean(snapshot.branch, 256, nativeId),
      diff_stat: snapshot.diff_stat === undefined ? undefined : this.clean(snapshot.diff_stat, 2048, nativeId),
      changes: snapshot.changes.map(change => ({ ...change, path: this.clean(change.path, 512, nativeId) })),
    })
    const session = this.sessions.get(task.sessionId)
    const nativeModelState = session?.nativeModelState ?? legacyNativeModelState(session?.nativeModel)
    return {
      task_id: task.id, session_id: task.sessionId, binding: task.binding ?? (task.workspaceId ? 'workspace' : 'native'),
      workspace_id: task.workspaceId, cwd: task.cwd ?? session?.cwd, original_cwd: session?.originalCwd,
      native_permissions: session?.nativePermissions,
      ...(session?.nativeAgentPreset === undefined ? {} : { native_agent_preset: session.nativeAgentPreset }),
      harness: task.harness,
      ...(isLegacyPersistedHarness(task.harness) ? { legacy_harness: true, resumable: false } : {}),
      model: task.model, model_label: session?.model ?? task.model,
      model_label_source: session?.modelLabelSource ?? 'legacy_default',
      model_label_matches_native: session === undefined ? null : modelLabelMatchesNative(session),
      native_model: nativeModelState.current,
      native_model_state: nativeModelState,
      native_model_at_task_start: task.nativeModel ?? null,
      native_model_at_task_start_source: task.nativeModelState?.source ?? 'unknown',
      ...(task.agentPreset === undefined ? {} : { agent_preset: task.agentPreset }),
      ...(task.reasoningEffort === undefined ? {} : { reasoning_effort: task.reasoningEffort }),
      isolation: task.isolation ?? SANDBOX, status: task.status,
      created_at: task.createdAt, started_at: task.startedAt, ended_at: task.endedAt, timeout_ms: task.timeoutMs || null,
      exit_code: task.exitCode, signal: task.signal,
      stop_requested: !TERMINAL(task) ? this.pending.get(task.id)?.stop : undefined,
      final_report: task.finalReport === undefined ? undefined : this.clean(task.finalReport, MAX_REPORT_BYTES, nativeId),
      failure: task.failure === undefined ? undefined : this.clean(task.failure, 2048, nativeId),
      failure_code: task.failureCode === undefined ? undefined : this.clean(task.failureCode, 128, nativeId),
      failure_status: task.failureStatus,
      changes: task.changes ? { before: cleanSnapshot(task.changes.before), after: cleanSnapshot(task.changes.after) } : undefined,
    }
  }

  async status(principal: string, taskId: string, options: { cursor?: number; limit?: number; waitMs?: number; signal?: AbortSignal } = {}) {
    const cursor = boundedInteger(options.cursor, 0, Number.MAX_SAFE_INTEGER)
    const limit = boundedInteger(options.limit, 16, MAX_PAGE, 1)
    const waitMs = boundedInteger(options.waitMs, 0, MAX_WAIT_MS)
    let task = await this.requireTask(principal, taskId)
    if (!TERMINAL(task) && cursor >= task.events.length && waitMs > 0 && !options.signal?.aborted) {
      if (this.waiterCount >= MAX_WAITERS) throw new Error('Too many pending agent status requests.')
      await new Promise<void>(resolve => {
        const set = this.waiters.get(taskId) ?? new Set<() => void>()
        const finish = () => {
          if (!set.delete(finish)) return
          this.waiterCount--
          if (!set.size) this.waiters.delete(taskId)
          clearTimeout(timer)
          options.signal?.removeEventListener('abort', finish)
          resolve()
        }
        const timer = setTimeout(finish, waitMs)
        this.waiters.set(taskId, set)
        set.add(finish)
        this.waiterCount++
        options.signal?.addEventListener('abort', finish, { once: true })
      })
      task = await this.requireTask(principal, taskId)
    }
    const nativeId = this.sessions.get(task.sessionId)?.nativeId
    const taskSession = this.sessions.get(task.sessionId)
    if (taskSession) await this.refreshNativeSession(taskSession)
    const events = task.events.slice(cursor, cursor + limit).map(event => event.kind === 'tool' ? {
      ...event,
      name: this.clean(event.name, 128, nativeId),
      command: event.command === undefined ? undefined : this.clean(event.command, 1024, nativeId),
      status: event.status === undefined ? undefined : this.clean(event.status, 128, nativeId),
    } : { ...event, text: this.clean(event.text, 1024, nativeId) })
    return { ...this.summary(task), events, cursor, next_cursor: cursor + events.length, total_events: task.events.length,
      has_more: cursor + events.length < task.events.length, output_capped: task.outputCapped }
  }

  async cancel(principal: string, taskId: string) {
    await this.requireTask(principal, taskId)
    const pending = this.pending.get(taskId)
    if (pending) {
      this.stop(pending, 'cancelled')
      await this.waitBounded(pending.done, 250)
    }
    return this.summary(await this.requireTask(principal, taskId))
  }

  async list(principal: string, workspaceId?: string, limit?: number) {
    const max = boundedInteger(limit, 20, MAX_LIST, 1)
    if (workspaceId !== undefined) {
      let owned = true
      try { await this.ownerWorkspace(principal, workspaceId, true) } catch { owned = false }
      if (!owned) {
        const shared = [...this.sessions.values()].find(session => session.workspaceId === workspaceId &&
          session.principal !== principal && this.canAccessSession(principal, session))
        if (!shared) throw new Error('Owned workspace not found.')
        try { await this.sharedSessionWorkspace(principal, workspaceId, shared) } catch { throw new Error('Owned workspace not found.') }
      }
    }
    const tasks: ReturnType<AgentManager['summary']>[] = []
    const authorized = new Map<string, boolean>()
    for (const task of [...this.tasks.values()].sort((a, b) => (b.endedAt ?? b.startedAt ?? b.createdAt) - (a.endedAt ?? a.startedAt ?? a.createdAt))) {
      if (task.principal !== principal || (workspaceId !== undefined && task.workspaceId !== workspaceId)) continue
      const binding: AgentBinding = task.binding ?? (task.workspaceId ? 'workspace' : 'native')
      const legacy = isLegacyPersistedHarness(task.harness)
      if (!legacy && !this.canUse(task.harness, principal)) continue
      const session = this.sessions.get(task.sessionId)
      const sharedTask = session !== undefined && session.principal !== principal && this.canAccessSession(principal, session)
      const authKey = binding === 'workspace'
        ? (sharedTask ? `session:${task.sessionId}` : `workspace:${task.workspaceId}`)
        : `native:${task.harness}`
      if (!authorized.has(authKey)) {
        let allowed: boolean
        if (binding === 'workspace') {
          allowed = sharedTask
            ? await this.sharedSessionWorkspace(principal, task.workspaceId!, session!).then(() => true, () => false)
            : workspaceId !== undefined || await this.ownerWorkspace(principal, task.workspaceId!, true).then(() => true, () => false)
        } else {
          allowed = legacy ? true : this.canBind(task.harness, principal)
        }
        authorized.set(authKey, allowed)
      }
      if (!authorized.get(authKey)) continue
      tasks.push(this.summary(this.tasks.get(task.id)!))
      if (tasks.length >= max) break
    }
    const compact = tasks.map(({ final_report: _report, changes: _changes, failure: _failure, ...task }) => task)
    const uniqueSessions = new Map<string, typeof compact[number]>()
    for (const task of compact) if (!uniqueSessions.has(task.session_id)) uniqueSessions.set(task.session_id, task)
    await this.refreshNativeSessions([...uniqueSessions.keys()].map(sessionId => this.sessions.get(sessionId))
      .filter((session): session is Session => session !== undefined))
    const sessions = [...uniqueSessions.values()].map(task => {
      const session = this.sessions.get(task.session_id)
      const nativeModelState = session?.nativeModelState ?? legacyNativeModelState(session?.nativeModel)
      const legacy = isLegacyPersistedHarness(task.harness)
      return {
        session_id: task.session_id, binding: task.binding, workspace_id: task.workspace_id, cwd: task.cwd,
        original_cwd: task.original_cwd, harness: task.harness, model: task.model,
        access: session === undefined ? null : session.principal === principal ? 'owner' : 'shared',
        model_label: session?.model ?? task.model,
        model_label_source: session?.modelLabelSource ?? 'legacy_default',
        model_label_matches_native: session === undefined ? null : modelLabelMatchesNative(session),
        native_model: nativeModelState.current,
        native_model_state: nativeModelState,
        native_model_at_task_start: task.native_model_at_task_start ?? null,
        latest_task_id: task.task_id, status: task.status,
        updated_at: task.ended_at ?? task.started_at ?? task.created_at,
        ...(legacy ? { legacy_harness: true, non_resumable_reason: `The transitional ${task.harness} adapter has been removed; historical records are read-only. Start a new session with the dsh harness.` } : {}),
        resumable: !legacy && Boolean(session?.nativeId) && Boolean(this.adapterFor(task.harness)) && task.isolation === (this.adapterFor(task.harness)?.isolation ?? SANDBOX) &&
          ![...this.pending.values()].some(item => item.sessionId === task.session_id),
      }
    })
    // Bindings are independent of recent task history. An adopted conversation is discoverable
    // immediately, including after reconnect, without exposing another client's task records.
    const bindings: Session[] = []
    for (const session of [...this.sessions.values()].sort((a, b) => b.updatedAt - a.updatedAt)) {
      if (!session.nativeId || (workspaceId !== undefined && session.workspaceId !== workspaceId) ||
          !this.canAccessSession(principal, session) || isLegacyPersistedHarness(session.harness) ||
          !this.canUse(session.harness, principal)) continue
      if (session.binding === 'workspace') {
        if (!session.workspaceId || !await this.sessionWorkspace(principal, session.workspaceId, session).then(() => true, () => false)) continue
      } else if (!this.canBind(session.harness, principal)) continue
      bindings.push(session)
      if (bindings.length >= max) break
    }
    await this.refreshNativeSessions(bindings.filter(session => !uniqueSessions.has(session.id)))
    return { tasks: compact, sessions, bindings: bindings.map(session => ({
      session_id: session.id, binding: session.binding, workspace_id: session.workspaceId ?? null,
      cwd: session.cwd, original_cwd: session.originalCwd,
      access: session.principal === principal ? 'owner' : 'shared',
      model_label: session.model, model_label_source: session.modelLabelSource ?? 'legacy_default',
      native_model_state: session.nativeModelState ?? legacyNativeModelState(session.nativeModel),
      harness: session.harness, isolation: session.isolation,
      busy: [...this.pending.values()].some(item => item.sessionId === session.id),
    })) }

  }

  private async waitBounded(done: Promise<unknown>, ms: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined
    try {
      return await Promise.race([done.then(() => true), new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), ms) })])
    } finally { clearTimeout(timer) }
  }

  async close(): Promise<void> {
    this.closing = true
    // Serialize with admissions, including one that may already have started its atomic write.
    await this.mutation
    const pending = [...this.pending.values()]
    for (const task of pending) this.stop(task, 'interrupted')
    if (!await this.waitBounded(Promise.all(pending.map(task => task.done)), 5000)) {
      throw new Error('Could not confirm that all agent turns stopped.')
    }
    if (this.storageFailed) throw new Error('Some agent task state could not be saved.')
  }
}
