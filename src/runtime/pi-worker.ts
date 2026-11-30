import fs from 'node:fs/promises'
import readline from 'node:readline'
import { pathToFileURL } from 'node:url'
import { resolveJailedPath } from './pareto-edit.js'

type PiWorkerRequest =
  | { id?: string | number; action: 'describe'; piEntry: string; workspaceRoot: string }
  | {
      id?: string | number
      action: 'call'
      piEntry: string
      workspaceRoot: string
      toolName: string
      args: Record<string, unknown>
      readOnly?: boolean
    }
  | { id?: string | number; action: 'shutdown' }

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

const toolCache = new Map<string, PiToolLike[]>()

async function loadPiTools(piEntry: string, workspaceRoot: string): Promise<PiToolLike[]> {
  const key = `${piEntry}::${workspaceRoot}`
  const cached = toolCache.get(key)
  if (cached) return cached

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
  toolCache.set(key, tools)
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

function writeResponse(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`)
}

async function handleRequest(req: PiWorkerRequest): Promise<boolean> {
  if (req.action === 'shutdown') {
    writeResponse({ ...(req.id !== undefined ? { id: req.id } : {}), ok: true })
    return false
  }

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
    writeResponse({ ...(req.id !== undefined ? { id: req.id } : {}), ok: true, tools: defs })
    return true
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
    writeResponse({
      ...(req.id !== undefined ? { id: req.id } : {}),
      ok: true,
      result: { content, ...(raw.isError ? { isError: true } : {}) },
    })
    return true
  }

  throw new Error('Unsupported Pi worker action.')
}

async function main(): Promise<void> {
  process.umask(0o077)
  // Keep stdout strictly reserved for JSON-line responses.
  console.log = (...args: unknown[]) => console.error(...args)

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
  let queue: Promise<void> = Promise.resolve()

  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    if (Buffer.byteLength(trimmed, 'utf8') > 4 * 1024 * 1024) {
      writeResponse({ ok: false, error: 'Pi worker input exceeded 4 MiB limit.' })
      return
    }
    queue = queue.then(async () => {
      let reqId: string | number | undefined
      try {
        const req = JSON.parse(trimmed) as PiWorkerRequest
        reqId = req.id
        const keepAlive = await handleRequest(req)
        if (!keepAlive) {
          rl.close()
        }
      } catch (error: unknown) {
        writeResponse({
          ...(reqId !== undefined ? { id: reqId } : {}),
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    })
  })

  await new Promise<void>((resolve) => {
    rl.once('close', () => {
      void queue.finally(resolve)
    })
  })
}

void main().catch((error: unknown) => {
  writeResponse({
    ok: false,
    error: error instanceof Error ? error.message : String(error),
  })
  process.exitCode = 1
})
