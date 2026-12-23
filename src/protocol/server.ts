import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { diskVolumes, topWorkspaceUsage } from '../runtime/disk.js'
import type { AgentManager } from '../delegation/manager.js'
import { AGENT_TOOL_NAMES, registerAgentTools } from '../delegation/tools.js'
import { listDevSessions } from '../delegation/dev-bridge.js'
import { registerDevSessionHistoryTool } from '../delegation/history.js'
import { registerDevSessionReadTool } from '../delegation/session-files.js'
import { isDevSessionClient, SERVICE_VERSION, type ServerConfig } from '../config.js'
import type { McpAuthorization } from '../auth/oauth.js'
import type { WorkspaceFileOperation } from '../runtime/file-worker.js'
import { runWorkspaceFileOperationResult, type WorkspaceFileResult } from '../runtime/sandbox-runner.js'
import { GitHubClient } from '../github/client.js'
import { type ExecResult, JobManager } from '../runtime/job-manager.js'
import {
  batchEditWorkspaceFile,
  grepWorkspace,
  readWorkspaceFileContent,
  writeWorkspaceFile,
} from '../runtime/local-tools.js'
import { EditError } from '../runtime/pareto-edit.js'
import type { RuntimeProviderId, RuntimeToolDefinition } from '../runtime/provider.js'
import type { RuntimePool } from '../runtime/registry.js'
import type { StateStore } from '../workspace/store.js'
import { WorkspaceManager } from '../workspace/manager.js'

export const SERVER_INSTRUCTIONS = [
  'Reuse a workspace with list_workspaces or create one with open_workspace. Use its workspace_id for local tools.',
  'Use grep to locate code, read to inspect it, batch_edit for exact changes, and write for new files.',
  'Use exec for tests and local Git. Poll job_status with the returned job_id and next_cursor; let an active job finish before editing its workspace.',
  'The sandbox has no general network or GitHub credentials. For dependency installation only, exec accepts network="dependencies" to reach allowlisted package registries; otherwise preinstall dependencies. Full-access hosts still have host networking, so the proxy there is advisory rather than enforced.',
  'Use push_branch to publish commits from the assigned branch, and github_* for GitHub API operations.',
].join(' ')

function textOk(text: string) {
  return { content: [{ type: 'text' as const, text }] }
}

function fileResultOk(result: WorkspaceFileResult) {
  if (result.image) {
    return {
      content: [
        { type: 'text' as const, text: result.text },
        { type: 'image' as const, data: result.image.data, mimeType: result.image.mimeType },
      ],
    }
  }
  return textOk(result.text)
}

function textErr(err: unknown) {
  const msg = err instanceof Error ? err.message : String(err)
  const details = err instanceof EditError
    ? `\nerror_code: ${err.code}${err.opIndex === undefined ? '' : `\nedit_number: ${err.opIndex + 1}`}`
    : ''
  return { isError: true, content: [{ type: 'text' as const, text: `Error: ${msg}${details}` }] }
}

function formatExecResult(res: ExecResult): string {
  const { job } = res
  const lines = [
    `job_id: ${job.id}`,
    `workspace_id: ${job.workspaceId}`,
    `status: ${job.status}`,
    `exit_code: ${job.exitCode === null ? 'null' : job.exitCode}`,
    `next_cursor: ${res.nextCursor}`,
    `has_more: ${res.truncated}`,
    `output_capped: ${res.outputCapped}`,
  ]
  if (job.signal) lines.push(`signal: ${job.signal}`)
  lines.push(`bytes: ${res.cursor}-${res.nextCursor} of ${res.totalBytes}`)
  if (res.truncated) {
    lines.push(`continuation: call job_status with job_id="${job.id}" and cursor=${res.nextCursor}`)
  } else if (job.status === 'running') {
    lines.push(`continuation: still running; poll job_status with job_id="${job.id}" and cursor=${res.nextCursor}`)
  }
  lines.push('--- output ---')
  lines.push(res.output || '(no output in this window)')
  return lines.join('\n')
}


// Avoids quadratic TS type instantiation on @modelcontextprotocol/sdk's Zod v3/v4 union generics.
type ToolMeta = {
  title: string
  description: string
  inputSchema?: Record<string, z.ZodTypeAny> | z.ZodObject
  annotations: {
    readOnlyHint: boolean
    destructiveHint: boolean
    idempotentHint: boolean
    openWorldHint: boolean
  }
}

type ToolHandler = (args: any, extra: { signal: AbortSignal }) => Promise<ReturnType<typeof textOk> | ReturnType<typeof fileResultOk> | ReturnType<typeof textErr>>

