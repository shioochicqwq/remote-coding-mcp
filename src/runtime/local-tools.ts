import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  applyAtomicEdits,
  atomicWriteText,
  EditError,
  type EditOperation,
  resolveJailedPath,
  withFileMutationQueue,
} from './pareto-edit.js'

export interface ReadOptions {
  workspaceRoot: string
  filePath: string
  offsetLine?: number
  limitLines?: number
  maxBytes?: number
}

export async function readWorkspaceFile(opts: ReadOptions): Promise<string> {
  const { absPath, relPath } = await resolveJailedPath(opts.workspaceRoot, opts.filePath)
  const stat = await fs.stat(absPath)
  if (!stat.isFile()) {
    throw new EditError(`Path "${relPath}" is not a regular file.`, 'NOT_A_FILE')
  }

  const raw = await fs.readFile(absPath, 'utf8')
  const allLines = raw.split(/\r?\n/)
  const totalLines = allLines.length
  const startLine = Math.max(1, opts.offsetLine ?? 1)
  const limitLines = Math.max(1, opts.limitLines ?? 500)
  const maxBytes = Math.max(512, opts.maxBytes ?? 32 * 1024)

  if (startLine > totalLines && totalLines > 0) {
    return `File: ${relPath} (${totalLines} lines total)\nRequested offset_line=${startLine} is past EOF.`
  }

  const outLines: string[] = []
  let usedBytes = 0
  let endLine = startLine - 1
  let truncatedByBytes = false

  for (let i = startLine - 1; i < Math.min(totalLines, startLine - 1 + limitLines); i++) {
    const formatted = `${i + 1}|${allLines[i]}`
    const lineBytes = Buffer.byteLength(formatted, 'utf8') + 1
    if (usedBytes + lineBytes > maxBytes && outLines.length > 0) {
      truncatedByBytes = true
      break
    }
    outLines.push(formatted)
    usedBytes += lineBytes
    endLine = i + 1
  }

  const truncated = endLine < totalLines
  const header = `File: ${relPath} | lines ${startLine}-${endLine} of ${totalLines} (${stat.size} bytes)`
  const footer = truncated
    ? `\n[TRUNCATED${truncatedByBytes ? ' (byte limit)' : ''}: showing up to line ${endLine}/${totalLines}. Call read with offset_line=${endLine + 1} to continue.]`
    : ''

  return `${header}\n${outLines.join('\n')}${footer}`
}

export interface GrepOptions {
  workspaceRoot: string
  pattern: string
  subpath?: string
  maxMatches?: number
  maxBytes?: number
  caseSensitive?: boolean
}

async function tryRipgrep(
  searchRoot: string,
  workspaceRoot: string,
  pattern: string,
  maxMatches: number,
  caseSensitive: boolean,
): Promise<string[] | null> {
  return new Promise((resolve) => {
    const args = ['--line-number', '--no-heading', '--color', 'never', '--max-count', String(maxMatches)]
    if (!caseSensitive) args.push('--ignore-case')
    args.push('--', pattern, searchRoot)

    const proc = spawn('rg', args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    proc.stdout.on('data', (c: Buffer) => {
      out += c.toString('utf8')
    })
    proc.on('error', () => resolve(null))
    proc.on('close', (code) => {
      if (code === 0 || code === 1) {
        const lines = out
          .split(/\r?\n/)
          .filter(Boolean)
          .slice(0, maxMatches)
          .map((line) => {
            if (line.startsWith(workspaceRoot)) {
              return line.slice(workspaceRoot.length).replace(/^[/\\]/, '')
            }
            return line
          })
        resolve(lines)
      } else {
        resolve(null)
      }
    })
  })
}

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', '.next', 'target', '__pycache__'])

async function fallbackNodeGrep(
  searchRoot: string,
  workspaceRoot: string,
  pattern: string,
  maxMatches: number,
  caseSensitive: boolean,
): Promise<string[]> {
  const results: string[] = []
  let regex: RegExp
  try {
    regex = new RegExp(pattern, caseSensitive ? '' : 'i')
  } catch {
    const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    regex = new RegExp(escaped, caseSensitive ? '' : 'i')
  }

  async function walk(target: string): Promise<void> {
    if (results.length >= maxMatches) return
    const st = await fs.lstat(target)
    if (st.isSymbolicLink()) return
    if (st.isDirectory()) {
      const base = path.basename(target)
      if (SKIP_DIRS.has(base)) return
      const entries = await fs.readdir(target)
      for (const entry of entries) {
        if (results.length >= maxMatches) break
        await walk(path.join(target, entry))
      }
      return
    }
    if (!st.isFile() || st.size > 2 * 1024 * 1024) return
    const buf = await fs.readFile(target)
    if (buf.includes(0)) return // skip binary files
    const rel = path.relative(workspaceRoot, target)
    const lines = buf.toString('utf8').split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      if (regex.test(lines[i])) {
        results.push(`${rel}:${i + 1}:${lines[i]}`)
        if (results.length >= maxMatches) break
      }
    }
  }

  await walk(searchRoot)
  return results
}

