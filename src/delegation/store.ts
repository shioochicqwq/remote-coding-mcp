import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { atomicWriteText, withFileMutationQueue } from '../runtime/pareto-edit.js'
import { WORKSPACE_ID } from '../workspace/grants.js'

export const TASK_ID = /^agent_task_[a-f0-9]{24}$/
export const SESSION_ID = /^agent_session_[a-f0-9]{24}$/
export const NATIVE_ID = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,255}$/
const MAX_RECORD_BYTES = 384 * 1024
const MAX_SESSION_INDEX_BYTES = 1024 * 1024
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const snapshot = z.object({
  branch: z.string().optional(), commit: z.string().optional(),
  changes: z.array(z.object({ path: z.string(), status: z.string() })).max(64),
  diff_stat: z.string().optional(), truncated: z.boolean().optional(),
})
const event = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('progress'), cursor: z.number(), at: z.number(), text: z.string() }),
  z.object({ kind: z.literal('approval'), cursor: z.number(), at: z.number(), text: z.string() }),
  z.object({ kind: z.literal('tool'), cursor: z.number(), at: z.number(), name: z.string(),
    command: z.string().optional(), exit_code: z.number().optional(), status: z.string().optional() }),
  z.object({ kind: z.literal('error'), cursor: z.number(), at: z.number(), code: z.string().max(128),
    status: z.number().int().min(100).max(599).optional(), text: z.string() }),
])
export const ACTIVE_AGENT_HARNESS_IDS = ['dsh', 'codex', 'pi'] as const
/** Retired adapters retained strictly for read-only parsing of historical persisted records. */
export const LEGACY_PERSISTED_AGENT_HARNESS_IDS = ['antigravity'] as const
export const PERSISTED_AGENT_HARNESS_IDS = [...ACTIVE_AGENT_HARNESS_IDS, ...LEGACY_PERSISTED_AGENT_HARNESS_IDS] as const
export type ActiveAgentHarnessId = (typeof ACTIVE_AGENT_HARNESS_IDS)[number]
export type LegacyPersistedAgentHarnessId = (typeof LEGACY_PERSISTED_AGENT_HARNESS_IDS)[number]
export type PersistedAgentHarnessId = (typeof PERSISTED_AGENT_HARNESS_IDS)[number]
export function isLegacyPersistedHarness(harness: string): harness is LegacyPersistedAgentHarnessId {
  return (LEGACY_PERSISTED_AGENT_HARNESS_IDS as readonly string[]).includes(harness)
}

const persistedHarness = z.enum(PERSISTED_AGENT_HARNESS_IDS)
const binding = z.enum(['workspace', 'native'])
const nativePermissions = z.object({
  preset: z.string().max(80).optional(), sandbox: z.string().max(80).optional(), approval: z.string().max(80).optional(),
})
const nativeModel = z.object({
  provider: z.string().max(80), model: z.string().max(120), reasoningEffort: z.string().max(32).optional(),
})
const nativeModelState = z.object({
  current: nativeModel.nullable(),
  current_source: z.enum(['pending_selection', 'last_used_request', 'legacy_last_used', 'unknown']),
  last_used: nativeModel.nullable(),
  source: z.enum(['dsh_projection', 'dsh_projection_cache', 'dsh_session_list', 'dsh_session_list_cache',
    'dsh_session_list_legacy', 'legacy_bridge', 'legacy_adoption', 'unknown']),
  freshness: z.enum(['live', 'cached', 'unknown']),
  as_of_seq: z.number().nullable(),
})
const record = z.object({
  id: z.string().regex(TASK_ID), sessionId: z.string().regex(SESSION_ID),
  binding: binding.optional(), workspaceId: z.string().regex(WORKSPACE_ID).optional(), cwd: z.string().max(4096).optional(),
  principal: z.string().min(1).max(256), harness: persistedHarness, model: z.string().min(1).max(256),
  agentPreset: z.string().max(64).optional(), reasoningEffort: z.string().max(32).optional(),
  isolation: z.enum(['rcm_linux_bubblewrap', 'rcm_full_access_worker', 'existing_dev_harness']).optional(),
  status: z.enum(['queued', 'running', 'completed', 'failed', 'timed_out', 'cancelled', 'interrupted']),
  createdAt: z.number(), startedAt: z.number().nullable(), endedAt: z.number().nullable(), timeoutMs: z.number().int().nonnegative(),
  exitCode: z.number().nullable(), signal: z.string().nullable(), finalReport: z.string().optional(), failure: z.string().optional(),
  failureCode: z.string().max(128).optional(), failureStatus: z.number().int().min(100).max(599).optional(),
  nativeSessionId: z.string().regex(NATIVE_ID).optional(), requestKey: digest.optional(), fingerprint: digest,
  nativeModel: nativeModel.optional(), nativeModelState: nativeModelState.optional(),
  events: z.array(event).max(128), outputCapped: z.boolean(),
  changes: z.object({ before: snapshot.optional(), after: snapshot.optional() }).optional(),
})
export type DelegationTask = z.infer<typeof record>
export type DelegationEvent = z.infer<typeof event>
export type SnapshotDto = z.infer<typeof snapshot>

