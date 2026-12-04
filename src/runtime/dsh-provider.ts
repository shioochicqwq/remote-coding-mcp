/**
 * DSH Coding Bridge RuntimeProvider (MCP-over-stdio bridge inspired by official DSH cua-mcp).
 * Maintains a persistent per-workspace stdio MCP bridge with an isolated DSH_HOME,
 * strips escalation fields (sandbox_permissions, justification), and validates readiness
 * via real initialize + tools/list handshakes.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import fs from 'node:fs'
import path from 'node:path'
import type { ServerConfig } from '../config.js'
import { launchIdentity, workerTempDir } from './worker-launch.js'
import type {
  AuthorizedWorkspaceContext,
  RuntimeContentBlock,
  RuntimeHandle,
  RuntimeProbe,
  RuntimeProvider,
  RuntimeResult,
  RuntimeToolCall,
  RuntimeToolDefinition,
  RuntimeToolMode,
} from './provider.js'

const ESCALATION_FIELDS = new Set(['sandbox_permissions', 'justification'])
const BRIDGE_READY_TIMEOUT_MS = 15_000
const ISOLATION_MODES = ['development', 'full-access'] as const

interface DshBridgeSession {
  workspaceId: string
  workspaceDir: string
  client: Client
  transport: StdioClientTransport
  dshHome: string
}

export function stripDshEscalationSchema(schema: Record<string, unknown>): {
  type: 'object'
  properties: Record<string, unknown>
  required?: string[]
} {
  const rawProps = (schema.properties && typeof schema.properties === 'object'
    ? schema.properties
    : {}) as Record<string, unknown>
  const properties: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(rawProps)) {
    if (!ESCALATION_FIELDS.has(k)) properties[k] = v
  }
  const required = Array.isArray(schema.required)
    ? schema.required.filter((r): r is string => typeof r === 'string' && !ESCALATION_FIELDS.has(r))
    : undefined
  return { type: 'object', properties, ...(required && required.length > 0 ? { required } : {}) }
}

export class DshBridgeProvider implements RuntimeProvider {
  readonly id = 'dsh' as const
  private cachedTools: RuntimeToolDefinition[] | null = null
  private readonly sessions = new Map<string, DshBridgeSession>()

  constructor(
    private readonly config: Pick<
      ServerConfig,
      'runtimeInstallPath' | 'runtimeInstallPaths' | 'runtimePreset' | 'execBackend' | 'deploymentProfile'
    > & Partial<Pick<ServerConfig, 'dshBridgeEnv' | 'workerIdentity'>>,
  ) {}

  private get installPath(): string {
    return this.config.runtimeInstallPaths?.dsh ?? this.config.runtimeInstallPath
  }

  private resolveLaunch(): { command: string; args: string[] } | null {
    const target = this.installPath
    if (!target || !path.isAbsolute(target) || !fs.existsSync(target)) return null
    if (target.endsWith('.js') || target.endsWith('.mjs') || target.endsWith('.cjs')) {
      return {
        command: process.execPath,
        args: [target, ...(this.config.runtimePreset ? ['--preset', this.config.runtimePreset] : [])],
      }
    }
    return {
      command: target,
      args: ['--profile', 'rcm-coding-mcp', ...(this.config.runtimePreset ? ['--preset', this.config.runtimePreset] : [])],
    }
  }

  private async connectSession(workspaceId: string, workspaceDir: string): Promise<DshBridgeSession> {
    const existing = this.sessions.get(workspaceId)
    if (existing) return existing

    const launch = this.resolveLaunch()
    if (!launch) {
      throw new Error(`DSH bridge executable not found at "${this.installPath}".`)
    }
    const dshHome = fs.mkdtempSync(path.join(workerTempDir(this.config.workerIdentity), 'rcm-dsh-home-'))
    const invocation = launchIdentity(this.config.workerIdentity, launch.command, launch.args, {
      cwd: workspaceDir,
      env: {
        PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
        LANG: process.env.LANG ?? 'C.UTF-8',
        HOME: workspaceDir,
        DSH_HOME: dshHome,
        DSH_WORKSPACE: workspaceDir,
        ...(this.config.dshBridgeEnv?.DSH_CLI_PATH ? { DSH_CLI_PATH: this.config.dshBridgeEnv.DSH_CLI_PATH } : {}),
        ...(this.config.dshBridgeEnv?.DSH_PARETO_PATH ? { DSH_PARETO_PATH: this.config.dshBridgeEnv.DSH_PARETO_PATH } : {}),
        ...(this.config.dshBridgeEnv?.DSH_NODE_PATH ? { DSH_NODE_PATH: this.config.dshBridgeEnv.DSH_NODE_PATH } : {}),
        ...(this.config.runtimePreset ? { DSH_PRESET: this.config.runtimePreset } : {}),
      },
    })
    const transport = new StdioClientTransport({ command: invocation.file, args: invocation.args, cwd: invocation.cwd, env: invocation.env as Record<string, string> })
    const client = new Client({ name: 'remote-coding-mcp-dsh-bridge', version: '0.5.1' }, { capabilities: {} })
    const session: DshBridgeSession = { workspaceId, workspaceDir, client, transport, dshHome }
    transport.onclose = () => {
      if (this.sessions.get(workspaceId) === session) {
        this.sessions.delete(workspaceId)
        fs.rmSync(dshHome, { recursive: true, force: true })
      }
    }
    try {
      await client.connect(transport, { timeout: BRIDGE_READY_TIMEOUT_MS })
      this.sessions.set(workspaceId, session)
      return session
    } catch (err) {
      await client.close().catch(() => {})
      fs.rmSync(dshHome, { recursive: true, force: true })
      throw err
    }
  }

  private async closeSession(workspaceId: string): Promise<void> {
    const session = this.sessions.get(workspaceId)
    if (!session) return
    this.sessions.delete(workspaceId)
    await session.client.close().catch(() => {})
    fs.rmSync(session.dshHome, { recursive: true, force: true })
  }

  async probe(): Promise<RuntimeProbe> {
    const launch = this.resolveLaunch()
    if (!launch) {
      return {
        id: 'dsh',
        available: false,
        status: 'unavailable',
        version: null,
        installPath: this.installPath || null,
        supportedModes: ['native'],
        isolationModes: [...ISOLATION_MODES],
        reason: 'DSH coding bridge executable not found.',
        warnings: [],
      }
    }
    const tmp = fs.mkdtempSync(path.join(workerTempDir(this.config.workerIdentity), 'rcm-dsh-probe-'))
    const probeKey = `__probe_${Date.now()}`
    try {
      const session = await this.connectSession(probeKey, tmp)
      const listed = await session.client.listTools(undefined, { timeout: BRIDGE_READY_TIMEOUT_MS })
      const ready = listed.tools.length > 0
      return {
        id: 'dsh',
        available: ready,
        status: ready ? 'experimental' : 'unavailable',
        version: 'bridge-stdio',
        installPath: this.installPath,
        supportedModes: ['native'],
        isolationModes: [...ISOLATION_MODES],
        ...(ready ? {} : { reason: 'DSH coding bridge completed initialize but returned zero tools.' }),
        warnings: ['DSH runs local tools without bubblewrap; the preview bridge exposes foreground commands only.'],
      }
    } catch (err) {
      return {
        id: 'dsh',
        available: false,
        status: 'unavailable',
        version: null,
        installPath: this.installPath,
        supportedModes: ['native'],
        isolationModes: [...ISOLATION_MODES],
        reason: err instanceof Error ? err.message : String(err),
        warnings: [],
      }
    } finally {
      await this.closeSession(probeKey)
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  }

  async describeTools(mode: RuntimeToolMode): Promise<RuntimeToolDefinition[]> {
    if (mode !== 'native') throw new Error('DshBridgeProvider supports mode="native" only.')
    if (this.cachedTools) return this.cachedTools
    const tmp = fs.mkdtempSync(path.join(workerTempDir(this.config.workerIdentity), 'rcm-dsh-desc-'))
    const descKey = `__desc_${Date.now()}`
    try {
      const session = await this.connectSession(descKey, tmp)
      const listed = await session.client.listTools(undefined, { timeout: BRIDGE_READY_TIMEOUT_MS })
      if (listed.tools.length === 0) throw new Error('DSH coding bridge returned no tools.')
      this.cachedTools = listed.tools.map((t) => ({
        name: t.name,
        title: t.title ?? t.name,
        description: t.description ?? '',
        parameters: stripDshEscalationSchema((t.inputSchema ?? { type: 'object', properties: {} }) as Record<string, unknown>),
        annotations: {
          readOnlyHint: t.annotations?.readOnlyHint === true,
          destructiveHint: t.annotations?.destructiveHint !== false,
          idempotentHint: t.annotations?.idempotentHint === true,
          openWorldHint: t.annotations?.openWorldHint === true,
        },
        sourceProvider: 'dsh',
        sourceVersion: this.config.runtimePreset ? `bridge(${this.config.runtimePreset})` : 'bridge',
      }))
      return this.cachedTools
    } finally {
      await this.closeSession(descKey)
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  }

  async openWorkspace(ctx: AuthorizedWorkspaceContext): Promise<RuntimeHandle> {
    return {
      providerId: 'dsh',
      workspaceId: ctx.workspaceId,
      checkoutDir: ctx.checkoutDir,
      readOnly: ctx.readOnly,
    }
  }

  async call(handle: RuntimeHandle, call: RuntimeToolCall): Promise<RuntimeResult> {
    const forbidden = Object.keys(call.arguments).filter((k) => ESCALATION_FIELDS.has(k))
    if (forbidden.length > 0) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Error: Escalation fields (${forbidden.join(', ')}) are forbidden through Remote Coding MCP.` }],
      }
    }
    const cleanArgs = { ...call.arguments }
    delete cleanArgs.workspace_id
    try {
      const session = await this.connectSession(handle.workspaceId, handle.checkoutDir)
      const result = await session.client.callTool({ name: call.name, arguments: cleanArgs })
      const content: RuntimeContentBlock[] = []
      const rawBlocks = Array.isArray(result.content) ? result.content : []
      for (const b of rawBlocks as Array<{ type?: string; text?: string; data?: string; mimeType?: string }>) {
        if (b.type === 'text' && typeof b.text === 'string') content.push({ type: 'text', text: b.text })
        else if (b.type === 'image' && typeof b.data === 'string' && typeof b.mimeType === 'string') {
          content.push({ type: 'image', data: b.data, mimeType: b.mimeType })
        }
      }
      if (content.length === 0) content.push({ type: 'text', text: '(empty output)' })
      return { content, ...(result.isError ? { isError: true } : {}) }
    } catch (err) {
      await this.closeSession(handle.workspaceId)
      return {
        isError: true,
        content: [{ type: 'text', text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
      }
    }
  }

  async close(_handle: RuntimeHandle): Promise<void> {}

  async shutdown(): Promise<void> {
    for (const key of [...this.sessions.keys()]) {
      await this.closeSession(key)
    }
  }
}
