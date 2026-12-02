/**
 * Lightweight, zero-dependency interactive CLI prompt primitives.
 *
 * Uses only Node.js built-ins (`node:readline/promises`, raw-mode TTY stdin, ANSI escapes)
 * with clean non-TTY / non-interactive fallbacks so piped and CI usage remains 100% compatible.
 */
import readline from 'node:readline/promises'
import { CliError, errorMessage, type Output } from './util.js'

export interface PromptReadable extends NodeJS.ReadableStream {
  isTTY?: boolean
  isRaw?: boolean
  setRawMode?: (mode: boolean) => void
}

export interface PromptWritable extends NodeJS.WritableStream {
  isTTY?: boolean
}

export interface PromptStreamIO {
  input?: PromptReadable
  output?: PromptWritable
  /** Override automatic TTY detection (defaults to Boolean(input.isTTY && output.isTTY)). */
  interactive?: boolean
}

export interface SelectOption<T extends string = string> {
  value: T
  label: string
  detail?: string
  disabled?: boolean
  disabledReason?: string
}

export interface MultiSelectOption<T extends string = string> {
  value: T
  label: string
  detail?: string
  checked?: boolean
  /** Always enabled; cannot be unchecked with Space. */
  locked?: boolean
  lockedReason?: string
  disabled?: boolean
  disabledReason?: string
}

export interface SelectOptions<T extends string = string> extends PromptStreamIO {
  defaultValue?: T
  /** Throw CliError instead of falling back to default when input is not a TTY. */
  requireTTY?: boolean
}

export interface MultiSelectOptions<T extends string = string> extends PromptStreamIO {
  defaultValues?: readonly T[]
  minSelected?: number
  requireTTY?: boolean
}

export interface TextInputOptions extends PromptStreamIO {
  defaultValue?: string
  validate?: (value: string) => string | null
  requireTTY?: boolean
}

export interface SecretInputOptions extends PromptStreamIO {
  /** Mask character echoed per typed char (default '*'; pass '' for completely silent). */
  mask?: string
  validate?: (value: string) => string | null
  /** Explicit value returned in non-interactive mode (never logged). */
  nonInteractiveFallback?: string
}

export interface ConfirmOptions extends PromptStreamIO {
  defaultValue?: boolean
  requireTTY?: boolean
}

export interface RetryOptions extends PromptStreamIO {
  maxAttempts?: number
  allowSkip?: boolean
  retryPrompt?: string
  outputStream?: Output | PromptWritable
  confirmFn?: (message: string, defaultValue: boolean) => Promise<boolean>
}

export type RetryResult<T> =
  | { ok: true; value: T; attempts: number }
  | { ok: false; skipped: true; error: Error; attempts: number }

const HIDE_CURSOR = '\x1b[?25l'
const SHOW_CURSOR = '\x1b[?25h'

export function isInteractiveTerminal(io: PromptStreamIO = {}): boolean {
  if (io.interactive !== undefined) return io.interactive
  const input = io.input ?? (process.stdin as PromptReadable)
  const output = io.output ?? (process.stdout as PromptWritable)
  return Boolean(input.isTTY && output.isTTY)
}

function hasInteractiveInput(io: PromptStreamIO): boolean {
  return io.interactive ?? Boolean((io.input ?? process.stdin).isTTY)
}

export function useColor(output: PromptWritable = process.stdout as PromptWritable): boolean {
  if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== '') return false
  return Boolean(output.isTTY)
}

function dim(text: string, color: boolean): string {
  return color ? `\x1b[2m${text}\x1b[0m` : text
}

function cyan(text: string, color: boolean): string {
  return color ? `\x1b[36m${text}\x1b[0m` : text
}

function bold(text: string, color: boolean): string {
  return color ? `\x1b[1m${text}\x1b[0m` : text
}

// ---------------------------------------------------------------------------
// Unified step & status formatting helpers
// ---------------------------------------------------------------------------

export function formatStepHeader(step: number, total: number, title: string): string {
  return `[${step}/${total}] ${title}`
}

export function formatSuccess(message: string): string {
  return `✓ ${message}`
}

export function formatWarning(message: string): string {
  return `! ${message}`
}

export function formatError(message: string): string {
  return `✗ ${message}`
}

