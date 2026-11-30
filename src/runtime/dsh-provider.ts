/**
 * DSH Coding Bridge RuntimeProvider (MCP-over-stdio bridge inspired by official DSH cua-mcp).
 * Connects to an administrator-selected DSH stdio bridge command with an isolated DSH_HOME,
 * strips escalation fields (sandbox_permissions, justification), and projects DSH registry tools.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ServerConfig } from '../config.js'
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

  constructor(
    private readonly config: Pick<
      ServerConfig,
      'runtimeInstallPath' | 'runtimePreset' | 'execBackend' | 'deploymentProfile'
    >,
  ) {}

  private resolveLaunch(): { command: string; args: string[] } | null {
    const target = this.config.runtimeInstallPath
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

  private async withBridgeClient<T>(workspaceDir: string, fn: (client: Client) => Promise<T>): Promise<T> {
    const launch = this.resolveLaunch()
    if (!launch) {
      throw new Error(`DSH bridge executable not found at "${this.config.runtimeInstallPath}".`)
    }
    const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'rcm-dsh-home-'))
    const transport = new StdioClientTransport({
      command: launch.command,
      args: launch.args,
      cwd: workspaceDir,
      env: {
        PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
        LANG: process.env.LANG ?? 'C.UTF-8',
        HOME: workspaceDir,
        DSH_HOME: dshHome,
        DSH_WORKSPACE: workspaceDir,
        ...(this.config.runtimePreset ? { DSH_PRESET: this.config.runtimePreset } : {}),
      },
    })
    const client = new Client({ name: 'remote-coding-mcp-dsh-bridge', version: '0.3.0' }, { capabilities: {} })
    try {
      await client.connect(transport)
      return await fn(client)
    } finally {
      await client.close().catch(() => {})
      fs.rmSync(dshHome, { recursive: true, force: true })
    }
  }

  async probe(): Promise<RuntimeProbe> {
    const launch = this.resolveLaunch()
    if (!launch) {
      return {
        id: 'dsh',
        available: false,
        status: 'unavailable',
        version: null,
        installPath: this.config.runtimeInstallPath || null,
        supportedModes: ['native'],
        isolationModes: ['development'],
        reason: 'DSH coding bridge executable not found.',
        warnings: [],
      }
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rcm-dsh-probe-'))
    try {
      const tools = await this.withBridgeClient(tmp, (c) => c.listTools())
      return {
        id: 'dsh',
        available: tools.tools.length > 0,
        status: 'experimental',
        version: 'bridge-stdio',
        installPath: this.config.runtimeInstallPath,
        supportedModes: ['native'],
        isolationModes: ['development'],
        warnings: ['DSH coding bridge is experimental; live dsh + Pareto preset verification is required before production use.'],
      }
    } catch (err) {
      return {
        id: 'dsh',
        available: false,
        status: 'experimental',
        version: null,
        installPath: this.config.runtimeInstallPath,
        supportedModes: ['native'],
        isolationModes: ['development'],
        reason: err instanceof Error ? err.message : String(err),
        warnings: [],
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  }

  async describeTools(mode: RuntimeToolMode): Promise<RuntimeToolDefinition[]> {
    if (mode !== 'native') throw new Error('DshBridgeProvider supports mode="native" only.')
    if (this.cachedTools) return this.cachedTools
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rcm-dsh-desc-'))
    try {
      const listed = await this.withBridgeClient(tmp, (c) => c.listTools())
      this.cachedTools = listed.tools.map((t) => ({
        name: t.name,
        title: t.title ?? t.name,
        description: t.description ?? '',
        parameters: stripDshEscalationSchema((t.inputSchema ?? { type: 'object', properties: {} }) as Record<string, unknown>),
        annotations: {
          readOnlyHint: t.annotations?.readOnlyHint === true,
          destructiveHint: t.annotations?.destructiveHint !== false,
          idempotentHint: t.annotations?.idempotentHint === true,
          openWorldHint: false,
        },
        sourceProvider: 'dsh',
        sourceVersion: this.config.runtimePreset ? `bridge(${this.config.runtimePreset})` : 'bridge',
      }))
      return this.cachedTools
    } finally {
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
      const result = await this.withBridgeClient(handle.checkoutDir, (c) =>
        c.callTool({ name: call.name, arguments: cleanArgs }),
      )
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
      return {
        isError: true,
        content: [{ type: 'text', text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
      }
    }
  }

  async close(_handle: RuntimeHandle): Promise<void> {}
}