function jsonSchemaPropertyToZod(schema: Record<string, unknown>, required: boolean): z.ZodTypeAny {
  const desc = typeof schema.description === 'string' ? schema.description : undefined
  let base: z.ZodTypeAny
  if (Array.isArray(schema.enum) && schema.enum.length > 0 && schema.enum.every((v) => typeof v === 'string')) {
    base = z.enum(schema.enum as [string, ...string[]])
  } else if (schema.type === 'string') {
    base = z.string()
  } else if (schema.type === 'number') {
    base = z.number()
  } else if (schema.type === 'integer') {
    base = z.number().int()
  } else if (schema.type === 'boolean') {
    base = z.boolean()
  } else if (schema.type === 'array') {
    const items = (schema.items && typeof schema.items === 'object' ? schema.items : { type: 'string' }) as Record<string, unknown>
    base = z.array(jsonSchemaPropertyToZod(items, true))
  } else if (schema.type === 'object') {
    const props = (schema.properties && typeof schema.properties === 'object' ? schema.properties : {}) as Record<string, Record<string, unknown>>
    const reqSet = new Set(Array.isArray(schema.required) ? schema.required.filter((r): r is string => typeof r === 'string') : [])
    const shape: Record<string, z.ZodTypeAny> = {}
    for (const [k, v] of Object.entries(props)) {
      shape[k] = jsonSchemaPropertyToZod(v, reqSet.has(k))
    }
    base = z.object(shape)
  } else {
    base = z.string()
  }
  const withOpt = required ? base : base.optional()
  return desc ? withOpt.describe(desc) : withOpt
}

function buildExternalToolInputSchema(def: RuntimeToolDefinition): Record<string, z.ZodTypeAny> {
  const shape: Record<string, z.ZodTypeAny> = {
    workspace_id: z.string().min(1).describe('Target workspace ID.'),
  }
  const reqSet = new Set(def.parameters.required ?? [])
  for (const [key, rawProp] of Object.entries(def.parameters.properties ?? {})) {
    if (key === 'workspace_id') continue
    if (rawProp && typeof rawProp === 'object') {
      shape[key] = jsonSchemaPropertyToZod(rawProp as Record<string, unknown>, reqSet.has(key))
    }
  }
  return shape
}

export interface McpAppDeps {
  config: ServerConfig
  store?: StateStore
  workspaces: WorkspaceManager
  jobs: JobManager
  github: GitHubClient
  runtimes?: RuntimePool
  agents?: AgentManager
  /** Active harness for this MCP endpoint or session; exposes only this harness's tool catalog. */
  activeProvider?: RuntimeProviderId
  /** Optional MCP session ID for per-session dynamic harness mounting. */
  sessionId?: string
  /** Callback to mount a harness onto the current dynamic MCP session when opening a workspace. */
  onMountHarness?: (provider: RuntimeProviderId, workspaceId: string) => { mounted: boolean; catalogSwitched: boolean }
}

