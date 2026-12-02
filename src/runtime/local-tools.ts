import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  applyAtomicEdits,
  atomicWriteText,
  EditError,
  type EditOperation,
  normalizeEditArgs,
  resolveJailedPath,
  withFileMutationQueue,
} from './pareto-edit.js'

export type ReadEncoding = 'utf8' | 'base64' | 'image'

export interface ReadOptions {
  workspaceRoot: string
  filePath: string
  offsetLine?: number
  offsetByte?: number
  limitLines?: number
  maxBytes?: number
  encoding?: ReadEncoding
}

export interface ReadFileResult {
  text: string
  image?: { data: string; mimeType: string }
}

const MAX_IMAGE_BYTES = 1024 * 1024
const DEFAULT_BASE64_BYTES = 64 * 1024
const MAX_BASE64_BYTES = 256 * 1024
const SUPPORTED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

export function detectBinaryMimeType(header: Buffer): string {
  if (header.length >= 8 &&
      header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47 &&
      header[4] === 0x0d && header[5] === 0x0a && header[6] === 0x1a && header[7] === 0x0a) {
    return 'image/png'
  }
  if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
    return 'image/jpeg'
  }
  if (header.length >= 6 &&
      (header.subarray(0, 6).toString('ascii') === 'GIF87a' ||
       header.subarray(0, 6).toString('ascii') === 'GIF89a')) {
    return 'image/gif'
  }
  if (header.length >= 12 &&
      header.subarray(0, 4).toString('ascii') === 'RIFF' &&
      header.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp'
  }
  if (header.length >= 5 && header.subarray(0, 5).toString('ascii') === '%PDF-') {
    return 'application/pdf'
  }
  return 'application/octet-stream'
}

export async function readWorkspaceFileContent(opts: ReadOptions): Promise<ReadFileResult> {
  const encoding = opts.encoding ?? 'utf8'
  if (encoding === 'utf8') {
    return { text: await readWorkspaceFile(opts) }
  }
  if (encoding !== 'base64' && encoding !== 'image') {
    throw new EditError(`Unsupported read encoding "${String(opts.encoding)}". Use "utf8", "base64", or "image".`, 'INVALID_READ_ENCODING')
  }
  const { absPath, relPath } = await resolveJailedPath(opts.workspaceRoot, opts.filePath)
  const startByte = opts.offsetByte ?? 0
  if (!Number.isSafeInteger(startByte) || startByte < 0) {
    throw new EditError('Invalid read range.', 'READ_RANGE')
  }
  if (encoding === 'image' && startByte > 0) {
    throw new EditError('encoding="image" does not support offset_byte > 0; use encoding="base64" for chunked reads.', 'READ_RANGE')
  }
  const file = await fs.open(absPath, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0))
  try {
    const stat = await file.stat()
    if (!stat.isFile()) throw new EditError(`Path "${relPath}" is not a regular file.`, 'NOT_A_FILE')
    const headBuf = Buffer.alloc(Math.min(16, stat.size))
    if (headBuf.length > 0) {
      await file.read(headBuf, 0, headBuf.length, 0)
    }
    const mimeType = detectBinaryMimeType(headBuf)
    if (encoding === 'image') {
      if (!SUPPORTED_IMAGE_MIMES.has(mimeType)) {
        throw new EditError(
          `File "${relPath}" is not a supported image (detected ${mimeType}; supported: png, jpeg, gif, webp). Use encoding="base64" for arbitrary binary files.`,
          'UNSUPPORTED_IMAGE_TYPE',
        )
      }
      if (stat.size > MAX_IMAGE_BYTES) {
        throw new EditError(
          `Image "${relPath}" (${stat.size} bytes) exceeds the ${MAX_IMAGE_BYTES} byte limit for encoding="image". Use encoding="base64" with offset_byte to read in chunks.`,
          'IMAGE_TOO_LARGE',
        )
      }
      const data = Buffer.allocUnsafe(stat.size)
      let pos = 0
      while (pos < stat.size) {
        const { bytesRead } = await file.read(data, pos, stat.size - pos, pos)
        if (!bytesRead) break
        pos += bytesRead
      }
      const slice = data.subarray(0, pos)
      return {
        text: `File: ${relPath} (${pos} bytes, ${mimeType})`,
        image: { data: slice.toString('base64'), mimeType },
      }
    }
    if (stat.size > 0 && startByte >= stat.size) {
      return { text: `File: ${relPath} (${stat.size} bytes, ${mimeType}, encoding=base64)\nRequested offset_byte=${startByte} is past EOF.` }
    }
    const requestedBytes = opts.maxBytes ?? DEFAULT_BASE64_BYTES
    const limit = Number.isFinite(requestedBytes)
      ? Math.max(512, Math.min(MAX_BASE64_BYTES, Math.trunc(requestedBytes)))
      : DEFAULT_BASE64_BYTES
    const toRead = Math.min(limit, Math.max(0, stat.size - startByte))
    const data = Buffer.allocUnsafe(toRead)
    let pos = 0
    while (pos < toRead) {
      const { bytesRead } = await file.read(data, pos, toRead - pos, startByte + pos)
      if (!bytesRead) break
      pos += bytesRead
    }
    const endByte = startByte + pos
    const lines = [
      `File: ${relPath} (${stat.size} bytes, ${mimeType}, encoding=base64)`,
      `bytes: ${startByte}-${endByte} of ${stat.size}`,
    ]
    if (endByte < stat.size) {
      lines.push(`next_offset_byte: ${endByte}`)
    }
    lines.push('--- base64 ---')
    lines.push(data.subarray(0, pos).toString('base64'))
    return { text: lines.join('\n') }
  } finally {
    await file.close()
  }
}

