import fs from 'node:fs/promises'
import path from 'node:path'
import zlib from 'node:zlib'
import { NATIVE_ID } from './store.js'

/** DSH headless mounts the checkout here, so an imported session must record this cwd. */
export const IMPORTED_SESSION_CWD = '/workspace'
const HEADER_LIMIT = 64 * 1024
const LOG_LIMIT_BYTES = 64 * 1024 * 1024
const MAX_LISTED = 200

export interface ImportableSession {
  native_session_id: string
  title: string | null
  cwd: string
  messages: number
  updated_at: number
  bytes: number
  file: string
}

interface Header {
  type: 'session'
  version?: number
  id?: string
  cwd?: string
  createdAt?: number
  delegationDepth?: number
  origin?: string
  agentPreset?: string
  [key: string]: unknown
}

function zstdAvailable(): boolean {
  return typeof (zlib as unknown as { zstdDecompressSync?: unknown }).zstdDecompressSync === 'function'
}

function decodeLog(compressed: Buffer): string {
  if (!zstdAvailable()) throw new Error('This Node runtime cannot read DSH session logs (zstd unavailable).')
  return (zlib as unknown as { zstdDecompressSync(input: Buffer): Buffer }).zstdDecompressSync(compressed).toString('utf8')
}

function encodeLog(text: string): Buffer {
  return (zlib as unknown as { zstdCompressSync(input: Buffer): Buffer }).zstdCompressSync(Buffer.from(text, 'utf8'))
}