const agentSession = z.object({
  id: z.string().regex(SESSION_ID), principal: z.string().min(1).max(256),
  sharedWith: z.array(z.string().min(1).max(256)).max(64).refine(
    (clients) => new Set(clients).size === clients.length,
    { message: 'Duplicate shared Agent session client.' },
  ).optional(),
  binding: binding.optional(), workspaceId: z.string().regex(WORKSPACE_ID).optional(), cwd: z.string().max(4096).optional(),
  originalCwd: z.string().max(4096).optional(),
  harness: persistedHarness, model: z.string().min(1).max(256),
  agentPreset: z.string().max(64).optional(), reasoningEffort: z.string().max(32).optional(),
  isolation: z.enum(['rcm_linux_bubblewrap', 'rcm_full_access_worker', 'existing_dev_harness']),
  nativeId: z.string().regex(NATIVE_ID),
  nativeModel: nativeModel.optional(), nativeModelState: nativeModelState.optional(),
  modelLabelSource: z.enum(['new_session_selection', 'native_selection_at_adoption', 'native_unknown', 'legacy_default']).optional(),
  nativePermissions: nativePermissions.optional(),
  nativeAgentPreset: z.string().max(64).optional(),
  createdAt: z.number(), updatedAt: z.number(),
})
export type StoredAgentSession = z.infer<typeof agentSession>

async function checkPrivateDir(dir: string): Promise<void> {
  const info = await fs.lstat(dir)
  if (!info.isDirectory() || (process.platform !== 'win32' && (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0))) {
    throw new Error('Unsafe agent delegation directory.')
  }
}

async function privateDir(dir: string): Promise<void> {
  try { await fs.mkdir(dir, { mode: 0o700 }) } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err
  }
  await checkPrivateDir(dir)
}

/** Trusted control-plane task metadata is never mounted inside an adapter's app home. */
export class DelegationStore {
  private root?: string

  constructor(private readonly dataDir: string) {}

  private directory(kind: 'tasks' | 'sessions'): string {
    if (!this.root) throw new Error('Agent delegation store is not initialized.')
    return path.join(this.root, kind)
  }