export async function readWorkspaceFile(opts: ReadOptions): Promise<string> {
  const { absPath, relPath } = await resolveJailedPath(opts.workspaceRoot, opts.filePath)
  const startLine = opts.offsetLine ?? 1
  const startByte = opts.offsetByte ?? 0
  const limitLines = opts.limitLines ?? 500
  const maxBytes = Math.max(512, Math.min(32 * 1024, opts.maxBytes ?? 32 * 1024))
  if (!Number.isSafeInteger(startLine) || startLine < 1 || !Number.isSafeInteger(startByte) || startByte < 0 ||
      !Number.isSafeInteger(limitLines) || limitLines < 1) throw new EditError('Invalid read range.', 'READ_RANGE')

  // Don't block opening a FIFO, or follow a symlink swapped in after path resolution.
  const file = await fs.open(absPath, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0))
  try {
    const stat = await file.stat()
    if (!stat.isFile()) throw new EditError(`Path "${relPath}" is not a regular file.`, 'NOT_A_FILE')
    const buffer = Buffer.allocUnsafe(16 * 1024)
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    function decode(bytes: Buffer): string {
      try {
        return decoder.decode(bytes)
      } catch {
        throw new EditError('This read window contains invalid UTF-8.', 'NOT_UTF8')
      }
    }
    const out: string[] = []
    let position = 0
    let line = 1
    let skipped = 0
    let used = 0
    let parts: Buffer[] = []
    let collected = 0
    let next: { line: number; byte: number } | undefined
    const firstLineByte = () => line === startLine ? startByte : 0
    const prefix = () => `${line}|`
    const rowBudget = () => maxBytes - used - Buffer.byteLength(prefix()) - 1
    const isContinuation = (n: number) => (n & 0xc0) === 0x80
    function finishLine(hasNewline: boolean, partial = false) {
      if (line < startLine) return
      if (skipped !== firstLineByte()) throw new EditError('offset_byte is past the end of this line.', 'READ_RANGE')
      let bytes = Buffer.concat(parts, collected)
      if (hasNewline && bytes.at(-1) === 13) bytes = bytes.subarray(0, bytes.length - 1)
      const budget = rowBudget()
      if (partial || bytes.length > budget) {
        if (out.length) { next = { line, byte: firstLineByte() }; return }
        let end = budget
        while (end > 0 && end < bytes.length && isContinuation(bytes[end])) end--
        bytes = bytes.subarray(0, end)
        const text = decode(bytes)
        out.push(prefix() + text)
        next = { line, byte: firstLineByte() + end }
        return
      }
      const row = prefix() + decode(bytes)
      used += Buffer.byteLength(row) + 1
      out.push(row)
    }
    outer: while (position < stat.size) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, stat.size - position), position)
      if (!bytesRead) break
      position += bytesRead
      const chunk = buffer.subarray(0, bytesRead)
      for (let i = 0; i < bytesRead;) {
        if (line >= startLine && (out.length >= limitLines || rowBudget() <= 0)) {
          next = { line, byte: firstLineByte() }
          break outer
        }
        const lf = chunk.indexOf(10, i)
        const end = lf < 0 ? bytesRead : lf
        if (line >= startLine) {
          const from = i + Math.min(end - i, firstLineByte() - skipped)
          skipped += from - i
          if (from < end) {
            if (!collected && firstLineByte() && isContinuation(chunk[from])) {
              throw new EditError('offset_byte must be a UTF-8 character boundary.', 'READ_RANGE')
            }
            const take = Math.min(end - from, rowBudget() + 4 - collected)
            if (take > 0) { parts.push(Buffer.from(chunk.subarray(from, from + take))); collected += take }
            if (take < end - from || (lf < 0 && collected >= rowBudget() + 4)) {
              finishLine(false, true)
              break outer
            }
          }
        }
        if (lf < 0) break
        finishLine(true)
        if (next) break outer
        line++
        parts = []
        collected = skipped = 0
        i = lf + 1
      }
    }
    // Preserve the existing split-on-newline convention (including a trailing empty line).
    if (!next && line >= startLine) {
      if (out.length >= limitLines || rowBudget() <= 0) next = { line, byte: firstLineByte() }
      else finishLine(false)
    }
    if (line < startLine) return `File: ${relPath} (${line} lines)\nRequested offset_line=${startLine} is past EOF.`
    const header = `File: ${relPath} (${stat.size} bytes)`
    const footer = next ? `\nnext_offset_line: ${next.line}\nnext_offset_byte: ${next.byte}` : ''
    return `${header}\n${out.join('\n')}${footer}`
  } finally {
    await file.close()
  }
}