function writeLine(target: Output | PromptWritable | undefined, line: string): void {
  if (!target) {
    process.stdout.write(`${line}\n`)
    return
  }
  if ('line' in target && typeof target.line === 'function') {
    target.line(line)
    return
  }
  ;(target as PromptWritable).write(`${line}\n`)
}

export function printStepHeader(
  step: number,
  total: number,
  title: string,
  target?: Output | PromptWritable,
): void {
  writeLine(target, formatStepHeader(step, total, title))
}

export function printSuccess(message: string, target?: Output | PromptWritable): void {
  writeLine(target, formatSuccess(message))
}

export function printWarning(message: string, target?: Output | PromptWritable): void {
  writeLine(target, formatWarning(message))
}

export function printError(message: string, target?: Output | PromptWritable): void {
  writeLine(target, formatError(message))
}

// ---------------------------------------------------------------------------
// Raw-mode keypress parser (zero external deps)
// ---------------------------------------------------------------------------

type KeyAction =
  | { type: 'up' }
  | { type: 'down' }
  | { type: 'enter' }
  | { type: 'space' }
  | { type: 'cancel' }
  | { type: 'backspace' }
  | { type: 'char'; char: string }

function parseKeyChunk(text: string): KeyAction[] {
  const actions: KeyAction[] = []
  let i = 0
  while (i < text.length) {
    const ch = text[i]!
    if (ch === '\u0003') {
      actions.push({ type: 'cancel' })
      i += 1
      continue
    }
    if (ch === '\r' || ch === '\n') {
      // Handle CRLF as a single enter
      if (ch === '\r' && text[i + 1] === '\n') i += 1
      actions.push({ type: 'enter' })
      i += 1
      continue
    }
    if (ch === '\u007f' || ch === '\b') {
      actions.push({ type: 'backspace' })
      i += 1
      continue
    }
    if (ch === '\x1b') {
      // CSI / SS3 arrow escape sequences: ESC [ A/B or ESC O A/B
      const next = text[i + 1]
      const third = text[i + 2]
      if ((next === '[' || next === 'O') && third !== undefined) {
        if (third === 'A') actions.push({ type: 'up' })
        else if (third === 'B') actions.push({ type: 'down' })
        // Skip full CSI sequence if longer (e.g. ESC [ 1 ; 5 A)
        i += 3
        while (i < text.length && next === '[' && !/[A-Za-z~]/.test(third) && !/[A-Za-z~]/.test(text[i]!)) {
          i += 1
        }
        continue
      }
      i += 1
      continue
    }
    if (ch === ' ') {
      actions.push({ type: 'space' })
      i += 1
      continue
    }
    if (ch >= ' ') {
      actions.push({ type: 'char', char: ch })
    }
    i += 1
  }
  return actions
}

function nextEnabledIndex<T extends { disabled?: boolean }>(
  items: readonly T[],
  from: number,
  direction: 1 | -1,
): number {
  const len = items.length
  if (len === 0) return -1
  for (let step = 1; step <= len; step += 1) {
    const idx = (from + direction * step + len) % len
    if (!items[idx]!.disabled) return idx
  }
  return from
}

/** Read a numbered menu in cooked mode, with no cursor escapes on redirected output. */
async function numberedPrompt<T>(
  input: PromptReadable,
  output: PromptWritable,
  question: string,
  parse: (answer: string) => { value: T } | { error: string },
): Promise<T> {
  const rl = readline.createInterface({ input, output, terminal: false })
  const signal = new AbortController()
  const cancel = () => signal.abort()
  rl.once('close', cancel)
  rl.once('SIGINT', cancel)
  try {
    for (;;) {
      const answer = await rl.question(`${question}: `, { signal: signal.signal })
      const parsed = parse(answer.trim())
      if ('value' in parsed) return parsed.value
      output.write(`${parsed.error}\n`)
    }
  } catch (error) {
    if (signal.signal.aborted) throw new CliError('Cancelled.')
    throw error
  } finally {
    rl.close()
  }
}

