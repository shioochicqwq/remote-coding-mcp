import { SANDBOX_WORKSPACE } from './sandbox.js'
import { batchEditWorkspaceFile, grepWorkspace, readWorkspaceFile, writeWorkspaceFile } from './local-tools.js'
import { EditError, type EditOperation } from './pareto-edit.js'

export type WorkspaceFileOperation =
  | { kind: 'read'; filePath: string; offsetLine?: number; limitLines: number; maxBytes: number; offsetByte?: number }
  | { kind: 'grep'; pattern: string; subpath?: string; caseSensitive?: boolean; maxMatches?: number; maxBytes: number; offsetMatches?: number; literal?: boolean }
  | { kind: 'edit'; filePath: string; edits: EditOperation[] }
  | { kind: 'write'; filePath: string; content: string; overwrite?: boolean }

async function run(operation: WorkspaceFileOperation): Promise<string> {
  const input = { ...operation, workspaceRoot: SANDBOX_WORKSPACE }
  switch (input.kind) {
    case 'read': return readWorkspaceFile(input)
    case 'grep': return grepWorkspace(input)
    case 'edit': return batchEditWorkspaceFile(input)
    case 'write': return writeWorkspaceFile(input)
    default: throw new Error('Unsupported workspace operation')
  }
}

async function main(): Promise<void> {
  process.umask(0o077)
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of process.stdin) {
    size += chunk.length
    if (size > 3 * 1024 * 1024) throw new Error('Workspace operation input too large')
    chunks.push(chunk)
  }
  const operation = JSON.parse(Buffer.concat(chunks).toString('utf8')) as WorkspaceFileOperation
  process.stdout.write(JSON.stringify({ ok: true, text: await run(operation) }))
}

void main().catch((error: unknown) => {
  process.stdout.write(JSON.stringify({
    ok: false,
    text: error instanceof Error ? error.message : 'Workspace operation failed',
    ...(error instanceof EditError ? { code: error.code, opIndex: error.opIndex } : {}),
  }))
})