export interface GrepOptions {
  workspaceRoot: string
  pattern: string
  subpath?: string
  maxMatches?: number
  maxBytes?: number
  caseSensitive?: boolean
  /** Number of matching lines to skip; use with the same query and unchanged checkout. */
  offsetMatches?: number
  literal?: boolean
}

const GREP_MAX_BYTES = 32 * 1024
const GREP_MAX_LINE_BYTES = 2 * 1024
const GREP_RG_PREVIEW_COLUMNS = 1024
const GREP_TIMEOUT_MS = 8_000 // shorter than the isolated file worker's deadline
const GREP_SHORTENED = ' [truncated]'

function visibleGrepText(text: string): string {
  // Keep each rendered match on one line, including filenames and any binary bytes in the source.
  return text.replace(/[\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (ch) => {
    if (ch === '\\') return '\\\\'
    if (ch === '\n') return '\\n'
    if (ch === '\r') return '\\r'
    if (ch === '\t') return '\\t'
    return `\\u{${ch.codePointAt(0)!.toString(16)}}`
  })
}

function clipGrepText(text: string, budget: number, alreadyClipped = false): string {
  if (!alreadyClipped && Buffer.byteLength(text) <= budget) return text
  let bytesLeft = budget - Buffer.byteLength(GREP_SHORTENED)
  let end = 0
  for (const ch of text) {
    bytesLeft -= Buffer.byteLength(ch)
    if (bytesLeft < 0) break
    end += ch.length
  }
  return text.slice(0, end) + GREP_SHORTENED
}

export async function grepWorkspace(opts: GrepOptions): Promise<string> {
  if (!opts.pattern || /[\0\r\n]/u.test(opts.pattern) || Buffer.byteLength(opts.pattern) > 4096) {
    throw new EditError('Grep pattern must be a non-empty single line, at most 4096 UTF-8 bytes, without NULs.', 'INVALID_GREP_PATTERN')
  }
  const offset = opts.offsetMatches ?? 0
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new EditError('offset_matches must be a non-negative safe integer.', 'INVALID_GREP_OFFSET')
  }
  const realRoot = await fs.realpath(opts.workspaceRoot).catch(() => {
    throw new EditError('Could not resolve grep workspace.', 'INVALID_GREP_PATH')
  })
  const { absPath, relPath } = opts.subpath
    ? await resolveJailedPath(realRoot, opts.subpath).catch((err: unknown) => {
        if (err instanceof EditError) {
          throw new EditError(clipGrepText(visibleGrepText(err.message), 384), err.code)
        }
        throw new EditError('Could not resolve grep subpath.', 'INVALID_GREP_PATH')
      })
    : { absPath: realRoot, relPath: '.' }
  const stat = await fs.lstat(absPath).catch(() => {
    throw new EditError('Could not inspect grep subpath.', 'INVALID_GREP_PATH')
  })
  if (!stat.isFile() && !stat.isDirectory()) {
    throw new EditError('Grep requires a regular file or directory.', 'INVALID_GREP_PATH')
  }

  const requestedMatches = opts.maxMatches ?? 50
  const requestedBytes = opts.maxBytes ?? GREP_MAX_BYTES
  const maxMatches = Number.isNaN(requestedMatches) ? 50 : Math.min(200, Math.max(1, Math.trunc(requestedMatches)))
  const maxBytes = Number.isNaN(requestedBytes) ? GREP_MAX_BYTES : Math.min(GREP_MAX_BYTES, Math.max(512, Math.trunc(requestedBytes)))
  const label = `"${clipGrepText(visibleGrepText(opts.pattern), 80)}" in ${clipGrepText(visibleGrepText(relPath), 64)}`
  const header = (count: number, hasMore: boolean) => `Grep ${label}: ${count} match(es)${hasMore ? ' (truncated)' : ''}`
  const footer = (next: number) => `\n[TRUNCATED: next_offset_matches=${next}. Call grep with offset_matches=${next}, the same query, and an unchanged checkout.]`
  // Reserve enough space for metadata so even a full page respects the byte ceiling.
  const bodyBudget = maxBytes - Buffer.byteLength(header(maxMatches, true) + footer(Number.MAX_SAFE_INTEGER))
  const lineBudget = Math.min(GREP_MAX_LINE_BYTES, bodyBudget - 1)
  const pathBudget = Math.min(768, Math.floor(lineBudget / 2))

  const args = [
    '--line-number', '--with-filename', '--no-heading', '--null', '--color', 'never',
    '--sort', 'path', '--line-buffered', '--no-config', '--no-ignore-global',
    // Normal binary detection can emit unframed warnings on stdout. Text mode ensures NUL always
    // ends the path field; any NUL in match text is escaped when rendering. Keep native previews bounded.
    '--text', '--max-columns', String(GREP_RG_PREVIEW_COLUMNS), '--max-columns-preview',
    opts.caseSensitive === false ? '--ignore-case' : '--case-sensitive',
  ]
  if (opts.literal) args.push('--fixed-strings')
  const relativePrefix = `.${path.sep}`
  args.push('--', opts.pattern, relPath === '.' ? '.' : relativePrefix + relPath)

  return new Promise((resolve, reject) => {
    const proc = spawn('rg', args, {
      cwd: realRoot,
      env: { PATH: process.env.PATH, LANG: 'C.UTF-8' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const stderr = Buffer.alloc(8192)
    let stderrUsed = 0
    const field = Buffer.alloc(8192)
    const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
    let fieldUsed = 0
    let fieldClipped = false
    let matchPath: string | undefined
    let skipped = 0
    let usedBytes = 0
    let hasMore = false
    let error: EditError | undefined
    const matches: string[] = []

    function stop(err: EditError) {
      error ??= err
      proc.kill('SIGKILL')
    }
    const timer = setTimeout(() => stop(new EditError('Grep timed out; narrow the subpath or pattern.', 'GREP_TIMEOUT')), GREP_TIMEOUT_MS)
    function decodeField(start = 0, end = fieldUsed): string {
      const decoded = decoder.decode(field.subarray(start, end), { stream: fieldClipped })
      if (fieldClipped) decoder.decode() // discard a partial UTF-8 sequence at the capture boundary
      return decoded
    }

    proc.stdout.on('data', (chunk: Buffer) => {
      for (let i = 0; i < chunk.length && !hasMore && !error;) {
        const delimiter = matchPath === undefined ? 0 : 10
        const end = chunk.indexOf(delimiter, i)
        const length = (end < 0 ? chunk.length : end) - i
        // Don't even copy fields for skipped records. For retained records cap both raw fields,
        // then apply the byte budget again after escaping, with room for a visible truncation marker.
        if (skipped >= offset && matches.length < maxMatches) {
          const copied = chunk.copy(field, fieldUsed, i, i + Math.min(length, field.length - fieldUsed))
          fieldUsed += copied
          fieldClipped ||= copied < length
        }
        if (end < 0) break
        i = end + 1
        if (matchPath === undefined) {
          if (skipped < offset || matches.length >= maxMatches) {
            matchPath = ''
          } else {
            const name = decodeField()
            const relativeName = name.startsWith(relativePrefix) ? name.slice(relativePrefix.length) : name
            matchPath = clipGrepText(visibleGrepText(relativeName), pathBudget, fieldClipped)
          }
        } else if (skipped < offset) {
          skipped++
          matchPath = undefined
        } else if (matches.length >= maxMatches) {
          hasMore = true
        } else {
          const colon = field.subarray(0, fieldUsed).indexOf(58)
          const lineNumber = colon >= 1 && colon <= 20 ? field.toString('ascii', 0, colon) : ''
          if (!/^[0-9]+$/u.test(lineNumber)) {
            stop(new EditError('Ripgrep emitted an unexpected match record.', 'GREP_BAD_OUTPUT'))
            return
          }
          const endOfText = !fieldClipped && field[fieldUsed - 1] === 13 ? fieldUsed - 1 : fieldUsed
          const prefix = `${matchPath}:${lineNumber}:`
          const body = visibleGrepText(decodeField(colon + 1, endOfText))
          const formatted = prefix + clipGrepText(body, lineBudget - Buffer.byteLength(prefix), fieldClipped)
          const bytes = Buffer.byteLength(formatted) + 1
          if (usedBytes + bytes > bodyBudget) {
            hasMore = true
          } else {
            matches.push(formatted)
            usedBytes += bytes
          }
          matchPath = undefined
        }
        fieldUsed = 0
        fieldClipped = false
      }
      if (hasMore) proc.kill('SIGKILL')
    })
    proc.stderr.on('data', (chunk: Buffer) => {
      stderrUsed += chunk.copy(stderr, stderrUsed, 0, Math.min(chunk.length, stderr.length - stderrUsed))
    })
    proc.once('error', (err: NodeJS.ErrnoException) => {
      error ??= err.code === 'ENOENT'
        ? new EditError('Grep requires ripgrep (rg on PATH).', 'GREP_UNAVAILABLE')
        : new EditError('Could not start ripgrep.', 'GREP_FAILED')
    })
    proc.once('close', (code) => {
      clearTimeout(timer)
      if (error) return reject(error)
      if (!hasMore && code !== 0 && code !== 1) {
        const diagnostic = clipGrepText(visibleGrepText(stderr.toString('utf8', 0, stderrUsed).trim()), 384)
        return reject(new EditError(`Ripgrep search failed${diagnostic ? `: ${diagnostic}` : '.'}`, 'GREP_FAILED'))
      }
      if (!matches.length) {
        return resolve(offset === 0 ? `No matches for ${label}.` : `No matches for ${label} after offset_matches=${offset}.`)
      }
      const continuation = hasMore ? footer(offset + matches.length) : ''
      resolve(`${header(matches.length, hasMore)}\n${matches.join('\n')}${continuation}`)
    })
  })
}

export async function batchEditWorkspaceFile(opts: {
  workspaceRoot: string
  filePath: string
  edits?: EditOperation[]
  old_string?: string
  new_string?: string
  replace_all?: boolean
  maxBatchSize?: number
}): Promise<string> {
  const { edits: normalizedEdits, isBatch } = normalizeEditArgs({
    edits: opts.edits,
    old_string: opts.old_string,
    new_string: opts.new_string,
    replace_all: opts.replace_all,
  })
  const { absPath, relPath } = await resolveJailedPath(opts.workspaceRoot, opts.filePath)
  return withFileMutationQueue(absPath, async () => {
    const file = await fs.open(absPath, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0))
    let original: string
    let mode: number
    try {
      const stat = await file.stat()
      if (!stat.isFile()) throw new EditError(`Path "${relPath}" is not a regular file.`, 'NOT_A_FILE')
      const maxEditBytes = 4 * 1024 * 1024
      if (stat.size > maxEditBytes) throw new EditError('File exceeds the 4 MiB batch_edit limit.', 'EDIT_FILE_TOO_LARGE')
      const data = Buffer.allocUnsafe(stat.size)
      let position = 0
      while (position < stat.size) {
        const { bytesRead } = await file.read(data, position, stat.size - position, position)
        if (!bytesRead) break
        position += bytesRead
      }
      const after = await file.stat()
      if (position !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) {
        throw new EditError('File size changed during edit. Read again and retry.', 'EDIT_FILE_CHANGED')
      }
      try {
        original = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data)
      } catch {
        throw new EditError('File is not valid UTF-8.', 'NOT_UTF8')
      }
      mode = stat.mode & 0o777
    } finally {
      await file.close()
    }
    const result = applyAtomicEdits(original, normalizedEdits, opts.maxBatchSize ?? 32, 4 * 1024 * 1024)
    await atomicWriteText(absPath, result.content, { mode })
    if (isBatch) {
      return `Applied ${result.operationsApplied} atomic edit(s) (${result.totalReplacements} replacement(s)) to ${relPath}.`
    }
    return `Applied ${result.totalReplacements} replacement(s) to ${relPath}.`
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
    const stat = await fs.lstat(absPath).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return undefined
      throw err
    })
    if (stat && !stat.isFile()) throw new EditError(`Path "${relPath}" is not a regular file.`, 'NOT_A_FILE')
    const existsError = () => new EditError(
      `File "${relPath}" already exists. Pass overwrite=true to replace it, or use batch_edit for targeted changes.`,
      'FILE_EXISTS',
    )
    if (stat && !opts.overwrite) throw existsError()
    try {
      await atomicWriteText(absPath, opts.content, { exclusive: !opts.overwrite, mode: stat ? stat.mode & 0o777 : undefined })
    } catch (err) {
      if (!opts.overwrite && (err as NodeJS.ErrnoException).code === 'EEXIST') throw existsError()
      throw err
    }
    const bytes = Buffer.byteLength(opts.content, 'utf8')
    return `${stat ? 'Overwrote' : 'Created'} ${relPath} (${bytes} bytes).`
  })
}