function formatNumberedOption(opt: SelectOption, index: number, marker: string): string {
  const detail = opt.detail ? `  (${opt.detail})` : ''
  const status = opt.disabled ? `  [unavailable${opt.disabledReason ? `: ${opt.disabledReason}` : ''}]` : ''
  return `  ${marker} ${index + 1}. ${opt.label}${detail}${status}\n`
}

// ---------------------------------------------------------------------------
// 1. Arrow-key or numbered single-select (`select`)
// ---------------------------------------------------------------------------

export async function select<T extends string>(
  message: string,
  options: readonly SelectOption<T>[],
  opts: SelectOptions<T> = {},
): Promise<T> {
  const enabled = options.filter((o) => !o.disabled)
  if (enabled.length === 0) {
    throw new CliError('No selectable options available.')
  }

  const defaultIndex = opts.defaultValue !== undefined
    ? options.findIndex((o) => o.value === opts.defaultValue && !o.disabled)
    : -1
  const initialIndex = defaultIndex >= 0 ? defaultIndex : options.findIndex((o) => !o.disabled)

  if (!hasInteractiveInput(opts)) {
    if (opts.requireTTY) {
      throw new CliError(
        'Interactive selection requires a TTY.',
        'Re-run with --non-interactive and explicit flags.',
      )
    }
    return options[initialIndex]!.value
  }

  const input = opts.input ?? process.stdin
  const output = opts.output ?? process.stdout
  if (!isInteractiveTerminal(opts)) {
    output.write(`${message}\n`)
    options.forEach((opt, index) => output.write(formatNumberedOption(opt, index, index === initialIndex ? '>' : ' ')))
    return numberedPrompt<T>(input, output, `Select an option [${initialIndex + 1}]`, (answer) => {
      const index = !answer ? initialIndex : /^\d+$/.test(answer) ? Number(answer) - 1
        : options.findIndex((opt) => opt.value.toLowerCase() === answer.toLowerCase())
      const picked = options[index]
      if (!picked) return { error: `Enter a number between 1 and ${options.length}.` }
      if (picked.disabled) {
        return { error: `Option ${index + 1} is unavailable${picked.disabledReason ? `: ${picked.disabledReason}` : ''}. Choose another option.` }
      }
      return { value: picked.value }
    })
  }
  const color = useColor(output)

  let cursor = initialIndex
  let renderedLines = 0

  const render = (finalized = false) => {
    if (renderedLines > 0) {
      output.write(`\x1b[${renderedLines}A\x1b[0J`)
    }
    const lines: string[] = []
    if (finalized) {
      const chosen = options[cursor]!
      lines.push(`${bold(message, color)} ${cyan(chosen.label, color)}`)
    } else {
      lines.push(`${bold(message, color)} ${dim('(↑/↓ or j/k, Enter to confirm)', color)}`)
      for (let i = 0; i < options.length; i += 1) {
        const opt = options[i]!
        const active = i === cursor
        const pointer = active ? cyan('❯', color) : ' '
        const detail = opt.detail ? ` ${dim(`— ${opt.detail}`, color)}` : ''
        if (opt.disabled) {
          const reason = opt.disabledReason ? ` (${opt.disabledReason})` : ' (unavailable)'
          lines.push(`  ${dim(`- ${opt.label}${reason}`, color)}`)
        } else {
          const label = active ? cyan(opt.label, color) : opt.label
          lines.push(`  ${pointer} ${label}${detail}`)
        }
      }
    }
    output.write(`${lines.join('\n')}\n`)
    renderedLines = lines.length
  }

  return new Promise<T>((resolve, reject) => {
    const wasRaw = Boolean(input.isRaw)
    output.write(HIDE_CURSOR)
    render(false)
    input.resume()
    input.setRawMode?.(true)

    const cleanup = () => {
      input.removeListener('data', onData)
      input.setRawMode?.(wasRaw)
      input.pause()
      output.write(SHOW_CURSOR)
    }

    const onData = (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      for (const action of parseKeyChunk(text)) {
        if (action.type === 'cancel') {
          cleanup()
          reject(new CliError('Cancelled.'))
          return
        }
        if (action.type === 'up' || (action.type === 'char' && action.char === 'k')) {
          cursor = nextEnabledIndex(options, cursor, -1)
          render(false)
        } else if (action.type === 'down' || (action.type === 'char' && action.char === 'j')) {
          cursor = nextEnabledIndex(options, cursor, 1)
          render(false)
        } else if (action.type === 'enter') {
          render(true)
          cleanup()
          resolve(options[cursor]!.value)
          return
        }
      }
    }

    input.on('data', onData)
  })
}