  async init(maxRecords: number): Promise<DelegationTask[]> {
    const root = path.join(await fs.realpath(this.dataDir), 'agent-delegation')
    await privateDir(root)
    await privateDir(path.join(root, 'tasks'))
    await privateDir(path.join(root, 'sessions'))
    this.root = root
    const directory = this.directory('tasks')
    const tasks: DelegationTask[] = []
    for (const name of await fs.readdir(directory)) {
      if (!name.endsWith('.json') || !TASK_ID.test(name.slice(0, -5))) continue
      if (tasks.length >= maxRecords) throw new Error('Agent history exceeds the configured storage bound.')
      const file = path.join(directory, name)
      const info = await fs.lstat(file)
      if (!info.isFile()) throw new Error('Unsafe agent delegation record.')
      const flags = process.platform === 'win32' ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
      const handle = await fs.open(file, flags)
      try {
        const stat = await handle.stat()
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_RECORD_BYTES ||
            (process.platform !== 'win32' && (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0))) {
          throw new Error('Unsafe agent delegation record.')
        }
        const task = record.parse(JSON.parse(await handle.readFile('utf8')))
        if (`${task.id}.json` !== name) throw new Error('Mismatched agent delegation record.')
        tasks.push(task)
      } finally { await handle.close() }
    }
    return tasks
  }

  private sessionsFile(): string {
    if (!this.root) throw new Error('Agent delegation store is not initialized.')
    return path.join(this.root, 'sessions.json')
  }

  /** Load durable Agent session bindings, including adopted native sessions without a task yet. */
  async loadAgentSessions(maxRecords: number): Promise<StoredAgentSession[]> {
    const file = this.sessionsFile()
    let info
    try { info = await fs.lstat(file) } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return []
      throw error
    }
    if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_SESSION_INDEX_BYTES ||
        (process.platform !== 'win32' && (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0))) {
      throw new Error('Unsafe agent session index.')
    }
    const flags = process.platform === 'win32' ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    const handle = await fs.open(file, flags)
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_SESSION_INDEX_BYTES ||
          (process.platform !== 'win32' && (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0))) {
        throw new Error('Unsafe agent session index.')
      }
      const sessions = z.array(agentSession).max(maxRecords).parse(JSON.parse(await handle.readFile('utf8')))
      if (new Set(sessions.map(session => session.id)).size !== sessions.length ||
          new Set(sessions.map(session => `${session.harness}:${session.nativeId}`)).size !== sessions.length) {
        throw new Error('Duplicate agent session binding.')
      }
      return sessions
    } finally { await handle.close() }
  }

  /** Atomically replace the bounded Agent session binding index. */
  async saveAgentSessions(sessions: readonly StoredAgentSession[]): Promise<void> {
    if (sessions.length > 1024) throw new Error('Agent session history exceeds the configured storage bound.')
    const content = JSON.stringify(z.array(agentSession).max(1024).parse(sessions)) + '\n'
    if (Buffer.byteLength(content) > MAX_SESSION_INDEX_BYTES) throw new Error('Agent session index exceeds storage limit.')
    const file = this.sessionsFile()
    await withFileMutationQueue(file, async () => {
      if (await fs.realpath(path.dirname(file)) !== this.root) throw new Error('Unsafe agent session index directory.')
      await atomicWriteText(file, content, { mode: 0o600 })
    })
  }

  async sessionDirectory(sessionId: string, create: boolean): Promise<string> {
    if (!SESSION_ID.test(sessionId)) throw new Error('Invalid agent session ID.')
    const base = this.directory('sessions')
    if (await fs.realpath(base) !== base) throw new Error('Unsafe agent sessions directory.')
    const dir = path.join(base, sessionId)
    if (create) await fs.mkdir(dir, { mode: 0o700 })
    await checkPrivateDir(dir)
    return dir
  }

  async save(task: DelegationTask, create = false): Promise<void> {
    if (!TASK_ID.test(task.id)) throw new Error('Invalid agent task ID.')
    const content = JSON.stringify(task) + '\n'
    if (Buffer.byteLength(content) > MAX_RECORD_BYTES) throw new Error('Agent delegation record exceeds storage limit.')
    const directory = this.directory('tasks')
    const file = path.join(directory, `${task.id}.json`)
    await withFileMutationQueue(file, async () => {
      if (await fs.realpath(directory) !== directory) throw new Error('Unsafe agent task records directory.')
      await atomicWriteText(file, content, { mode: 0o600, exclusive: create })
    })
  }
}
