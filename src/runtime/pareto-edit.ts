/**
 * Reused and adapted from `shioochicqwq/dsh-preset-pareto` (commit 35f03cc, MIT):
 * - Unified `normalizeEditArgs` supporting primary `edits[]` array + silent single-edit fallback
 * - Atomic ordered `batch_edit` engine (`applyAtomicEdits`)
 * - UTF-8 BOM preservation (`splitBom`), exact literal occurrence counting
 * - Per-file serialization queue (`withFileMutationQueue`) and temp-file atomic write (`atomicWriteText`)
 * - Strict workspace path jail (`resolveJailedPath`) blocking traversal & symlink escapes
 */

import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

export interface EditOperation {
  old_string: string
  new_string: string
  replace_all?: boolean
}

export interface FlexibleEditArgs {
  edits?: EditOperation[]
  old_string?: string
  new_string?: string
  replace_all?: boolean
}

export interface NormalizedEditArgs {
  edits: EditOperation[]
  isBatch: boolean
}

/**
 * Normalizes primary `edits[]` batch arguments or silent single-edit fallback
 * (`{ old_string, new_string, replace_all? }`) while rejecting conflicting or empty payloads.
 */
export function normalizeEditArgs(args: FlexibleEditArgs = {}): NormalizedEditArgs {
  const hasEdits = args?.edits !== undefined
  const hasSingle =
    args?.old_string !== undefined ||
    args?.new_string !== undefined ||
    args?.replace_all !== undefined

  if (hasEdits && hasSingle) {
    throw new EditError(
      'batch_edit accepts either edits[] or (old_string, new_string), not both.',
      'EDIT_ARGS_CONFLICT',
    )
  }

  if (hasEdits) {
    return { edits: args.edits as EditOperation[], isBatch: true }
  }

  if (hasSingle) {
    return {
      edits: [
        {
          old_string: args.old_string as string,
          new_string: args.new_string as string,
          replace_all: Boolean(args.replace_all),
        },
      ],
      isBatch: false,
    }
  }

  throw new EditError(
    'batch_edit requires a non-empty edits[] array (or old_string and new_string).',
    'EDIT_ARGS_EMPTY',
  )
}

export interface AtomicEditResult {
  content: string
  operationsApplied: number
  totalReplacements: number
}

export class EditError extends Error {
  code: string
  opIndex?: number
  constructor(message: string, code: string, opIndex?: number) {
    super(message)
    this.name = 'EditError'
    this.code = code
    this.opIndex = opIndex
  }
}

export function splitBom(text: string): { bom: string; body: string } {
  if (text.startsWith('\uFEFF')) {
    return { bom: '\uFEFF', body: text.slice(1) }
  }
  return { bom: '', body: text }
}

export function countLiteralOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0
  let count = 0
  let pos = 0
  while (true) {
    const idx = haystack.indexOf(needle, pos)
    if (idx === -1) break
    count += 1
    pos = idx + needle.length
  }
  return count
}

const fileQueues = new Map<string, Promise<unknown>>()

export function withFileMutationQueue<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(filePath)
  const prev = fileQueues.get(key) ?? Promise.resolve()
  const next = prev.then(fn, fn)
  const cleanup = next.then(
    () => {
      if (fileQueues.get(key) === cleanup) fileQueues.delete(key)
    },
    () => {
      if (fileQueues.get(key) === cleanup) fileQueues.delete(key)
    },
  )
  fileQueues.set(key, cleanup)
  return next
}