// ---------------------------------------------------------------------------
// 2. Space-toggle multi-select (`multiSelect`)
// ---------------------------------------------------------------------------

export async function multiSelect<T extends string>(
  message: string,
  options: readonly MultiSelectOption<T>[],
  opts: MultiSelectOptions<T> = {},
): Promise<T[]> {
  if (options.length === 0) return []

  const selected = new Set<T>()
  const defaults = new Set<T>(opts.defaultValues ?? [])
  for (const opt of options) {
    if (opt.locked) {
      selected.add(opt.value)
    } else if (!opt.disabled && (opt.checked || defaults.has(opt.value))) {
      selected.add(opt.value)
    }
  }

  const orderedResult = (): T[] => options.filter((o) => selected.has(o.value)).map((o) => o.value)

  if (!hasInteractiveInput(opts)) {
    if (opts.requireTTY) {
      throw new CliError(
        'Interactive multi-select requires a TTY.',
        'Re-run with --non-interactive and explicit flags.',
      )
    }
    return orderedResult()
  }

  const input = opts.input ?? process.stdin
  const output = opts.output ?? process.stdout
  const minSelected = opts.minSelected ?? 0
  const minimumError = `Select at least ${minSelected} item${minSelected === 1 ? '' : 's'}.`
  if (!isInteractiveTerminal(opts)) {
    output.write(`${message}\n`)
    options.forEach((opt, index) => {
      const marker = selected.has(opt.value) ? '[x]' : '[ ]'
      const label = opt.locked ? `${opt.label} (${opt.lockedReason ?? 'always enabled'})` : opt.label
      output.write(formatNumberedOption({ ...opt, label }, index, marker))
    })
    const question = 'Enter option numbers separated by commas or spaces, "none" to clear optional selections, or Enter to keep marked selections'
    return numberedPrompt<T[]>(input, output, question, (answer) => {
      if (!answer) {
        return selected.size >= minSelected ? { value: orderedResult() } : { error: minimumError }
      }
      const values = new Set(options.filter((opt) => opt.locked).map((opt) => opt.value))
      if (answer.toLowerCase() !== 'none') {
        for (const item of answer.split(/[\s,]+/)) {
          const index = Number(item) - 1
          const opt = /^\d+$/.test(item) ? options[index] : undefined
          if (!opt) return { error: `Enter numbers between 1 and ${options.length}.` }
          if (opt.disabled && !opt.locked) {
            return { error: `Option ${index + 1} is unavailable${opt.disabledReason ? `: ${opt.disabledReason}` : ''}. Choose another option.` }
          }
          values.add(opt.value)
        }
      }
      return values.size >= minSelected
        ? { value: options.filter((opt) => values.has(opt.value)).map((opt) => opt.value) }
        : { error: minimumError }
    })
  }
  const color = useColor(output)

  let cursor = Math.max(0, options.findIndex((o) => !o.disabled))
  let notice = ''
  let renderedLines = 0

  const render = (finalized = false) => {
    if (renderedLines > 0) {
      output.write(`\x1b[${renderedLines}A\x1b[0J`)
    }
    const lines: string[] = []
    if (finalized) {
      const labels = options.filter((o) => selected.has(o.value)).map((o) => o.label)
      lines.push(`${bold(message, color)} ${cyan(labels.join(', ') || '(none)', color)}`)
    } else {
      lines.push(`${bold(message, color)} ${dim('(↑/↓ or j/k, Space toggle, Enter confirm)', color)}`)
      for (let i = 0; i < options.length; i += 1) {
        const opt = options[i]!
        const active = i === cursor
        const pointer = active ? cyan('❯', color) : ' '
        const isChecked = selected.has(opt.value)
        const box = isChecked ? '[x]' : '[ ]'
        const detail = opt.detail ? ` ${dim(`— ${opt.detail}`, color)}` : ''
        if (opt.disabled) {
          const reason = opt.disabledReason ? ` (${opt.disabledReason})` : ' (unavailable)'
          lines.push(`  ${dim(`  [ ] ${opt.label}${reason}`, color)}`)
        } else if (opt.locked) {
          const lockNote = opt.lockedReason ? ` (${opt.lockedReason})` : ' (always enabled)'
          const label = active ? cyan(opt.label, color) : opt.label
          lines.push(`  ${pointer} ${cyan(box, color)} ${label}${dim(lockNote, color)}${detail}`)
        } else {
          const label = active ? cyan(opt.label, color) : opt.label
          const styledBox = isChecked ? cyan(box, color) : box
          lines.push(`  ${pointer} ${styledBox} ${label}${detail}`)
        }
      }
      if (notice) {
        lines.push(`  ${formatWarning(notice)}`)
      }
    }
    output.write(`${lines.join('\n')}\n`)
    renderedLines = lines.length
  }

  return new Promise<T[]>((resolve, reject) => {
    const wasRaw = Boolean(input.isRaw)
    output.write(HIDE_CURSOR)
    render(false)
    input.resume()
    input.setRawMode?.(true)

    const cleanup = () => {
      input.removeListener('data', onData)
      input.setRawMode?.(wasRaw)
      input.pause()
      output.write(SHOW_CURSOR)
    }

    const onData = (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      for (const action of parseKeyChunk(text)) {
        if (action.type === 'cancel') {
          cleanup()
          reject(new CliError('Cancelled.'))
          return
        }
        if (action.type === 'up' || (action.type === 'char' && action.char === 'k')) {
          notice = ''
          cursor = nextEnabledIndex(options, cursor, -1)
          render(false)
        } else if (action.type === 'down' || (action.type === 'char' && action.char === 'j')) {
          notice = ''
          cursor = nextEnabledIndex(options, cursor, 1)
          render(false)
        } else if (action.type === 'space') {
          const current = options[cursor]!
          if (current.locked) {
            notice = `${current.label} is always enabled and cannot be unchecked.`
          } else if (!current.disabled) {
            notice = ''
            if (selected.has(current.value)) selected.delete(current.value)
            else selected.add(current.value)
          }
          render(false)
        } else if (action.type === 'enter') {
          if (selected.size < minSelected) {
            notice = minimumError
            render(false)
            continue
          }
          render(true)
          cleanup()
          resolve(orderedResult())
          return
        }
      }
    }

    input.on('data', onData)
  })
}