export function createMcpServer(deps: McpAppDeps, access: McpAuthorization): McpServer {
  const server = new McpServer(
    { name: 'remote-coding-mcp', version: SERVICE_VERSION },
    { instructions: deps.config.deploymentProfile === 'preview'
      ? 'Read-only deployment preview. Only workspace listing is available; command execution and GitHub operations are disabled.'
      : SERVER_INSTRUCTIONS + (deps.agents ? ' Use agent_capabilities and agent_submit for delegated implementation on an accessible workspace; poll agent_status and review independently.' : '') },
  )
  const activeProvider: RuntimeProviderId = deps.activeProvider ?? deps.config.runtimeProvider
  const activeExternal = activeProvider === 'native' ? undefined : deps.runtimes?.get(activeProvider)
  function addTool(name: string, meta: ToolMeta, handler: ToolHandler): void {
    // Reserve the removed inference name and Agent control-plane names even if an external harness advertises it.
    if (name === 'call_model' || AGENT_TOOL_NAMES.has(name)) return
    if (deps.config.deploymentProfile === 'preview' && name !== 'list_workspaces') return
    if (!access.canWrite && !meta.annotations.readOnlyHint) return
    ;(server.registerTool as Function)(name, meta, handler)
  }
  async function fileOperationResult(workspaceId: string, input: WorkspaceFileOperation): Promise<WorkspaceFileResult> {
    return deps.workspaces.withAuthorizedWorkspace(workspaceId, access.principal, async (ws) => {
      const bound = ws.runtimeProvider ?? 'native'
      if (bound !== activeProvider) {
        throw new Error(`Workspace "${ws.id}" is bound to runtime_provider="${bound}", not "${activeProvider}". Connect to /mcp/${bound} to use its tool catalog.`)
      }
      if (deps.config.deploymentProfile === 'isolated' && (deps.config.execBackend === 'sandbox' || deps.config.workerIdentity)) {
        return runWorkspaceFileOperationResult(ws.checkoutDir, input, deps.config.workerIdentity ? deps.config.workspaceDir : undefined)
      }
      const operation = { ...input, workspaceRoot: ws.checkoutDir }
      switch (operation.kind) {
        case 'usage': return { text: JSON.stringify(await topWorkspaceUsage(ws.checkoutDir)) }
        case 'read': return readWorkspaceFileContent(operation)
        case 'grep': return { text: await grepWorkspace(operation) }
        case 'edit': return { text: await batchEditWorkspaceFile(operation) }
        case 'write': return { text: await writeWorkspaceFile(operation) }
      }
    })
  }
  async function fileOperation(workspaceId: string, input: WorkspaceFileOperation): Promise<string> {
    return (await fileOperationResult(workspaceId, input)).text
  }

  const principal = access.principal
  if (deps.agents && principal && deps.config.authMode === 'oauth21' && deps.config.deploymentProfile === 'isolated') {
    registerAgentTools(server, deps.agents, principal, access.canWrite)
    if (isDevSessionClient(deps.config, principal)) {
      addTool(
        'agent_dev_sessions',
        {
          title: 'List Dev DSH Sessions',
          description: 'Read-only metadata for sessions visible to the owner-authorized dev DSH Web harness. Returns native session IDs for agent_adopt. `model` is the current DSH selection from `modelSelection.next`; `model_state` also reports the last-used route, whether the current route is a pending selection or last request, and explicit source/freshness/as-of-seq. `cwd` is the effective DSH working directory and `original_cwd` is the immutable Session header path; neither authorizes an RCM workspace. `busy` means a running turn or a queued user prompt; `pending_input` is reported only while a turn is running, because DSH may retain an answered or timed-out owner-input request in its remote-event gateway after the turn ends. Never returns prompts, transcripts, tool output, or credentials.',
          inputSchema: {
            limit: z.number().int().min(1).max(50).optional().describe('Maximum sessions to return (default 20).'),
            offset: z.number().int().min(0).max(100000).optional().describe('Zero-based session offset for pagination (default 0).'),
            include_subagent: z.boolean().optional().describe('Include subagent sessions (default false).'),
            include_blank: z.boolean().optional().describe('Include blank sessions with no turn (default false).'),
            include_temporary: z.boolean().optional().describe('Include sessions whose cwd is under /tmp, /var/tmp, or /dev/shm (default false).'),
          },
          annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        },
        async (args) => {
          try {
            const page = await listDevSessions(deps.config.agentDevBridge!.socketPath, {
              limit: args.limit, offset: args.offset, includeSubagent: args.include_subagent === true,
              includeBlank: args.include_blank === true, includeTemporary: args.include_temporary === true,
            })
            return textOk(JSON.stringify({ ...page, filters: {
              include_subagent: args.include_subagent === true, include_blank: args.include_blank === true,
              include_temporary: args.include_temporary === true,
            } }, null, 2))
          } catch (err) { return textErr(err) }
        },
      )
    }
    // Direct registration: `agent_history` is reserved in AGENT_TOOL_NAMES, so
    // addTool would refuse it. The helper applies the same dev-session allowlist
    // and only exposes read-only access, so mcp:read is sufficient.
    registerDevSessionHistoryTool(server, deps.config, principal)
    registerDevSessionReadTool(server, deps.config, principal)
  }
  // ── 1. Workspace Management ──────────────────────────────────────────────

  addTool(
    'open_workspace',
    {
      title: 'Open Workspace',
      description:
        'Clone an authorized GitHub repository into a new persistent isolated workspace and check out a dedicated task branch. Returns workspace_id for all subsequent local operations.',
      inputSchema: {
        repository: z.string().min(3).describe('Authorized GitHub repository in owner/repo format.'),
        task: z.string().min(1).describe('Short description of the coding task for this workspace.'),
        base_ref: z.string().optional().describe('Optional base branch, tag, or commit SHA.'),
        branch: z.string().optional().describe('Optional task branch slug. Isolated deployments assign task/<workspace_id>[/<slug>].'),
        runtime_provider: z
          .enum(['auto', 'native', 'pi', 'dsh', 'codex'])
          .optional()
          .describe('Optional coding harness to bind to this workspace ("auto" assigns the least-loaded enabled harness and mounts it onto the current session; defaults to the active endpoint/session harness; cannot be changed in place).'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        const autoAssigned = args.runtime_provider === 'auto'
        const resolvedProvider: RuntimeProviderId = autoAssigned
          ? deps.runtimes
            ? await deps.runtimes.selectAutoProvider(access.principal)
            : 'native'
          : ((args.runtime_provider as RuntimeProviderId | undefined) ?? activeProvider)
        const ws = await deps.workspaces.openWorkspace({
          repository: args.repository,
          task: args.task,
          baseRef: args.base_ref,
          branch: args.branch,
          principal: access.principal,
          runtimeProvider: resolvedProvider,
          validateRuntimeProvider: deps.runtimes
            ? (provider) => deps.runtimes!.assertProviderAvailable(provider)
            : async (provider) => {
                if (provider !== 'native') throw new Error(`Runtime provider "${provider}" is not enabled on this server.`)
              },
        })
        const bound = (ws.runtimeProvider ?? 'native') as RuntimeProviderId
        const mountResult = deps.onMountHarness?.(bound, ws.id)
        return textOk(
          JSON.stringify(
            {
              workspace_id: ws.id,
              repository: ws.repository,
              base_ref: ws.baseRef,
              base_commit: ws.baseCommit,
              branch: ws.branch,
              task: ws.task,
              runtime_provider: bound,
              auto_assigned: autoAssigned,
              mcp_endpoint: `/mcp/${bound}`,
              mounted_to_session: mountResult?.mounted ?? false,
              catalog_switched: mountResult?.catalogSwitched ?? false,
              ...(mountResult?.catalogSwitched
                ? { hint: `Session mounted to "${bound}". Refresh tools/list on this session (or use /mcp/${bound}) to call its unprefixed native tools.` }
                : {}),
              created_at: new Date(ws.createdAt).toISOString(),
            },
            null,
            2,
          ),
        )
      } catch (err) {
        return textErr(err)
      }
    },
  )

  addTool(
    'list_workspaces',
    {
      title: 'List Workspaces',
      description:
        'List active persistent workspaces. Set include_archived to find archived workspaces; their files and sessions are retained.',
      inputSchema: { include_archived: z.boolean().optional() },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const list = await deps.workspaces.listWorkspaces(access.principal, args.include_archived ?? false)
        const summary = list.map((ws) => ({
          workspace_id: ws.id,
          repository: ws.repository,
          branch: ws.branch,
          base_commit: ws.baseCommit.slice(0, 10),
          task: ws.task,
          group: ws.group,
          archived_at: ws.archivedAt === undefined ? null : new Date(ws.archivedAt).toISOString(),
          runtime_provider: ws.runtimeProvider ?? 'native',
          updated_at: new Date(ws.updatedAt).toISOString(),
        }))
        return textOk(JSON.stringify({ count: summary.length, workspaces: summary }, null, 2))
      } catch (err) {
        return textErr(err)
      }
    },
  )

  addTool(
    'workspace_status',
    {
      title: 'Workspace Status',
      description:
        'Return Git status or, with storage set, a no-write disk capacity/breakdown report (no Git or job required).',
      inputSchema: {
        workspace_id: z.string().min(1).describe('Workspace ID from open_workspace or list_workspaces.'),
        compare_published: z.boolean().optional().describe('Compare HEAD against the assigned published branch; counts are unknown if its tip is not in the checkout.'),
        storage: z.enum(['capacity','breakdown']).optional().describe('Skip Git; inspect volume capacity or add a bounded allocated-byte inventory (not a deletion list).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        if (args.storage) {
          await deps.workspaces.requireWorkspace(args.workspace_id, access.principal)
          const volumes = await diskVolumes(deps.config.workspaceDir, deps.config.dataDir)
          if (args.storage === 'capacity') return textOk(JSON.stringify({ volumes }))
          // Inventory can be busy or unavailable when under pressure. Capacity never needs a job.
          try {
            const usage = JSON.parse(await fileOperation(args.workspace_id, { kind: 'usage' }))
            return textOk(JSON.stringify({ volumes, usage }))
          } catch {
            return textOk(JSON.stringify({ volumes, usage:null, breakdownUnavailable:true }))
          }
        }
        const st = await deps.workspaces.getWorkspaceStatus(args.workspace_id, access.principal, args.compare_published)
        return textOk(
          [
            `workspace_id: ${st.workspace.id}`,
            `repository: ${st.workspace.repository}`,
            `task: ${st.workspace.task}`,
            `runtime_provider: ${st.workspace.runtimeProvider ?? 'native'}`,
            `branch: ${st.currentBranch} (assigned: ${st.workspace.branch})`,
            `head: ${st.headCommit} | base: ${st.workspace.baseCommit.slice(0, 10)} (${st.aheadBehind})`,
            `dirty: ${st.dirty}`,
            `archived: ${st.workspace.archivedAt !== undefined}`,
            ...(st.published ? [`published: ${JSON.stringify(st.published)}`] : []),
            '--- git status --porcelain ---',
            st.shortStatus || '(clean)',
            '--- recent commits ---',
            st.recentCommits || '(none)',
          ].join('\n'),
        )
      } catch (err) {
        return textErr(err)
      }
    },
  )

  addTool(
    'workspace_manage',
    {
      title: 'Manage Workspace',
      description: 'Rename, group, archive, restore, or fast-forward an accessible workspace. Archive only hides it from default lists; it never deletes files. Sync only fast-forwards a clean checkout.',
      inputSchema: {
        workspace_id: z.string().min(1),
        action: z.enum(['rename', 'group', 'archive', 'restore', 'sync']),
        value: z.string().max(160).optional().describe('Display name or group; empty group clears its label.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async args => {
      try {
        if (args.action === 'sync') {
          const result = await deps.workspaces.withAuthorizedWorkspace(args.workspace_id, access.principal,
            ws => deps.workspaces.syncAssignedBranch(ws))
          return textOk(JSON.stringify(result, null, 2))
        }
        const ws = await deps.workspaces.manageWorkspace(args.workspace_id, access.principal, args)
        return textOk(JSON.stringify({ workspace_id: ws.id, task: ws.task, group: ws.group ?? null,
          archived_at: ws.archivedAt === undefined ? null : new Date(ws.archivedAt).toISOString() }, null, 2))
      } catch (err) { return textErr(err) }
    },
  )

  // ── 2. Single-Harness Coding Toolset (Unprefixed, Bound to activeProvider) ─
  if (activeExternal) {
    for (const extTool of activeExternal.tools) {
      if (activeExternal.id === 'codex' && extTool.name === 'exec_command') {
        addTool(
          extTool.name,
          {
            title: extTool.title,
            description: extTool.description,
            inputSchema: buildExternalToolInputSchema(extTool),
            annotations: extTool.annotations,
          },
          async (args) => {
            try {
              const ws = await deps.workspaces.requireWorkspace(args.workspace_id, access.principal)
              const bound = ws.runtimeProvider ?? 'native'
              if (bound !== 'codex') {
                throw new Error(`Workspace "${ws.id}" is bound to runtime_provider="${bound}", not "codex". Connect to /mcp/${bound}.`)
              }
              const codex = deps.runtimes!.getCodex()
              if (!codex) throw new Error('Codex provider is not enabled.')
              const res = await codex.execCommand({
                workspaceId: ws.id,
                command: String(args.command ?? ''),
                cwd: typeof args.cwd === 'string' ? args.cwd : undefined,
                stdinOpen: args.stdin_open === true,
                timeoutMs: typeof args.timeout_ms === 'number' ? args.timeout_ms : undefined,
                syncWaitMs: typeof args.sync_wait_ms === 'number' ? args.sync_wait_ms : undefined,
                maxBytes: typeof args.max_output_bytes === 'number' ? args.max_output_bytes : undefined,
                principal: access.principal,
              })
              return textOk(formatExecResult(res))
            } catch (err) {
              return textErr(err)
            }
          },
        )
        continue
      }
      if (activeExternal.id === 'codex' && extTool.name === 'write_stdin') {
        const schema = buildExternalToolInputSchema(extTool)
        delete schema.workspace_id
        addTool(
          extTool.name,
          {
            title: extTool.title,
            description: extTool.description,
            inputSchema: schema,
            annotations: extTool.annotations,
          },
          async (args) => {
            try {
              const codex = deps.runtimes!.getCodex()
              if (!codex) throw new Error('Codex provider is not enabled.')
              if (args.terminate && (args.stdin !== undefined || args.close_stdin)) {
                throw new Error('Cannot combine terminate=true with stdin or close_stdin.')
              }
              const res = args.terminate
                ? await codex.cancelJob(args.job_id, access.principal, args.cursor, args.max_output_bytes)
                : args.stdin !== undefined || args.close_stdin
                  ? await codex.writeJobStdin({
                      jobId: args.job_id,
                      stdin: args.stdin,
                      closeStdin: args.close_stdin,
                      waitMs: args.wait_ms,
                      cursor: args.cursor,
                      maxBytes: args.max_output_bytes,
                      principal: access.principal,
                    })
                  : await codex.readJobWindow(args.job_id, args.cursor, args.max_output_bytes, access.principal)
              return textOk(formatExecResult(res))
            } catch (err) {
              return textErr(err)
            }
          },
        )
        continue
      }

      addTool(
        extTool.name,
        {
          title: extTool.title,
          description: extTool.description,
          inputSchema: buildExternalToolInputSchema(extTool),
          annotations: extTool.annotations,
        },
        async (args, extra) => {
          try {
            return await deps.workspaces.withAuthorizedWorkspace(args.workspace_id, access.principal, async (ws) => {
              const bound = ws.runtimeProvider ?? 'native'
              if (bound !== activeExternal.id) {
                throw new Error(`Workspace "${ws.id}" is bound to runtime_provider="${bound}", not "${activeExternal.id}". Connect to /mcp/${bound}.`)
              }
              const handle = await activeExternal.provider.openWorkspace({
                principal: access.principal,
                workspaceId: ws.id,
                checkoutDir: ws.checkoutDir,
                readOnly: !access.canWrite,
              })
              try {
                const res = await activeExternal.provider.call(handle, { name: extTool.name, arguments: args },
                  activeExternal.id === 'pi' ? extra.signal : undefined)
                const filteredContent = deps.config.allowImageContent
                  ? res.content
                  : res.content.map((b) =>
                      b.type === 'image'
                        ? { type: 'text' as const, text: `[image omitted: ${b.mimeType}; enable ALLOW_IMAGE_CONTENT=1 for ImageContent]` }
                        : b,
                    )
                return { content: filteredContent, ...(res.isError ? { isError: true } : {}) } as any
              } finally {
                await activeExternal.provider.close(handle)
              }
            })
          } catch (err) {
            return textErr(err)
          }
        },
      )
    }
  }

  // Codex has no standalone model-free apply_patch, so /mcp/codex keeps RCM file tools alongside exec_command/write_stdin.
  if (!activeExternal || activeExternal.id === 'codex') {
  addTool(
    'read',
    {
      title: 'Read File',
      description:
        'Read numbered UTF-8 lines from one file (default), chunked base64 bytes (encoding="base64"), or an image up to 1 MiB (encoding="image"). Resume with next_offset_line / next_offset_byte when returned.',
      inputSchema: {
        workspace_id: z.string().min(1).describe('Target workspace ID.'),
        file_path: z.string().min(1).describe('Path relative to workspace root.'),
        offset_line: z.number().int().min(1).optional().describe('First line (1-based, default 1, UTF-8 mode only).'),
        offset_byte: z.number().int().min(0).optional().describe('Byte offset (within the first line in UTF-8 mode, or from file start in base64 mode; default 0).'),
        limit_lines: z.number().int().min(1).max(2000).optional().describe('Maximum lines to return (default 500, UTF-8 mode only).'),
        encoding: z.enum(['utf8', 'base64', 'image']).optional().describe('Output encoding (default "utf8"). Use "base64" for chunked binary reads or "image" for PNG/JPEG/GIF/WebP up to 1 MiB.'),
        max_bytes: z.number().int().min(512).max(262144).optional().describe('Optional raw byte limit for base64 reads (default 65536, max 262144).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        if (args.encoding === 'image' && !deps.config.allowImageContent) {
          throw new Error('encoding="image" is disabled by default (TextContent-compatible mode). Use encoding="base64" or enable ALLOW_IMAGE_CONTENT=1 for clients that support MCP ImageContent.')
        }
        const result = await fileOperationResult(args.workspace_id, {
          kind: 'read',
          filePath: args.file_path,
          offsetLine: args.offset_line,
          offsetByte: args.offset_byte,
          limitLines: args.limit_lines ?? deps.config.defaultReadLines,
          maxBytes: args.encoding === 'base64' ? (args.max_bytes ?? 65536) : deps.config.maxOutputBytes,
          encoding: args.encoding,
        })
        return fileResultOk(result)
      } catch (err) {
        return textErr(err)
      }
    },
  )

  addTool(
    'grep',
    {
      title: 'Search Workspace',
      description:
        'Search text with ripgrep. Returns path:line:text. Pass next_offset_matches as offset_matches to continue the same query.',
      inputSchema: {
        workspace_id: z.string().min(1).describe('Target workspace ID.'),
        pattern: z.string().min(1).describe('Ripgrep regex by default.'),
        literal: z.boolean().optional().describe('Match a fixed string instead of a regex.'),
        offset_matches: z.number().int().min(0).optional().describe('Matches to skip (default 0). Use next_offset_matches.'),
        subpath: z.string().optional().describe('Optional relative directory or file path to restrict search.'),
        case_sensitive: z.boolean().optional().describe('Whether matching is case-sensitive (default true).'),
        max_matches: z.number().int().min(1).max(200).optional().describe('Maximum matches to return (default 50).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const text = await fileOperation(args.workspace_id, {
          kind: 'grep',
          pattern: args.pattern,
          subpath: args.subpath,
          caseSensitive: args.case_sensitive,
          maxMatches: args.max_matches,
          offsetMatches: args.offset_matches,
          literal: args.literal,
          maxBytes: deps.config.maxOutputBytes,
        })
        return textOk(text)
      } catch (err) {
        return textErr(err)
      }
    },
  )

  addTool(
    'batch_edit',
    {
      title: 'Atomic Batch Edit',
      description:
        'Edit one UTF-8 file (up to 4 MiB) with exact text replacements. Read first and include unique context. If any edit fails, nothing is written.',
      inputSchema: {
        workspace_id: z.string().min(1).describe('Target workspace ID.'),
        file_path: z.string().min(1).describe('Path relative to workspace root.'),
        edits: z
          .array(
            z.object({
              old_string: z.string().min(1).describe('Exact literal text to replace.'),
              new_string: z.string().describe('Replacement text (may be empty to delete).'),
              replace_all: z.boolean().optional().describe('Replace all matches instead of requiring uniqueness.'),
            }),
          )
          .min(1)
          .max(32)
          .describe('Ordered list of literal replacements applied sequentially in memory.'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const res = await fileOperation(args.workspace_id, {
          kind: 'edit',
          filePath: args.file_path,
          edits: args.edits,
        })
        return textOk(res)
      } catch (err) {
        return textErr(err)
      }
    },
  )

  addTool(
    'write',
    {
      title: 'Write File',
      description:
        'Create a UTF-8 file. Set overwrite=true to replace the whole file; use batch_edit for targeted edits.',
      inputSchema: {
        workspace_id: z.string().min(1).describe('Target workspace ID.'),
        file_path: z.string().min(1).describe('Path relative to workspace root.'),
        content: z.string().describe('Full UTF-8 text content to write.'),
        overwrite: z.boolean().optional().describe('Must be true to overwrite an existing file (default false).'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const res = await fileOperation(args.workspace_id, {
          kind: 'write',
          filePath: args.file_path,
          content: args.content,
          overwrite: args.overwrite,
        })
        return textOk(res)
      } catch (err) {
        return textErr(err)
      }
    },
  )

  }

  if (!activeExternal) {
  addTool(
    'exec',
    {
      title: 'Execute Command',
      description:
        'Run a shell command in the workspace (optionally in cwd, a relative subdirectory). No network by default. ' +
        'network="dependencies" permits package installs through an allowlisted proxy that can only reach package registries: ' +
        'it never reaches the general internet, GitHub, or arbitrary hosts. If still running, poll job_status with job_id and next_cursor.',
      inputSchema: {
        workspace_id: z.string().min(1).describe('Target workspace ID.'),
        command: z.string().min(1).describe('Shell command to run in the workspace root (e.g., npm test, git diff).'),
        cwd: z
          .string()
          .min(1)
          .max(4096)
          .optional()
          .describe('Optional working directory relative to the workspace root. It must already exist inside the workspace; absolute paths, "..", symlink escapes and non-directories are rejected. Defaults to the workspace root.'),
        network: z
          .enum(['off', 'dependencies'])
          .optional()
          .describe('Network mode (default "off"). "dependencies" requires the isolated profile and only allows package-registry hosts (npm/PyPI) through a per-job proxy; it never provides general internet or GitHub access.'),
        timeout_ms: z.number().int().min(1000).max(1800000).optional().describe('Optional execution timeout in milliseconds.'),
        sync_wait_ms: z.number().int().min(50).max(30000).optional().describe('Initial wait in ms (default 3000). Does not stop the job.'),
        max_output_bytes: z.number().int().min(512).max(262144).optional().describe('Limit this output page in bytes, up to the server cap.'),
        expected_disk_bytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe('Estimated additional workspace allocation for heavyweight builds; registry jobs automatically apply the install estimate.'),
        stdin_open: z.boolean().optional().describe('Keep stdin pipe open so subsequent job_status calls can write stdin or send EOF (default false).'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const ws = await deps.workspaces.requireWorkspace(args.workspace_id, access.principal)
        const bound = ws.runtimeProvider ?? 'native'
        if (bound !== 'native') {
          throw new Error(`Workspace "${ws.id}" is bound to runtime_provider="${bound}", not "native". Connect to /mcp/${bound} to use its tool catalog.`)
        }
        const res = await deps.jobs.execCommand({
          workspaceId: args.workspace_id,
          command: args.command,
          cwd: args.cwd,
          network: args.network,
          expectedDiskBytes: args.expected_disk_bytes,
          timeoutMs: args.timeout_ms,
          syncWaitMs: args.sync_wait_ms,
          maxBytes: args.max_output_bytes,
          stdinOpen: args.stdin_open,
          principal: access.principal,
        })
        return textOk(formatExecResult(res))
      } catch (err) {
        return textErr(err)
      }
    },
  )

  addTool(
    'job_status',
    {
      title: 'Job Status & Logs',
      description:
        'Read job state and output from a byte cursor, optionally write piped stdin or close EOF (for jobs started with stdin_open=true), or set cancel=true to stop the job.',
      inputSchema: {
        job_id: z.string().min(1).describe('Job ID returned by exec.'),
        cursor: z.number().int().min(0).optional().describe('Byte offset (default 0). Use the previous next_cursor.'),
        max_output_bytes: z.number().int().min(512).max(262144).optional().describe('Limit this output page in bytes, up to the server cap.'),
        stdin: z.string().optional().describe('Optional UTF-8 text to write to a running job started with stdin_open=true (max 64 KiB).'),
        close_stdin: z.boolean().optional().describe('Close the job stdin pipe (send EOF) after any stdin write.'),
        wait_ms: z.number().int().min(0).max(5000).optional().describe('Optional ms to wait for new output after writing/closing stdin (default 200, max 5000).'),
        cancel: z.boolean().optional().describe('Set true to terminate the running job process group.'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        if (args.cancel && (args.stdin !== undefined || args.close_stdin)) {
          throw new Error('Cannot combine cancel=true with stdin or close_stdin.')
        }
        const storedJob = deps.store ? await deps.store.getJob(args.job_id) : null
        const target = storedJob?.runtimeProvider === 'codex' ? deps.runtimes?.getCodex() : undefined
        const runner = target ?? deps.jobs
        const res = args.cancel
          ? await runner.cancelJob(args.job_id, access.principal, args.cursor, args.max_output_bytes)
          : args.stdin !== undefined || args.close_stdin
            ? await runner.writeJobStdin({
                jobId: args.job_id,
                stdin: args.stdin,
                closeStdin: args.close_stdin,
                waitMs: args.wait_ms,
                cursor: args.cursor,
                maxBytes: args.max_output_bytes,
                principal: access.principal,
              })
            : await runner.readJobWindow(args.job_id, args.cursor, args.max_output_bytes, access.principal)
        return textOk(formatExecResult(res))
      } catch (err) {
        return textErr(err)
      }
    },
  )

  }

  // ── 3. Controlled Git Push & GitHub API Control Plane ────────────────────

  addTool(
    'push_branch',
    {
      title: 'Push Task Branch',
      description:
        'Push committed changes from a workspace to its task branch on GitHub using server-managed credentials. Refuses pushing to protected branches (main/master) and never force-pushes.',
      inputSchema: {
        workspace_id: z.string().min(1).describe('Target workspace ID.'),
        branch: z.string().optional().describe('Optional target branch name (defaults to current workspace branch).'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        const res = await deps.workspaces.pushBranch(args.workspace_id, { branch: args.branch, principal: access.principal })
        return textOk(
          JSON.stringify(
            {
              pushed_branch: res.branch,
              head_commit: res.headCommit,
              output: res.output,
            },
            null,
            2,
          ),
        )
      } catch (err) {
        return textErr(err)
      }
    },
  )

  addTool(
    'github_list_repos',
    {
      title: 'List Authorized GitHub Repositories',
      description: 'List GitHub repositories accessible to this server that match ALLOWED_REPOS.',
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional().describe('Maximum repositories to return (default 30).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        const repos = await deps.github.listAuthorizedRepos(args.limit)
        return textOk(JSON.stringify({ count: repos.length, repositories: repos }, null, 2))
      } catch (err) {
        return textErr(err)
      }
    },
  )

  addTool(
    'github_list_issues',
    {
      title: 'List GitHub Issues',
      description: 'List issues in an authorized GitHub repository.',
      inputSchema: {
        repository: z.string().min(3).describe('Repository in owner/repo format.'),
        state: z.enum(['open', 'closed', 'all']).optional().describe('Issue state filter (default open).'),
        limit: z.number().int().min(1).max(50).optional().describe('Maximum issues to return (default 20).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        const issues = await deps.github.listIssues(args.repository, args.state, args.limit)
        return textOk(JSON.stringify({ count: issues.length, issues }, null, 2))
      } catch (err) {
        return textErr(err)
      }
    },
  )

  addTool(
    'github_get_issue',
    {
      title: 'Get GitHub Issue & Comments',
      description: 'Fetch a specific GitHub issue and its comments from an authorized repository.',
      inputSchema: {
        repository: z.string().min(3).describe('Repository in owner/repo format.'),
        issue_number: z.number().int().min(1).describe('Issue number.'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        const issue = await deps.github.getIssue(args.repository, args.issue_number)
        return textOk(JSON.stringify(issue, null, 2))
      } catch (err) {
        return textErr(err)
      }
    },
  )

  addTool(
    'github_create_issue',
    {
      title: 'Create GitHub Issue',
      description: 'Create a new issue in an authorized GitHub repository.',
      inputSchema: {
        repository: z.string().min(3).describe('Repository in owner/repo format.'),
        title: z.string().min(1).describe('Issue title.'),
        body: z.string().optional().describe('Optional issue description in Markdown.'),
        labels: z.array(z.string()).optional().describe('Optional labels.'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        const res = await deps.github.createIssue(args.repository, args.title, args.body, args.labels)
        return textOk(JSON.stringify(res, null, 2))
      } catch (err) {
        return textErr(err)
      }
    },
  )

  addTool(
    'github_comment_issue',
    {
      title: 'Comment on GitHub Issue or PR',
      description: 'Post a comment on an issue or pull request in an authorized GitHub repository.',
      inputSchema: {
        repository: z.string().min(3).describe('Repository in owner/repo format.'),
        issue_number: z.number().int().min(1).describe('Issue or PR number.'),
        body: z.string().min(1).describe('Comment body in Markdown.'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        const res = await deps.github.commentIssue(args.repository, args.issue_number, args.body)
        return textOk(JSON.stringify(res, null, 2))
      } catch (err) {
        return textErr(err)
      }
    },
  )

  addTool(
    'github_list_prs',
    {
      title: 'List Pull Requests',
      description: 'List pull requests in an authorized GitHub repository.',
      inputSchema: {
        repository: z.string().min(3).describe('Repository in owner/repo format.'),
        state: z.enum(['open', 'closed', 'all']).optional().describe('PR state filter (default open).'),
        limit: z.number().int().min(1).max(50).optional().describe('Maximum PRs to return (default 20).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        const prs = await deps.github.listPullRequests(args.repository, args.state, args.limit)
        return textOk(JSON.stringify({ count: prs.length, pull_requests: prs }, null, 2))
      } catch (err) {
        return textErr(err)
      }
    },
  )

  addTool(
    'github_create_pr',
    {
      title: 'Create Pull Request',
      description: 'Create a pull request from a pushed task branch in an authorized GitHub repository.',
      inputSchema: {
        repository: z.string().min(3).describe('Repository in owner/repo format.'),
        title: z.string().min(1).describe('Pull request title.'),
        head: z.string().min(1).describe('Source task branch name.'),
        base: z.string().min(1).describe('Target base branch name (e.g., main).'),
        body: z.string().optional().describe('Pull request description.'),
        draft: z.boolean().optional().describe('Whether to open as a draft PR (default false).'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        const pr = await deps.github.createPullRequest({
          repo: args.repository,
          title: args.title,
          head: args.head,
          base: args.base,
          body: args.body,
          draft: args.draft,
        })
        return textOk(JSON.stringify(pr, null, 2))
      } catch (err) {
        return textErr(err)
      }
    },
  )

  addTool(
    'github_ci_status',
    {
      title: 'Inspect GitHub Actions CI Status',
      description:
        'List recent GitHub Actions workflow runs for an authorized repository (optionally filtered by branch), or inspect job/step details for a specific run_id.',
      inputSchema: {
        repository: z.string().min(3).describe('Repository in owner/repo format.'),
        branch: z.string().optional().describe('Optional branch name to filter workflow runs.'),
        run_id: z.string().optional().describe('Optional workflow run ID (as string) to inspect individual job and step results.'),
        limit: z.number().int().min(1).max(30).optional().describe('Max runs to return when run_id is omitted (default 10).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        if (args.run_id) {
          const jobs = await deps.github.getWorkflowRunJobs(args.repository, args.run_id)
          return textOk(JSON.stringify({ run_id: args.run_id, jobs }, null, 2))
        }
        const runs = await deps.github.listWorkflowRuns(args.repository, args.branch, args.limit)
        return textOk(JSON.stringify({ runs }, null, 2))
      } catch (err) {
        return textErr(err)
      }
    },
  )

  return server
}
