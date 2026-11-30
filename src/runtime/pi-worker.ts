import fs from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { resolveJailedPath } from './pareto-edit.js'

type PiWorkerRequest =
  | { action: 'describe'; piEntry: string; workspaceRoot: string }
  | {
      action: 'call'
      piEntry: string
      workspaceRoot: string
      toolName: string
      args: Record<string, unknown>
      readOnly?: boolean
    }

interface PiToolLike {
  name: string
  label?: string
  description: string
  parameters?: {
    type?: string
    properties?: Record<string, unknown>
    required?: string[]
  }
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<{
    content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>
    isError?: boolean
  }>
}

const READ_ONLY_PI_TOOLS = new Set(['read', 'grep', 'find', 'ls'])
const ALLOWED_PI_TOOLS = new Set(['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'])
const PATH_PARAM_TOOLS = new Set(['read', 'edit', 'write', 'grep', 'find', 'ls'])

async function loadPiTools(piEntry: string, workspaceRoot: string): Promise<PiToolLike[]> {
  const mod = (await import(pathToFileURL(piEntry).href)) as Record<string, unknown>
  const factories: Array<keyof typeof mod> = [
    'createReadTool',
    'createBashTool',
    'createEditTool',
    'createWriteTool',
    'createGrepTool',
    'createFindTool',
    'createLsTool',
  ]
  const tools: PiToolLike[] = []
  for (const factoryName of factories) {
    const fn = mod[factoryName]
    if (typeof fn === 'function') {
      const tool = (fn as (cwd: string) => PiToolLike)(workspaceRoot)
      if (tool && typeof tool.name === 'string' && ALLOWED_PI_TOOLS.has(tool.name)) {
        tools.push(tool)
      }
    }
  }
  if (tools.length === 0 && typeof mod.createCodingTools === 'function') {
    const coding = (mod.createCodingTools as (cwd: string) => PiToolLike[])(workspaceRoot)
    for (const tool of coding) {
      if (tool && typeof tool.name === 'string' && ALLOWED_PI_TOOLS.has(tool.name)) {
        tools.push(tool)
      }
    }
  }
  if (tools.length === 0) {
    throw new Error('Pi SDK entry did not export any supported coding tool factories.')
  }
  return tools
}

function toolAnnotations(name: string) {
  const readOnly = READ_ONLY_PI_TOOLS.has(name)
  return {
    readOnlyHint: readOnly,
    destructiveHint: !readOnly,
    idempotentHint: readOnly,
    openWorldHint: false,
  }
}

async function sanitizeToolArgs(
  workspaceRoot: string,
  toolName: string,
  rawArgs: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const args = { ...rawArgs }
  delete args.workspace_id
  if (PATH_PARAM_TOOLS.has(toolName) && typeof args.path === 'string' && args.path.length > 0) {
    const allowNonExistent = toolName === 'write'
    const resolved = await resolveJailedPath(workspaceRoot, args.path, { allowNonExistent })
    args.path = resolved.relPath
  }
  if (toolName === 'bash' && typeof args.timeout === 'number') {
    args.timeout = Math.max(1, Math.min(1800, Math.trunc(args.timeout)))
  }
  return args
}

async function main(): Promise<void> {
  process.umask(0o077)
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of process.stdin) {
    size += chunk.length
    if (size > 4 * 1024 * 1024) throw new Error('Pi worker input exceeded 4 MiB limit.')
    chunks.push(chunk)
  }
  const req = JSON.parse(Buffer.concat(chunks).toString('utf8')) as PiWorkerRequest
  const workspaceRoot = await fs.realpath(req.workspaceRoot)

  if (req.action === 'describe') {
    const tools = await loadPiTools(req.piEntry, workspaceRoot)
    const defs = tools.map((t) => ({
      name: t.name,
      title: t.label ?? t.name,
      description: t.description,
      parameters: {
        type: 'object' as const,
        properties: (t.parameters?.properties ?? {}) as Record<string, unknown>,
        ...(Array.isArray(t.parameters?.required) ? { required: t.parameters.required } : {}),
      },
      annotations: toolAnnotations(t.name),
    }))
    process.stdout.write(JSON.stringify({ ok: true, tools: defs }))
    return
  }

  if (req.action === 'call') {
    if (!ALLOWED_PI_TOOLS.has(req.toolName)) {
      throw new Error(`Pi tool "${req.toolName}" is not permitted.`)
    }
    if (req.readOnly && !READ_ONLY_PI_TOOLS.has(req.toolName)) {
      throw new Error(`Pi tool "${req.toolName}" requires write scope.`)
    }
    const tools = await loadPiTools(req.piEntry, workspaceRoot)
    const target = tools.find((t) => t.name === req.toolName)
    if (!target) {
      throw new Error(`Pi tool "${req.toolName}" is unavailable in this installation.`)
    }
    const safeArgs = await sanitizeToolArgs(workspaceRoot, req.toolName, req.args ?? {})
    const controller = new AbortController()
    const raw = await target.execute(`rcm_pi_${Date.now()}`, safeArgs, controller.signal)
    const content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = []
    for (const block of raw.content ?? []) {
      if (block.type === 'text' && typeof block.text === 'string') {
        content.push({ type: 'text', text: block.text })
      } else if (block.type === 'image' && typeof block.data === 'string' && typeof block.mimeType === 'string') {
        content.push({ type: 'image', data: block.data, mimeType: block.mimeType })
      }
    }
    if (content.length === 0) {
      content.push({ type: 'text', text: '(empty output)' })
    }
    process.stdout.write(JSON.stringify({ ok: true, result: { content, ...(raw.isError ? { isError: true } : {}) } }))
    return
  }

  throw new Error('Unsupported Pi worker action.')
}

void main().catch((error: unknown) => {
  process.stdout.write(
    JSON.stringify({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }),
  )
  process.exitCode = 1
})