/** Same escaping as @deepseek-ai/dsh-session-persistence-jsonl, so DSH finds the log. */
export function sessionDirectoryName(cwd: string): string {
  if (!cwd) throw new Error('A session workspace path is required.')
  let readable = ''
  let separatorRun = false
  for (let index = 0; index < cwd.length; index++) {
    const code = cwd.charCodeAt(index)
    const char = String.fromCharCode(code)
    if (char === '/' || char === '\\' || char === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (char !== '~' && /^[A-Za-z0-9._-]$/.test(char)) {
      readable += char
      separatorRun = false
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0')
      separatorRun = false
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`
}

function parseLines(text: string): Record<string, unknown>[] {
  const lines: Record<string, unknown>[] = []
  for (const line of text.split('\n')) {
    if (!line) continue
    try {
      const parsed = JSON.parse(line)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) lines.push(parsed as Record<string, unknown>)
    } catch { /* keep scanning: one damaged record must not hide the header */ }
  }
  return lines
}

function headerOf(lines: readonly Record<string, unknown>[]): Header | null {
  const first = lines.find(line => line.type === 'session')
  return first ? first as unknown as Header : null
}

function userMessages(lines: readonly Record<string, unknown>[]): number {
  let count = 0
  for (const line of lines) {
    if (line.type !== 'user/message') continue
    const content = (line.data as { content?: unknown } | undefined)?.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      const text = (block as { type?: string; text?: unknown })?.text
      if ((block as { type?: string })?.type === 'text' && typeof text === 'string' && text.trim()) count++
    }
  }
  return count
}

function titleOf(lines: readonly Record<string, unknown>[]): string | null {
  for (const line of lines) {
    if (line.type !== 'session/title' && line.type !== 'title') continue
    const data = line.data as { title?: unknown } | undefined
    const value = typeof data?.title === 'string' ? data.title : (line as { title?: unknown }).title
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 200)
  }
  return null
}

function isTemporary(cwd: string): boolean {
  return cwd === '/tmp' || cwd.startsWith('/tmp/') || cwd === '/var/tmp' || cwd.startsWith('/var/tmp/')
}

function isSubsession(header: Header): boolean {
  return header.origin === 'subagent' || (typeof header.delegationDepth === 'number' && header.delegationDepth > 0)
}

async function readSessionFile(file: string): Promise<string> {
  const stat = await fs.lstat(file)
  if (!stat.isFile() || stat.size > LOG_LIMIT_BYTES) throw new Error('Session log is too large or not a regular file.')
  return decodeLog(await fs.readFile(file))
}

export function zstdSessionSupport(): boolean {
  return zstdAvailable()
}

/** Read-only listing; skips subagent, blank and temporary-test sessions. */
export async function listImportableSessions(root: string, limit = 50): Promise<ImportableSession[]> {
  const entries: ImportableSession[] = []
  let projects: string[]
  try { projects = await fs.readdir(root) } catch { return [] }
  for (const project of projects) {
    const projectDir = path.join(root, project)
    let sessions: string[]
    try {
      if (!(await fs.lstat(projectDir)).isDirectory()) continue
      sessions = await fs.readdir(projectDir)
    } catch { continue }
    for (const name of sessions) {
      const file = path.join(projectDir, name, 'session.v4.jsonl.zstd')
      try {
        const stat = await fs.lstat(file)
        if (!stat.isFile() || stat.size > LOG_LIMIT_BYTES) continue
        const text = decodeLog(await fs.readFile(file))
        const lines = parseLines(text)
        const header = headerOf(lines)
        if (!header || typeof header.id !== 'string' || !NATIVE_ID.test(header.id)) continue
        if (isSubsession(header)) continue
        const cwd = typeof header.cwd === 'string' ? header.cwd : ''
        if (!cwd || isTemporary(cwd)) continue
        const messages = userMessages(lines)
        if (messages === 0) continue
        entries.push({ native_session_id: header.id, title: titleOf(lines), cwd, messages,
          updated_at: typeof header.createdAt === 'number' ? header.createdAt : stat.mtimeMs, bytes: stat.size, file })
      } catch { continue }
    }
  }
  return entries.sort((a, b) => b.updated_at - a.updated_at).slice(0, limit)
}

export interface ImportedSession {
  native_session_id: string
  title: string | null
  source_cwd: string
  messages: number
}

/**
 * Copy one existing DSH session into a fresh RCM session directory and point its
 * recorded cwd at the sandbox workspace mount. The source log is only read.
 * Headless adoption refuses presets and subagent origin, so those records are
 * removed/rewritten here; the original session is left untouched.
 */
export async function importSessionInto(sessionsRoot: string, file: string, expectedId: string): Promise<ImportedSession> {
  const text = await readSessionFile(file)
  const lines = parseLines(text)
  const header = headerOf(lines)
  if (!header || header.id !== expectedId || !NATIVE_ID.test(expectedId)) throw new Error('Session not found or malformed.')
  if (isSubsession(header)) throw new Error('Sub-sessions cannot be imported.')
  const sourceCwd = typeof header.cwd === 'string' ? header.cwd : ''
  if (!sourceCwd) throw new Error('The session recorded no working directory.')
  const messages = userMessages(lines)
  if (messages === 0) throw new Error('Blank sessions cannot be imported.')
  const out: string[] = []
  for (const line of lines) {
    if (line.type === 'agent-preset/selected') continue
    if (line.type === 'session') {
      delete (line as { agentPreset?: unknown }).agentPreset
      if ((line as { origin?: unknown }).origin === 'subagent') delete (line as { origin?: unknown }).origin
      line.cwd = IMPORTED_SESSION_CWD
      out.push(JSON.stringify(line))
      continue
    }
    if (line.type === 'user/message') {
      const data = line.data as { content?: unknown } | undefined
      if (Array.isArray(data?.content)) {
        for (const block of data.content) {
          const part = block as { type?: string; text?: unknown }
          if (part?.type === 'text' && typeof part.text === 'string' && part.text.includes(sourceCwd)) {
            part.text = part.text.split(sourceCwd).join(IMPORTED_SESSION_CWD)
          }
        }
      }
    }
    out.push(JSON.stringify(line))
  }
  const dir = path.join(sessionsRoot, sessionDirectoryName(IMPORTED_SESSION_CWD), expectedId)
  await fs.mkdir(path.dirname(dir), { recursive: true, mode: 0o700 })
  await fs.mkdir(dir, { mode: 0o700 })
  const target = path.join(dir, 'session.v4.jsonl.zstd')
  // DSH stores the header in its own leading Zstandard frame and rejects a
  // monolithic log, so write the rewritten header frame followed by one
  // events frame. Each frame is a valid standalone zstd stream.
  const headerLine = out.shift()!
  const payload = Buffer.concat([encodeLog(headerLine + '\n'), ...(out.length ? [encodeLog(out.join('\n') + '\n')] : [])])
  const handle = await fs.open(target, 'wx', 0o600)
  try { await handle.writeFile(payload); await handle.sync() } finally { await handle.close() }
  return { native_session_id: expectedId, title: titleOf(lines), source_cwd: sourceCwd, messages }
}