export async function grepWorkspace(opts: GrepOptions): Promise<string> {
  const realRoot = await fs.realpath(opts.workspaceRoot)
  const { absPath: searchRoot, relPath } = opts.subpath
    ? await resolveJailedPath(realRoot, opts.subpath)
    : { absPath: realRoot, relPath: '.' }
  const maxMatches = Math.min(200, Math.max(1, opts.maxMatches ?? 50))
  const maxBytes = Math.max(512, opts.maxBytes ?? 32 * 1024)
  const caseSensitive = opts.caseSensitive ?? true

  const rgMatches = await tryRipgrep(searchRoot, realRoot, opts.pattern, maxMatches, caseSensitive)
  const matches =
    rgMatches ?? (await fallbackNodeGrep(searchRoot, realRoot, opts.pattern, maxMatches, caseSensitive))

  if (matches.length === 0) {
    return `No matches for "${opts.pattern}" in ${relPath}.`
  }

  const kept: string[] = []
  let usedBytes = 0
  let truncated = false
  for (const m of matches) {
    const b = Buffer.byteLength(m, 'utf8') + 1
    if (usedBytes + b > maxBytes && kept.length > 0) {
      truncated = true
      break
    }
    kept.push(m)
    usedBytes += b
  }

  const header = `Grep "${opts.pattern}" in ${relPath}: ${kept.length} match(es)${matches.length >= maxMatches || truncated ? ' (truncated; narrow subpath or pattern for more)' : ''}`
  return `${header}\n${kept.join('\n')}`
}

export async function batchEditWorkspaceFile(opts: {
  workspaceRoot: string
  filePath: string
  edits: EditOperation[]
  maxBatchSize?: number
}): Promise<string> {
  const { absPath, relPath } = await resolveJailedPath(opts.workspaceRoot, opts.filePath)
  return withFileMutationQueue(absPath, async () => {
    const original = await fs.readFile(absPath, 'utf8')
    const result = applyAtomicEdits(original, opts.edits, opts.maxBatchSize ?? 32)
    await atomicWriteText(absPath, result.content)
    return `Applied ${result.operationsApplied} atomic edit(s) (${result.totalReplacements} replacement(s)) to ${relPath}.`
  })
}

export async function writeWorkspaceFile(opts: {
  workspaceRoot: string
  filePath: string
  content: string
  overwrite?: boolean
}): Promise<string> {
  const { absPath, relPath } = await resolveJailedPath(opts.workspaceRoot, opts.filePath, {
    allowNonExistent: true,
  })
  return withFileMutationQueue(absPath, async () => {
    let existed = false
    try {
      await fs.access(absPath)
      existed = true
    } catch {
      existed = false
    }
    if (existed && !opts.overwrite) {
      throw new EditError(
        `File "${relPath}" already exists. Pass overwrite=true to replace it, or use batch_edit for targeted changes.`,
        'FILE_EXISTS',
      )
    }
    await atomicWriteText(absPath, opts.content)
    const bytes = Buffer.byteLength(opts.content, 'utf8')
    return `${existed ? 'Overwrote' : 'Created'} ${relPath} (${bytes} bytes).`
  })
}
