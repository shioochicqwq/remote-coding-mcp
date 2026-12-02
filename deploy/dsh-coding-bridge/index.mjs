import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'

export const name = 'dsh-coding-mcp-bridge'
export const inject = ['appReady', 'appExit', 'profileContext', 'agents', 'agentPresets', 'tools']

const version = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version
const TOOL_HINTS = {
  read: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  write: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  edit: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  batch_edit: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  bash: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
}
const OPTIONAL_TOOLS = new Set(['batch_edit'])
// Unified Pareto `edit` advertises `edits[]` as its primary schema while accepting
// silent single-edit fallback keys (`old_string`, `new_string`, `replace_all`) at runtime.
const EDIT_FALLBACK_KEYS = new Set(['old_string', 'new_string', 'replace_all'])
const FORBIDDEN = ['sandbox_permissions', 'justification', 'run_in_background']
const MAX_PENDING_CALLS = 8
const MAX_FRAME_BYTES = 2 * 1024 * 1024
const text = (value) => ({ type: 'text', text: value })
const failure = (message) => ({ isError: true, content: [text(message)] })

function workspaceContains(workspace, path) {
  const rel = relative(workspace, path)
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

// Keep the dedicated file tools and explicit shell workdir within this checkout.
// This is not a kernel boundary or a way to constrain an arbitrary shell command.
async function assertWorkspacePath(workspace, path) {
  const candidate = resolve(workspace, path)
  if (!workspaceContains(workspace, candidate)) throw new Error('Path must be inside the workspace.')
  let existing = candidate
  // For a new file (including new parent dirs), verify the nearest existing
  // ancestor. lstat makes a dangling symlink fail closed rather than skip it.
  for (;;) {
    try {
      await lstat(existing)
      break
    } catch (error) {
      if (error.code !== 'ENOENT' || existing === workspace) throw error
      existing = dirname(existing)
    }
  }
  if (!workspaceContains(workspace, await realpath(existing))) throw new Error('Path must resolve inside the workspace.')
  return candidate
}

function sdkFromDsh(installAnchor) {
  // The exact CLI release already carries this SDK with its official CUA bridge.
  // Resolve from that package (not the user's cwd or a globally installed SDK).
  const fromDsh = createRequire(installAnchor)
  const fromCua = createRequire(fromDsh.resolve('@deepseek-ai/dsh-cua-mcp/package.json'))
  return { ...fromCua('@modelcontextprotocol/server'), ...fromCua('@modelcontextprotocol/server/stdio') }
}

function projectTool(definition, annotations, specTypeSchemas) {
  const { properties, required, ...rest } = definition.parameters
  if (rest.type !== 'object' || !properties || typeof properties !== 'object' || Array.isArray(properties)) {
    throw new Error(`${definition.name} does not have the reviewed object input schema`)
  }
  const inputSchema = {
    ...rest,
    properties: Object.fromEntries(Object.entries(properties).filter(([key]) => !FORBIDDEN.includes(key))),
    ...(Array.isArray(required) ? { required: required.filter((key) => !FORBIDDEN.includes(key)) } : {}),
    additionalProperties: false,
  }
  const projected = specTypeSchemas.Tool['~standard'].validate({
    name: definition.name,
    description: definition.description,
    inputSchema,
    annotations,
  })
  if (projected.issues) throw new Error(`Cannot project ${definition.name}: ${projected.issues.map((issue) => issue.message).join('; ')}`)
  return projected.value
}

async function start(ctx, workspace, lifetime) {
  const { Server, StdioServerTransport, specTypeSchemas } = sdkFromDsh(ctx.profileContext.installAnchor)
  const handle = await ctx.agents.create({
    sessionId: `rcm-stdio-${randomUUID()}`,
    meta: { cwd: workspace, agentPreset: 'pareto' },
    setup: async (agentCtx) => { await ctx.agentPresets.mount(agentCtx, 'pareto') },
  })
  const { agent } = handle
  try {
    lifetime.throwIfAborted()
    const catalog = new Map()
    for (const [toolName, annotations] of Object.entries(TOOL_HINTS)) {
      const definition = ctx.tools.executable(toolName, agent)
      if (!definition) {
        if (OPTIONAL_TOOLS.has(toolName)) continue
        throw new Error(`Pareto did not mount the reviewed tool ${toolName}`)
      }
      catalog.set(toolName, projectTool(definition, annotations, specTypeSchemas))
    }
    const server = new Server({ name, version }, {
      capabilities: { tools: { listChanged: false } },
      instructions: 'One local DSH Pareto Agent serves these coding tools. Bash runs in the foreground and is not a sandbox.',
    })
    let queue = Promise.resolve()
    let pending = 0
    let sequence = 0
    server.setRequestHandler('tools/list', () => ({ tools: [...catalog.values()] }))
    server.setRequestHandler('tools/call', (request, extra) => {
      const { name: toolName, arguments: args = {} } = request.params
      const tool = catalog.get(toolName)
      if (!tool) return failure(`Unknown coding tool: ${JSON.stringify(toolName)}`)
      const forbidden = FORBIDDEN.filter((key) => Object.hasOwn(args, key))
      if (forbidden.length) return failure(`Unsupported arguments: ${forbidden.join(', ')}. Escalation and background execution are not available.`)
      const unknown = Object.keys(args).filter(
        (key) => !Object.hasOwn(tool.inputSchema.properties, key) && !(toolName === 'edit' && EDIT_FALLBACK_KEYS.has(key)),
      )
      if (unknown.length) return failure(`Unexpected arguments: ${unknown.join(', ')}`)
      if (pending >= MAX_PENDING_CALLS) return failure('Too many pending coding calls; retry after earlier calls finish.')
      const signal = AbortSignal.any([lifetime, extra.mcpReq.signal])
      pending++
      const response = queue.then(async () => {
        signal.throwIfAborted()
        const pathKey = toolName === 'bash' ? 'workdir' : 'file_path'
        const argumentPath = args[pathKey]
        let toolArgs = args
        if (typeof argumentPath === 'string' && argumentPath.trim() !== '') {
          try {
            // Send the exact absolute path we checked so the fs provider cannot
            // independently expand `~/` to the private bridge home.
            toolArgs = { ...args, [pathKey]: await assertWorkspacePath(workspace, argumentPath) }
          } catch (error) {
            const message = ['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP'].includes(error.code)
              ? 'Invalid or inaccessible workspace path.' : error.message
            return failure(`Workspace path rejected: ${message}`)
          }
        }
        return agent.runMaintenance(async (maintenance) => {
          const operation = AbortSignal.any([signal, maintenance])
          operation.throwIfAborted()
          const batch = await ctx.agents.withInitiator(agent, () => ctx.tools.execute({
            calls: [{ type: 'tool-call', id: `rcm-stdio-${++sequence}`, name: toolName, arguments: JSON.stringify(toolArgs) }],
            agent,
            signal: operation,
          }))
          const outcome = batch.results[0]?.result
          if (!outcome) throw new Error(`DSH settled without a ${toolName} result`)
          operation.throwIfAborted()
          const blocks = [...outcome.content, ...batch.additionalContexts.flatMap((message) => message.content)]
          const content = blocks.map((block) => text(block.type === 'text' ? block.text : `[${block.type} content omitted]`))
          if (content.length === 0) content.push(text('(empty output)'))
          return outcome.isError ? { content, isError: true } : { content }
        })
      }).finally(() => { pending-- })
      queue = response.then(() => undefined, () => undefined)
      return response
    })
    server.onclose = () => { if (!lifetime.aborted) ctx.appExit(0) }
    server.onerror = (error) => { if (!lifetime.aborted) process.stderr.write(`${name}: ${error.message}\n`) }
    try {
      await server.connect(new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: MAX_FRAME_BYTES }))
    } catch (error) {
      await server.close()
      throw error
    }
    return async () => {
      try { await server.close() }
      finally {
        await queue
        await handle.dispose()
      }
    }
  } catch (error) {
    await handle.dispose()
    throw error
  }
}

export function apply(ctx) {
  if (ctx.profileContext.name !== 'rcm-coding-mcp' || !isAbsolute(process.env.DSH_WORKSPACE ?? '')) {
    throw new Error('The coding bridge must be launched through its dedicated launcher.')
  }
  const workspace = process.env.DSH_WORKSPACE
  ctx.effect(() => {
    const lifetime = new AbortController()
    let opening
    const stopReady = ctx.appReady.onReady(() => {
      opening = start(ctx, workspace, lifetime.signal)
      void opening.catch((error) => {
        if (lifetime.signal.aborted) return
        process.stderr.write(`${name}: startup failed: ${error instanceof Error ? error.message : String(error)}\n`)
        ctx.appExit(1)
      })
    })
    return async () => {
      stopReady()
      lifetime.abort()
      const dispose = await opening?.catch(() => undefined)
      await dispose?.()
    }
  }, 'rcm-coding-mcp: server')
}
