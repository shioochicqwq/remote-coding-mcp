import { topWorkspaceUsage } from './disk.js'
import { SANDBOX_WORKSPACE } from './sandbox.js'
import {
  batchEditWorkspaceFile,
  grepWorkspace,
  type ReadEncoding,
  type ReadFileResult,
  readWorkspaceFileContent,
  writeWorkspaceFile,
} from './local-tools.js'
import { EditError, type EditOperation } from './pareto-edit.js'

export type WorkspaceFileOperation =
  | { kind: 'usage' }
  | { kind: 'read'; filePath: string; offsetLine?: number; limitLines: number; maxBytes: number; offsetByte?: number; encoding?: ReadEncoding }
  | { kind: 'grep'; pattern: string; subpath?: string; caseSensitive?: boolean; maxMatches?: number; maxBytes: number; offsetMatches?: number; literal?: boolean }
  | { kind: 'edit'; filePath: string; edits?: EditOperation[]; old_string?: string; new_string?: string; replace_all?: boolean }
  | { kind: 'write'; filePath: string; content: string; overwrite?: boolean }

async function run(operation: WorkspaceFileOperation): Promise<ReadFileResult> {
  const input = { ...operation, workspaceRoot: SANDBOX_WORKSPACE }
  switch (input.kind) {
    case 'usage': return { text: JSON.stringify(await topWorkspaceUsage(input.workspaceRoot)) }
    case 'read': return readWorkspaceFileContent(input)
    case 'grep': return { text: await grepWorkspace(input) }
    case 'edit': return { text: await batchEditWorkspaceFile(input) }
    case 'write': return { text: await writeWorkspaceFile(input) }
    default: throw new Error('Unsupported workspace operation')
  }
}

async function main(): Promise<void> {
  if (process.platform !== 'win32' && typeof process.umask === 'function') {
    process.umask(0o077)
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of process.stdin) {
    size += chunk.length
    if (size > 3 * 1024 * 1024) throw new Error('Workspace operation input too large')
    chunks.push(chunk)
  }
  const operation = JSON.parse(Buffer.concat(chunks).toString('utf8')) as WorkspaceFileOperation
  const result = await run(operation)
  process.stdout.write(JSON.stringify({ ok: true, text: result.text, ...(result.image ? { image: result.image } : {}) }))
}

void main().catch((error: unknown) => {
  process.stdout.write(JSON.stringify({
    ok: false,
    text: error instanceof Error ? error.message : 'Workspace operation failed',
    ...(error instanceof EditError ? { code: error.code, opIndex: error.opIndex } : {}),
  }))
})