// ---------------------------------------------------------------------------
// 3. Masked / hidden secret input (`secretInput`)
// ---------------------------------------------------------------------------

function readSecretOnce(
  message: string,
  mask: string,
  input: PromptReadable,
  output: PromptWritable,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const wasRaw = Boolean(input.isRaw)
    let buffer = ''
    output.write(`${message}: `)
    input.resume()
    input.setRawMode?.(true)

    const cleanup = () => {
      input.removeListener('data', onData)
      input.setRawMode?.(wasRaw)
      input.pause()
    }

    const onData = (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      for (const action of parseKeyChunk(text)) {
        if (action.type === 'cancel') {
          cleanup()
          output.write('\n')
          reject(new CliError('Cancelled.'))
          return
        }
        if (action.type === 'enter') {
          cleanup()
          output.write('\n')
          resolve(buffer.trim())
          return
        }
        if (action.type === 'backspace') {
          if (buffer.length > 0) {
            buffer = buffer.slice(0, -1)
            if (mask.length > 0) output.write('\b \b')
          }
          continue
        }
        if (action.type === 'space') {
          buffer += ' '
          if (mask.length > 0) output.write(mask)
          continue
        }
        if (action.type === 'char') {
          buffer += action.char
          if (mask.length > 0) output.write(mask)
        }
      }
    }

    input.on('data', onData)
  })
}

export async function secretInput(
  message: string,
  opts: SecretInputOptions = {},
): Promise<string> {
  if (!hasInteractiveInput(opts)) {
    if (opts.nonInteractiveFallback !== undefined) {
      const val = opts.nonInteractiveFallback.trim()
      const err = opts.validate?.(val)
      if (err) throw new CliError(err)
      return val
    }
    throw new CliError(
      'Interactive secret input requires a TTY.',
      'Supply the secret via an explicit file or environment variable in non-interactive mode.',
    )
  }

  const input = opts.input ?? (process.stdin as PromptReadable)
  const output = opts.output ?? (process.stdout as PromptWritable)
  const mask = opts.mask ?? '*'

  for (;;) {
    const value = await readSecretOnce(message, mask, input, output)
    const err = opts.validate?.(value)
    if (!err) return value
    output.write(`${formatError(err)}\n`)
  }
}

