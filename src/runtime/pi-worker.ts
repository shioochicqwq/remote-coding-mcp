import fs from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { resolveJailedPath } from './pareto-edit.js'
import { encodePiFrame, PI_MAX_REQUEST_BYTES, PI_MAX_RESPONSE_BYTES, readPiFrames } from './pi-ipc.js'

type PiWorkerRequest =
  | { id: number; action: 'describe'; piEntry: string; workspaceRoot: string }
  | {
      id: number
      action: 'call'
      piEntry: string
      workspaceRoot: string
      toolName: string
      args: Record<string, unknown>
      readOnly: boolean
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

function writeResponse(id: number, payload: Record<string, unknown>): void {
  const frame = encodePiFrame({ id, ...payload }, PI_MAX_RESPONSE_BYTES)
  process.stdout.write(frame ?? `${JSON.stringify({ id, ok: false, error: 'Pi worker output exceeded 2 MiB cap.' })}\n`)
}

async function handleRequest(req: PiWorkerRequest, signal: AbortSignal): Promise<Record<string, unknown>> {
  const workspaceRoot = await fs.realpath(req.workspaceRoot)
  signal.throwIfAborted()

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
    return { ok: true, tools: defs }
  }

  if (!ALLOWED_PI_TOOLS.has(req.toolName)) throw new Error(`Pi tool "${req.toolName}" is not permitted.`)
  if (req.readOnly && !READ_ONLY_PI_TOOLS.has(req.toolName)) {
    throw new Error(`Pi tool "${req.toolName}" requires write scope.`)
  }
  const tools = await loadPiTools(req.piEntry, workspaceRoot)
  const target = tools.find((t) => t.name === req.toolName)
  if (!target) throw new Error(`Pi tool "${req.toolName}" is unavailable in this installation.`)
  const safeArgs = await sanitizeToolArgs(workspaceRoot, req.toolName, req.args)
  signal.throwIfAborted()
  const raw = await target.execute(`rcm_pi_${req.id}`, safeArgs, signal)
  const content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = []
  for (const block of raw.content ?? []) {
    if (block.type === 'text' && typeof block.text === 'string') {
      content.push({ type: 'text', text: block.text })
    } else if (block.type === 'image' && typeof block.data === 'string' && typeof block.mimeType === 'string') {
      content.push({ type: 'image', data: block.data, mimeType: block.mimeType })
    }
  }
  if (content.length === 0) content.push({ type: 'text', text: '(empty output)' })
  return { ok: true, result: { content, ...(raw.isError ? { isError: true } : {}) } }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function main(): void {
  if (process.platform !== 'win32' && typeof process.umask === 'function') {
    process.umask(0o077)
  }
  // These APIs commonly log SDK diagnostics; arbitrary stderr is not returned to clients.
  console.log = (...args: unknown[]) => console.error(...args)
  console.info = (...args: unknown[]) => console.error(...args)
  console.debug = (...args: unknown[]) => console.error(...args)

  const input = process.stdin
  let active: { id: number; controller: AbortController } | undefined
  let closing = false
  const stop = (code = 0) => {
    if (closing) return
    closing = true
    stopReading()
    input.pause()
    process.exitCode = code
    // The SDK gets a chance to stop its subprocesses before the parent escalates.
    active?.controller.abort()
    if (!active) process.exit(code)
  }
  const invalidFrame = () => stop(1)
  const stopReading = readPiFrames(input, PI_MAX_REQUEST_BYTES, (frame) => {
    let req: unknown
    try { req = JSON.parse(frame) } catch { /* invalid frame */ }
    if (!isObject(req)) return invalidFrame()
    if (req.action === 'shutdown') return stop()
    if (typeof req.id !== 'number' || !Number.isSafeInteger(req.id) || req.id < 1) return invalidFrame()
    if (req.action === 'cancel') {
      if (active?.id === req.id) active.controller.abort()
      return
    }
    if (active || typeof req.piEntry !== 'string' || typeof req.workspaceRoot !== 'string' ||
      (req.action !== 'describe' && (req.action !== 'call' || typeof req.toolName !== 'string' ||
        typeof req.readOnly !== 'boolean' || !isObject(req.args)))) return invalidFrame()

    const request = req as PiWorkerRequest
    const controller = new AbortController()
    active = { id: request.id, controller }
    const complete = (payload: Record<string, unknown>) => {
      active = undefined
      if (closing) process.exit(process.exitCode ?? 0)
      writeResponse(request.id, payload)
    }
    void handleRequest(request, controller.signal).then(
      complete,
      (error: unknown) => complete({ ok: false, error: error instanceof Error ? error.message : String(error) }),
    ).catch(invalidFrame)
  }, invalidFrame)
  input.on('end', () => stop())
  input.on('close', () => stop())
  input.on('error', invalidFrame)
  process.stdout.on('error', invalidFrame)
  process.on('SIGTERM', () => stop())
  process.on('SIGINT', () => stop())
}

main()
