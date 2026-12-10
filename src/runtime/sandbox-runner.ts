import { spawn } from 'node:child_process'
import { closeSync, existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildSandboxLaunch, pinWorkspaceCheckout, SANDBOX_MODULES, SANDBOX_NODE } from './sandbox.js'
import type { WorkspaceFileOperation } from './file-worker.js'
import type { SharedRuntimeArtifacts } from './runtime-artifacts.js'
import { EditError } from './pareto-edit.js'

interface SandboxResult { stdout: Buffer; stderr: Buffer; code: number }

export function sandboxRuntime(artifacts?: SharedRuntimeArtifacts) {
  const nodeExecutable = artifacts?.node ?? process.execPath
  const adjacentNpm = path.resolve(path.dirname(nodeExecutable), '../lib/node_modules/npm')
  return {
    nodeExecutable,
    modulesDir: path.dirname(fileURLToPath(import.meta.url)),
    npmDir: artifacts?.npm ?? (existsSync(path.join(adjacentNpm, 'bin/npm-cli.js')) ? adjacentNpm : undefined),
    dshArtifactsDir: artifacts?.dsh,
    packageArchivesDir: artifacts?.packages,
  }
}

export async function runSandbox(input: {
  workspaceDir: string
  workspaceMode: 'ro' | 'rw'
  pinnedRoot?: string
  command: string
  args?: readonly string[]
  stdin?: Buffer
  maxOutputBytes: number
  timeoutMs?: number
  withNode?: boolean
}): Promise<SandboxResult> {
  const pinned = input.pinnedRoot ? pinWorkspaceCheckout(input.pinnedRoot, input.workspaceDir) : undefined
  const start = () => {
    const launch = buildSandboxLaunch({
      workspaceDir: input.workspaceDir,
      workspaceMode: input.workspaceMode,
      ...(pinned !== undefined ? { workspaceFd: 3 } : {}),
      command: input.command,
      args: [...(input.args ?? [])],
      ...(input.withNode ? sandboxRuntime() : {}),
    })
    return new Promise<SandboxResult>((resolve, reject) => {
      const child = spawn(launch.file, launch.args, { env: launch.env, stdio: ['pipe', 'pipe', 'pipe', ...(pinned === undefined ? [] : [pinned])] })
      if (!child.stdin || !child.stdout || !child.stderr) throw new Error('Sandbox pipes could not be opened.')
      const stdout: Buffer[] = []
      const stderr: Buffer[] = []
      let stdoutBytes = 0
      let stderrBytes = 0
      let error: Error | undefined
      function stop(reason: Error): void {
        if (error) return
        error = reason
        child.kill('SIGKILL')
      }
      const timer = setTimeout(() => stop(new Error('Sandbox command timed out')), input.timeoutMs ?? 30_000)
      child.stdout.on('data', (buffer: Buffer) => {
        if ((stdoutBytes += buffer.length) > input.maxOutputBytes) stop(new Error('Sandbox output exceeded its configured limit'))
        else stdout.push(buffer)
      })
      child.stderr.on('data', (buffer: Buffer) => {
        if ((stderrBytes += buffer.length) <= 16_384) stderr.push(buffer)
      })
      child.stdin.on('error', () => { /* exit status is authoritative if the child closes stdin */ })
      child.once('error', err => { error ??= err })
      child.once('close', code => {
        clearTimeout(timer)
        if (error) reject(error)
        else resolve({ stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), code: code ?? 1 })
      })
      child.stdin.end(input.stdin)
    })
  }
  try { return start() } finally { if (pinned !== undefined) closeSync(pinned) }
}

export interface WorkspaceFileResult {
  text: string
  image?: { data: string; mimeType: string }
}

export async function runWorkspaceFileOperationResult(workspaceDir: string, operation: WorkspaceFileOperation, pinnedRoot?: string): Promise<WorkspaceFileResult> {
  const isBinaryRead = operation.kind === 'read' && (operation.encoding === 'image' || operation.encoding === 'base64')
  const result = await runSandbox({
    workspaceDir, pinnedRoot,
    workspaceMode: operation.kind === 'usage' || operation.kind === 'read' || operation.kind === 'grep' ? 'ro' : 'rw',
    command: SANDBOX_NODE,
    args: ['--input-type=module', '-e', `await import('${SANDBOX_MODULES}/file-worker.js')`],
    stdin: Buffer.from(JSON.stringify(operation)),
    maxOutputBytes: isBinaryRead ? 2 * 1024 * 1024 : 512 * 1024,
    timeoutMs: 10_000,
    withNode: true,
  })
  if (result.code !== 0) throw new Error('Isolated file operation failed')
  const parsed = JSON.parse(result.stdout.toString()) as {
    ok?: boolean
    text?: string
    image?: { data?: unknown; mimeType?: unknown }
    code?: string
    opIndex?: number
  }
  if (typeof parsed.text !== 'string') throw new Error('Invalid file worker result')
  if (!parsed.ok) {
    if (typeof parsed.code === 'string') throw new EditError(parsed.text, parsed.code, parsed.opIndex)
    throw new Error(parsed.text)
  }
  const image =
    parsed.image && typeof parsed.image.data === 'string' && typeof parsed.image.mimeType === 'string'
      ? { data: parsed.image.data, mimeType: parsed.image.mimeType }
      : undefined
  return { text: parsed.text, ...(image ? { image } : {}) }
}

export async function runWorkspaceFileOperation(workspaceDir: string, operation: WorkspaceFileOperation): Promise<string> {
  return (await runWorkspaceFileOperationResult(workspaceDir, operation)).text
}