// ---------------------------------------------------------------------------
// 4. Text input with default (`textInput`) & Yes/No confirmation (`confirm`)
// ---------------------------------------------------------------------------

export async function textInput(
  message: string,
  opts: TextInputOptions = {},
): Promise<string> {
  if (!isInteractiveTerminal(opts)) {
    if (opts.requireTTY) {
      throw new CliError(
        'Interactive text input requires a TTY.',
        'Re-run with --non-interactive and explicit flags.',
      )
    }
    const fallback = (opts.defaultValue ?? '').trim()
    const err = opts.validate?.(fallback)
    if (err) throw new CliError(err)
    return fallback
  }

  const input = opts.input ?? (process.stdin as PromptReadable)
  const output = opts.output ?? (process.stdout as PromptWritable)
  const suffix = opts.defaultValue ? ` [${opts.defaultValue}]` : ''
  const rl = readline.createInterface({ input, output })
  try {
    for (;;) {
      const raw = (await rl.question(`${message}${suffix}: `)).trim()
      const value = raw || opts.defaultValue || ''
      const err = opts.validate?.(value)
      if (!err) return value
      output.write(`${formatError(err)}\n`)
    }
  } finally {
    rl.close()
  }
}

export async function confirm(
  message: string,
  opts: ConfirmOptions = {},
): Promise<boolean> {
  const defaultValue = opts.defaultValue ?? false
  if (!isInteractiveTerminal(opts)) {
    if (opts.requireTTY) {
      throw new CliError(
        'Interactive confirmation requires a TTY.',
        'Pass --yes to accept confirmations in non-interactive mode.',
      )
    }
    return defaultValue
  }

  const input = opts.input ?? (process.stdin as PromptReadable)
  const output = opts.output ?? (process.stdout as PromptWritable)
  const suffix = defaultValue ? ' [Y/n]' : ' [y/N]'
  const rl = readline.createInterface({ input, output })
  try {
    const answer = (await rl.question(`${message}${suffix}: `)).trim().toLowerCase()
    if (!answer) return defaultValue
    return answer === 'y' || answer === 'yes'
  } finally {
    rl.close()
  }
}

// ---------------------------------------------------------------------------
// 5. Step-level retry helper (`runWithRetry`)
// ---------------------------------------------------------------------------

export async function runWithRetry<T>(
  label: string,
  fn: (attempt: number) => Promise<T>,
  opts: RetryOptions = {},
): Promise<RetryResult<T>> {
  const maxAttempts = Math.max(1, opts.maxAttempts ?? 5)
  const interactive = isInteractiveTerminal(opts)
  const out = opts.outputStream ?? opts.output
  const askRetry = opts.confirmFn ?? ((msg, def) => confirm(msg, { ...opts, defaultValue: def }))

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const value = await fn(attempt)
      return { ok: true, value, attempts: attempt }
    } catch (rawError) {
      const error = rawError instanceof Error ? rawError : new Error(errorMessage(rawError))
      // Always propagate explicit user cancellation immediately.
      if (error instanceof CliError && /cancelled/i.test(error.message)) {
        throw error
      }
      printError(`${label}: ${error.message}`, out)
      if (error instanceof CliError && error.hint) {
        writeLine(out, `  ${error.hint}`)
      }
      if (!interactive || attempt >= maxAttempts) {
        if (interactive && opts.allowSkip) {
          return { ok: false, skipped: true, error, attempts: attempt }
        }
        throw error
      }
      const shouldRetry = await askRetry(opts.retryPrompt ?? `Retry "${label}"?`, true)
      if (!shouldRetry) {
        if (opts.allowSkip) {
          return { ok: false, skipped: true, error, attempts: attempt }
        }
        throw error
      }
    }
  }
  throw new CliError(`${label} failed after ${maxAttempts} attempts.`)
}