export async function atomicWriteText(filePath: string, content: string, opts: { mode?: number; exclusive?: boolean } = {}): Promise<void> {
  const dir = path.dirname(filePath)
  await fs.mkdir(dir, { recursive: true })
  const tmpName = `.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
  const tmpPath = path.join(dir, tmpName)
  try {
    await fs.writeFile(tmpPath, content, { encoding: 'utf8', flag: 'wx', mode: opts.mode ?? 0o666 })
    if (opts.mode !== undefined) await fs.chmod(tmpPath, opts.mode)
    if (opts.exclusive) await fs.link(tmpPath, filePath)
    else await fs.rename(tmpPath, filePath)
    if (opts.exclusive) await fs.unlink(tmpPath).catch(() => {})
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {})
    throw err
  }
}

export function applyAtomicEdits(
  originalText: string,
  edits: EditOperation[],
  maxBatchSize = 32,
  maxBytes = Number.POSITIVE_INFINITY,
): AtomicEditResult {
  if (!Array.isArray(edits) || edits.length === 0) {
    throw new EditError('batch_edit requires a non-empty edits[] array.', 'EDIT_ARGS_EMPTY')
  }
  if (edits.length > maxBatchSize) {
    throw new EditError(
      `batch_edit supports at most ${maxBatchSize} edits per call (received ${edits.length}).`,
      'EDIT_BATCH_LIMIT_EXCEEDED',
    )
  }

  const { bom, body } = splitBom(originalText)
  let current = body
  let totalReplacements = 0

  for (let i = 0; i < edits.length; i++) {
    const op = edits[i]
    if (!op || typeof op !== 'object') {
      throw new EditError(`Edit #${i + 1} must be an object with old_string and new_string.`, 'INVALID_EDIT_ITEM', i)
    }
    const { old_string: oldStr, new_string: newStr, replace_all: replaceAll = false } = op
    if (typeof oldStr !== 'string' || oldStr.length === 0) {
      throw new EditError(`Edit #${i + 1} has an empty or non-string old_string.`, 'INVALID_OLD_STRING', i)
    }
    if (typeof newStr !== 'string') {
      throw new EditError(`Edit #${i + 1} has a non-string new_string.`, 'INVALID_NEW_STRING', i)
    }
    if (oldStr === newStr) {
      throw new EditError(`Edit #${i + 1} is a no-op (old_string equals new_string).`, 'NOOP_EDIT', i)
    }

    const matches = countLiteralOccurrences(current, oldStr)
    if (matches === 0) {
      throw new EditError(
        `Edit #${i + 1} failed: old_string not found in file (after ${i} prior edit(s)). Nothing was written.`,
        'EDIT_OP_NOT_FOUND',
        i,
      )
    }
    if (matches > 1 && !replaceAll) {
      throw new EditError(
        `Edit #${i + 1} failed: old_string matched ${matches} times. Provide more surrounding context or set replace_all: true. Nothing was written.`,
        'EDIT_OP_AMBIGUOUS',
        i,
      )
    }

    const copies = replaceAll ? matches : 1
    const nextBytes = Buffer.byteLength(bom) + Buffer.byteLength(current)
      + copies * (Buffer.byteLength(newStr) - Buffer.byteLength(oldStr))
    if (nextBytes > maxBytes) throw new EditError(`Edit #${i + 1} exceeds the output size limit. Nothing was written.`, 'EDIT_OUTPUT_TOO_LARGE', i)

    if (replaceAll) {
      current = current.replaceAll(oldStr, () => newStr)
      totalReplacements += matches
    } else {
      const idx = current.indexOf(oldStr)
      current = current.slice(0, idx) + newStr + current.slice(idx + oldStr.length)
      totalReplacements += 1
    }
  }

  return {
    content: bom + current,
    operationsApplied: edits.length,
    totalReplacements,
  }
}

/**
 * Resolves a relative path strictly inside `workspaceRoot`, blocking `..` traversal
 * and symlink escapes (both for existing targets and for new files under existing parents).
 */
export async function resolveJailedPath(
  workspaceRoot: string,
  requestedPath: string,
  options: { allowNonExistent?: boolean } = {},
): Promise<{ absPath: string; relPath: string }> {
  if (!requestedPath || requestedPath.includes('\0')) {
    throw new EditError('Invalid file path.', 'PATH_INVALID')
  }
  const realRoot = await fs.realpath(workspaceRoot)
  const candidate = path.isAbsolute(requestedPath)
    ? path.resolve(requestedPath)
    : path.resolve(realRoot, requestedPath)

  const checkWithinRoot = (resolved: string) => {
    const rel = path.relative(realRoot, resolved)
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new EditError(
        `Path "${requestedPath}" escapes the workspace boundary.`,
        'PATH_OUTSIDE_WORKSPACE',
      )
    }
    return rel || '.'
  }

  checkWithinRoot(candidate)

  // Walk upward to find the deepest existing ancestor and verify its realpath stays in root
  let probe = candidate
  const missingSegments: string[] = []
  while (true) {
    try {
      const realProbe = await fs.realpath(probe)
      checkWithinRoot(realProbe)
      const finalAbs = missingSegments.length
        ? path.join(realProbe, ...missingSegments.reverse())
        : realProbe
      const relPath = checkWithinRoot(finalAbs)
      if (!options.allowNonExistent && missingSegments.length > 0) {
        throw new EditError(`Path "${requestedPath}" does not exist.`, 'PATH_NOT_FOUND')
      }
      return { absPath: finalAbs, relPath }
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT') {
        const parent = path.dirname(probe)
        if (parent === probe) {
          throw new EditError(`Path "${requestedPath}" could not be resolved.`, 'PATH_INVALID')
        }
        missingSegments.push(path.basename(probe))
        probe = parent
        continue
      }
      throw err
    }
  }
}
