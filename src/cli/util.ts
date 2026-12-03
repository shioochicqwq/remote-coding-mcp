import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import http from 'node:http'
import dns from 'node:dns'
import { isIP } from 'node:net'
import { isBlockedAddress } from '../net/host-policy.js'
import https from 'node:https'
import path from 'node:path'
import tls from 'node:tls'
import readline from 'node:readline/promises'

/** An error that is safe to show to the operator: no credentials, an actionable hint. */
export class CliError extends Error {
  readonly exitCode: number
  readonly hint?: string

  constructor(message: string, hint?: string, exitCode = 1) {
    super(message)
    this.name = 'CliError'
    this.hint = hint
    this.exitCode = exitCode
  }
}

export interface Output {
  readonly json: boolean
  /** Primary human output. Suppressed for --json consumers only when it would pollute stdout. */
  line(text?: string): void
  note(text: string): void
  warn(text: string): void
  error(text: string): void
  jsonOut(value: unknown): void
}

export function createOutput(json: boolean): Output {
  const write = (stream: NodeJS.WriteStream, text: string) => {
    stream.write(text.endsWith('\n') ? text : `${text}\n`)
  }
  return {
    json,
    line(text = '') {
      write(process.stdout, text)
    },
    note(text: string) {
      write(json ? process.stderr : process.stdout, text)
    },
    warn(text: string) {
      write(process.stderr, `warning: ${text}`)
    },
    error(text: string) {
      write(process.stderr, `error: ${text}`)
    },
    jsonOut(value: unknown) {
      write(process.stdout, JSON.stringify(value, null, 2))
    },
  }
}

export type CheckStatus = 'PASS' | 'WARN' | 'FAIL'

export interface Check {
  id: string
  title: string
  status: CheckStatus
  detail: string
  hint?: string
}

export function makeCheck(id: string, title: string, status: CheckStatus, detail: string, hint?: string): Check {
  return hint === undefined ? { id, title, status, detail } : { id, title, status, detail, hint }
}

export function worstStatus(checks: readonly Check[]): CheckStatus {
  if (checks.some((check) => check.status === 'FAIL')) return 'FAIL'
  if (checks.some((check) => check.status === 'WARN')) return 'WARN'
  return 'PASS'
}

export function renderChecks(checks: readonly Check[], output: Output): void {
  for (const check of checks) {
    output.line(`[${check.status}] ${check.title}: ${check.detail}`)
    if (check.hint) output.line(`       hint: ${check.hint}`)
  }
}

export interface RunResult {
  code: number
  stdout: string
  stderr: string
  timedOut: boolean
}

export interface RunOptions {
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
  input?: string
  maxBytes?: number
}

/** Run a command without a shell, never forwarding credentials through argv. */
export function run(command: string, args: readonly string[], options: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    const cap = options.maxBytes ?? 4 * 1024 * 1024
    const finish = (result: RunResult) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(result)
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(command, [...args], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: options.env ?? process.env,
      })
    } catch (error) {
      resolve({ code: 127, stdout: '', stderr: errorMessage(error), timedOut: false })
      return
    }
    const timer = options.timeoutMs
      ? setTimeout(() => {
          timedOut = true
          child.kill('SIGKILL')
        }, options.timeoutMs)
      : undefined
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length < cap) stdout += chunk
    })
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < cap) stderr += chunk
    })
    child.on('error', (error) => {
      finish({ code: 127, stdout, stderr: stderr || errorMessage(error), timedOut })
    })
    child.on('close', (code) => {
      finish({ code: code ?? 1, stdout, stderr, timedOut })
    })
    // A child that does not read stdin (for example "systemctl show") closes it early.
    child.stdin?.on('error', () => {})
    try {
      child.stdin?.end(options.input ?? '')
    } catch {
      // The child already exited; its exit code is authoritative.
    }
  })
}

/** Run a terminal program without capturing its output or consuming its input in the parent. */
export function runInteractive(
  command: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<RunResult> {
  return new Promise((resolve) => {
    const fail = (stderr: string) => resolve({ code: 127, stdout: '', stderr, timedOut: false })
    if (!process.stdin.isTTY) {
      fail('Interactive command requires terminal input.')
      return
    }

    let terminalFd: number | undefined
    let child: ReturnType<typeof spawn>
    try {
      // Programs like gh check stdout as well as stdin before enabling prompts.
      // If stdout is redirected, use a terminal for the child without changing the parent's stdout.
      const stdout = process.stdout.isTTY ? 'inherit' : process.stderr.isTTY
        ? process.stderr.fd
        : (terminalFd = fs.openSync(process.platform === 'win32' ? 'CONOUT$' : '/dev/tty', 'w'))
      const stderr = terminalFd ?? 'inherit'
      child = spawn(command, [...args], { stdio: ['inherit', stdout, stderr], env: options.env })
    } catch (error) {
      fail(errorMessage(error))
      return
    } finally {
      if (terminalFd !== undefined) fs.closeSync(terminalFd)
    }

    let timedOut = false
    let forceKill: ReturnType<typeof setTimeout> | undefined
    const timer = options.timeoutMs ? setTimeout(() => {
      timedOut = true
      // Give terminal programs (including runuser's PTY proxy) time to restore the TTY.
      child.kill('SIGTERM')
      forceKill = setTimeout(() => child.kill('SIGKILL'), 5_000)
    }, options.timeoutMs) : undefined
    const cleanup = () => {
      clearTimeout(timer)
      clearTimeout(forceKill)
    }
    child.once('error', (error) => {
      cleanup()
      fail(errorMessage(error))
    })
    child.once('close', (code) => {
      cleanup()
      resolve({ code: code ?? 1, stdout: '', stderr: '', timedOut })
    })
  })
}

const whichCache = new Map<string, string | null>()

export interface WhichOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
}

export function isExecutableFile(candidate: string, platform: NodeJS.Platform = process.platform): boolean {
  try {
    const stat = fs.statSync(candidate)
    if (!stat.isFile()) return false
    fs.accessSync(candidate, platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

function win32Candidates(basePath: string, pathext: readonly string[]): string[] {
  const candidates: string[] = [basePath]
  const lower = basePath.toLowerCase()
  const hasKnownExt = pathext.some((ext) => lower.endsWith(ext.toLowerCase()))
  if (!hasKnownExt) {
    for (const ext of pathext) {
      candidates.push(`${basePath}${ext}`)
      const lowerExt = ext.toLowerCase()
      if (lowerExt !== ext) candidates.push(`${basePath}${lowerExt}`)
    }
  }
  return candidates
}

export function which(command: string, options?: WhichOptions): string | null {
  const useCache = options === undefined
  if (useCache && whichCache.has(command)) return whichCache.get(command) ?? null
  const platform = options?.platform ?? process.platform
  const env = options?.env ?? process.env
  const pathext = platform === 'win32'
    ? (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').map((e) => e.trim()).filter(Boolean)
    : []

  let found: string | null = null
  const hasSep = command.includes('/') || (platform === 'win32' && command.includes('\\'))
  if (hasSep) {
    const candidates = platform === 'win32' ? win32Candidates(command, pathext) : [command]
    found = candidates.find((c) => isExecutableFile(c, platform)) ?? null
  } else {
    const pathVal = env.PATH ?? (platform === 'win32' ? env.Path : undefined) ?? ''
    const delimiter = platform === 'win32' ? ';' : ':'
    const entries = pathVal.split(delimiter).filter(Boolean)
    for (const dir of entries) {
      const base = path.join(dir, command)
      const candidates = platform === 'win32' ? win32Candidates(base, pathext) : [base]
      const hit = candidates.find((c) => isExecutableFile(c, platform))
      if (hit) {
        found = hit
        break
      }
    }
  }
  if (useCache) whichCache.set(command, found)
  return found
}

export function clearWhichCache(): void {
  whichCache.clear()
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

export function firstLine(text: string): string {
  return text.split('\n').map((line) => line.trim()).find((line) => line.length > 0) ?? ''
}

export function statOrNull(target: string): fs.Stats | null {
  try {
    return fs.statSync(target)
  } catch {
    return null
  }
}

export function lstatOrNull(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target)
  } catch {
    return null
  }
}

export function realpathOrNull(target: string): string | null {
  try {
    return fs.realpathSync(target)
  } catch {
    return null
  }
}

export function readFileSyncOrNull(target: string): string | null {
  try {
    return fs.readFileSync(target, 'utf8')
  } catch {
    return null
  }
}

export async function readFileOrNull(target: string): Promise<string | null> {
  try {
    return await fsp.readFile(target, 'utf8')
  } catch {
    return null
  }
}

export async function readJsonOrNull<T>(target: string): Promise<T | null> {
  const raw = await readFileOrNull(target)
  if (raw === null) return null
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

export function octal(mode: number): string {
  return (mode & 0o7777).toString(8).padStart(4, '0')
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return 'unknown'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  const digits = value >= 100 || unit === 0 ? 0 : 1
  return `${value.toFixed(digits)} ${units[unit]}`
}

export function parseVersion(text: string | null | undefined): number[] | null {
  if (!text) return null
  const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(text)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)]
}

export function versionAtLeast(actual: readonly number[], required: readonly number[]): boolean {
  for (let index = 0; index < Math.max(actual.length, required.length); index += 1) {
    const left = actual[index] ?? 0
    const right = required[index] ?? 0
    if (left !== right) return left > right
  }
  return true
}

export function isRoot(): boolean {
  return typeof process.getuid === 'function' && process.getuid() === 0
}

export function currentUid(): number {
  return typeof process.getuid === 'function' ? process.getuid() : 0
}

export function currentGid(): number {
  return typeof process.getgid === 'function' ? process.getgid() : 0
}

export interface EnsureDirOptions {
  mode: number
  uid?: number
  gid?: number
}

export type FileState = 'created' | 'updated' | 'unchanged'

/** Create or tighten a directory to the exact mode/owner required by the service. */
export async function ensureDir(target: string, options: EnsureDirOptions): Promise<FileState> {
  let state: FileState = 'unchanged'
  const before = lstatOrNull(target)
  if (!before) {
    await fsp.mkdir(target, { recursive: true, mode: options.mode })
    state = 'created'
  } else if (!before.isDirectory()) {
    throw new CliError(`${target} exists but is not a directory`)
  }
  const stat = await fsp.stat(target)
  if (process.platform !== 'win32') {
    if ((stat.mode & 0o7777) !== options.mode) {
      await fsp.chmod(target, options.mode)
      state = 'updated'
    }
    if (options.uid !== undefined && options.gid !== undefined && (stat.uid !== options.uid || stat.gid !== options.gid)) {
      if (!isRoot()) throw new CliError(`Changing ownership of ${target} requires root`)
      await fsp.chown(target, options.uid, options.gid)
      state = 'updated'
    }
  }
  return state
}

export interface WriteFileOptions {
  mode: number
  uid?: number
  gid?: number
}

/** Idempotent managed file writer: same content keeps the file untouched. */
export async function writeManagedFile(target: string, content: string, options: WriteFileOptions): Promise<FileState> {
  const before = statOrNull(target)
  if (before) {
    if (!before.isFile()) throw new CliError(`${target} exists but is not a regular file`)
    const existing = await readFileOrNull(target)
    const modeMatches = process.platform === 'win32' || (before.mode & 0o7777) === options.mode
    const ownerMatches =
      process.platform === 'win32' ||
      options.uid === undefined ||
      options.gid === undefined ||
      (before.uid === options.uid && before.gid === options.gid)
    if (existing === content && modeMatches && ownerMatches) return 'unchanged'
  }
  const temp = path.join(path.dirname(target), `.${path.basename(target)}.rcm-${process.pid}-${crypto.randomBytes(4).toString('hex')}`)
  await fsp.writeFile(temp, content, { mode: options.mode })
  if (process.platform !== 'win32') {
    await fsp.chmod(temp, options.mode)
    if (options.uid !== undefined && options.gid !== undefined) {
      if (!isRoot()) throw new CliError(`Changing ownership of ${target} requires root`)
      await fsp.chown(temp, options.uid, options.gid)
    }
  }
  await fsp.rename(temp, target)
  return before ? 'updated' : 'created'
}

export async function writeJsonAtomic(target: string, value: unknown, options: WriteFileOptions = { mode: 0o600 }): Promise<void> {
  await writeManagedFile(target, `${JSON.stringify(value, null, 2)}\n`, options)
}

export async function sha256File(target: string): Promise<string> {
  const hash = crypto.createHash('sha256')
  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(target)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolve())
    stream.on('error', reject)
  })
  return hash.digest('hex')
}

export function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  return slug || 'client'
}

import {
  multiSelect as promptMultiSelect,
  secretInput as promptSecretInput,
  select as promptSelect,
  type MultiSelectOption,
  type MultiSelectOptions,
} from './prompts.js'

export interface PromptChoice<T extends string = string> {
  value: T
  label: string
  detail?: string
  disabled?: boolean
  disabledReason?: string
}

export class Prompter {
  private iface: readline.Interface | null = null

  private ensure(): readline.Interface {
    if (!process.stdin.isTTY) {
      throw new CliError('Interactive input requires a TTY.', 'Re-run with --non-interactive and explicit flags, or pass --yes for confirmations.')
    }
    this.iface ??= readline.createInterface({ input: process.stdin, output: process.stdout })
    return this.iface
  }

  async ask(question: string, defaultValue?: string): Promise<string> {
    const suffix = defaultValue ? ` [${defaultValue}]` : ''
    const answer = (await this.ensure().question(`${question}${suffix}: `)).trim()
    return answer || defaultValue || ''
  }

  async askYesNo(question: string, defaultValue = false): Promise<boolean> {
    const suffix = defaultValue ? ' [Y/n]' : ' [y/N]'
    const answer = (await this.ensure().question(`${question}${suffix}: `)).trim().toLowerCase()
    if (!answer) return defaultValue
    return answer === 'y' || answer === 'yes'
  }

  /** Read a secret from the TTY without echoing characters (delegates to prompts.ts). */
  async askSecret(question: string): Promise<string> {
    if (!process.stdin.isTTY) {
      throw new CliError('Interactive secret input requires a TTY.', 'Use --github-token-file or GITHUB_TOKEN in non-interactive mode.')
    }
    // Close any active readline interface so raw mode does not fight readline listeners.
    this.close()
    return promptSecretInput(question, { mask: '*' })
  }

  /** Use arrow keys on a TTY output or a numbered menu when output is redirected. */
  async choose<T extends string>(
    question: string,
    choices: readonly PromptChoice<T>[],
    defaultValue?: T,
  ): Promise<T> {
    if (choices.length === 0) {
      throw new CliError(`No choices available for "${question}".`)
    }
    this.close()
    return promptSelect<T>(question, choices, { defaultValue, requireTTY: true })
  }

  /** Use Space toggles on a TTY output or a numbered menu when output is redirected. */
  async multiSelect<T extends string>(
    question: string,
    choices: readonly MultiSelectOption<T>[],
    opts: Pick<MultiSelectOptions<T>, 'defaultValues' | 'minSelected'> = {},
  ): Promise<T[]> {
    if (choices.length === 0) return []
    this.close()
    return promptMultiSelect<T>(question, choices, { ...opts, requireTTY: true })
  }

  close(): void {
    this.iface?.close()
    this.iface = null
  }
}

/** Destructive actions must be confirmed; non-interactive runs must pass --yes. */
export async function confirmAction(question: string, assumeYes: boolean, prompter?: Prompter): Promise<boolean> {
  if (assumeYes) return true
  if (!prompter && !process.stdin.isTTY) {
    throw new CliError(
      'Refusing to continue without confirmation in a non-interactive session.',
      'Re-run with --yes to confirm this action explicitly.',
    )
  }
  const own = prompter === undefined
  const active = prompter ?? new Prompter()
  try {
    return await active.askYesNo(question)
  } finally {
    if (own) active.close()
  }
}

export interface CertificateInfo {
  subject: string
  issuer: string
  validFrom: string
  validTo: string
  daysLeft: number
}

export interface HttpResponse {
  status: number
  headers: http.IncomingHttpHeaders
  body: string
  certificate?: CertificateInfo
}

export class HttpError extends Error {
  readonly code?: string

  constructor(message: string, code?: string) {
    super(message)
    this.name = 'HttpError'
    this.code = code
  }
}

export interface HttpOptions {
  method?: 'GET' | 'POST' | 'HEAD'
  headers?: Record<string, string>
  body?: string
  timeoutMs?: number
  maxBytes?: number
  redirects?: number
  signal?: AbortSignal
  publicHttpsOnly?: boolean
}

export function httpRequest(rawUrl: string, options: HttpOptions = {}): Promise<HttpResponse> {
  return requestOnce(rawUrl, options, options.publicHttpsOnly ? 0 : options.redirects ?? 3)
}

function requestOnce(rawUrl: string, options: HttpOptions, redirectsLeft: number): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    let url: URL
    try {
      url = new URL(rawUrl)
    } catch {
      reject(new HttpError(`Invalid URL: ${rawUrl}`, 'EINVALIDURL'))
      return
    }
    const secure = url.protocol === 'https:'
    if (!secure && url.protocol !== 'http:') {
      reject(new HttpError(`Unsupported protocol: ${url.protocol}`, 'EINVALIDURL'))
      return
    }
    const hostname = url.hostname.replace(/^\[|\]$/g, '')
    if (options.publicHttpsOnly && (!secure || (url.port && url.port !== '443') || isIP(hostname) || url.username || url.password)) {
      reject(new HttpError('Expected a public HTTPS DNS name on port 443.', 'EINVALIDURL'))
      return
    }
    const transport = secure ? https : http
    const headers: Record<string, string> = { ...(options.headers ?? {}) }
    if (options.body !== undefined && headers['Content-Length'] === undefined) {
      headers['Content-Length'] = String(Buffer.byteLength(options.body))
    }
    const timeoutMs = options.timeoutMs ?? 5000
    // Also enforce a wall-clock deadline (DNS and slowly streaming bodies
    // do not necessarily trigger a socket inactivity timeout).
    const deadline = AbortSignal.timeout(timeoutMs)
    const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline
    const req = transport.request(
      {
        protocol: url.protocol,
        hostname,
        ...(options.publicHttpsOnly ? {
          agent: false,
          autoSelectFamily: false,
          lookup: (name: string, _opts: dns.LookupOptions, cb: (err: NodeJS.ErrnoException | null, address: string, family: number) => void) => {
            dns.lookup(name, { all: true }, (err, records) => {
              if (err || !records.length || records.some(record => isBlockedAddress(record.address))) {
                cb(err ?? new HttpError('The tunnel hostname did not resolve only to public addresses.', 'EPRIVATEADDR'), '', 0)
                return
              }
              // Pass the checked IP directly to the socket; TLS still authenticates the hostname.
              cb(null, records[0]!.address, records[0]!.family)
            })
          },
        } : {}),
        port: url.port || (secure ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: options.method ?? 'GET',
        headers,
        timeout: timeoutMs,
        signal,
      },
      (res) => {
        const status = res.statusCode ?? 0
        const location = res.headers.location
        if (location && redirectsLeft > 0 && [301, 302, 303, 307, 308].includes(status)) {
          res.resume()
          let next: string
          try {
            next = new URL(location, url).toString()
          } catch {
            reject(new HttpError(`Invalid redirect from ${rawUrl}`, 'EINVALIDREDIRECT'))
            return
          }
          const nextMethod = status === 303 || ((status === 301 || status === 302) && (options.method ?? 'GET') === 'GET') ? 'GET' : options.method
          resolve(
            requestOnce(
              next,
              { ...options, method: nextMethod, body: nextMethod === 'GET' ? undefined : options.body },
              redirectsLeft - 1,
            ),
          )
          return
        }
        const chunks: Buffer[] = []
        let size = 0
        const maxBytes = options.maxBytes ?? 1024 * 1024
        res.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > maxBytes) {
            req.destroy(new HttpError('Response exceeds the configured byte limit', 'ETOOBIG'))
            return
          }
          chunks.push(chunk)
        })
        res.on('error', (error) => reject(new HttpError(errorMessage(error), (error as NodeJS.ErrnoException).code)))
        res.on('end', () => {
          const result: HttpResponse = {
            status,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }
          if (secure) {
            const certificate = certificateOf(res.socket)
            if (certificate) result.certificate = certificate
          }
          resolve(result)
        })
      },
    )
    req.on('timeout', () => {
      req.destroy(new HttpError(`Timed out after ${timeoutMs} ms`, 'ETIMEDOUT'))
    })
    req.on('error', (error) => {
      if (deadline.aborted) reject(new HttpError(`Timed out after ${timeoutMs} ms`, 'ETIMEDOUT'))
      else if (options.signal?.aborted) reject(new HttpError('Request cancelled.', 'ABORT_ERR'))
      else if (error instanceof HttpError) reject(error)
      else reject(new HttpError(errorMessage(error), (error as NodeJS.ErrnoException).code))
    })
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

function certificateOf(socket: unknown): CertificateInfo | undefined {
  if (!(socket instanceof tls.TLSSocket)) return undefined
  let certificate: tls.PeerCertificate
  try {
    certificate = socket.getPeerCertificate()
  } catch {
    return undefined
  }
  if (!certificate || !certificate.valid_to) return undefined
  const validTo = Date.parse(certificate.valid_to)
  const daysLeft = Number.isFinite(validTo) ? Math.floor((validTo - Date.now()) / 86_400_000) : -1
  const subject = typeof certificate.subject === 'object' ? certificate.subject.CN ?? '' : ''
  const issuer = typeof certificate.issuer === 'object' ? certificate.issuer.CN ?? '' : ''
  return {
    subject: typeof subject === 'string' ? subject : '',
    issuer: typeof issuer === 'string' ? issuer : '',
    validFrom: certificate.valid_from ?? '',
    validTo: certificate.valid_to ?? '',
    daysLeft,
  }
}

export function describeHttpError(error: unknown): string {
  if (error instanceof HttpError) return error.code ? `${error.code}: ${error.message}` : error.message
  return errorMessage(error)
}

export interface DownloadOptions {
  timeoutMs?: number
  maxBytes?: number
  headers?: Record<string, string>
}

export interface DownloadResult {
  bytes: number
  url: string
}

function openResponse(url: URL, options: DownloadOptions): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http
    const request = transport.get(
      url,
      {
        headers: { 'User-Agent': 'remote-coding-mcp-cli', ...(options.headers ?? {}) },
        timeout: options.timeoutMs ?? 60_000,
      },
      (response) => resolve(response),
    )
    request.on('timeout', () => request.destroy(new HttpError(`Timed out downloading ${url.toString()}`, 'ETIMEDOUT')))
    request.on('error', (error) => reject(error instanceof HttpError ? error : new HttpError(errorMessage(error), (error as NodeJS.ErrnoException).code)))
  })
}

/** Stream a release artifact to disk; never executes or pipes it into a shell. */
export async function downloadFile(rawUrl: string, destination: string, options: DownloadOptions = {}): Promise<DownloadResult> {
  const maxBytes = options.maxBytes ?? 512 * 1024 * 1024
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new HttpError(`Invalid URL: ${rawUrl}`, 'EINVALIDURL')
  }
  for (let redirects = 0; redirects <= 3; redirects += 1) {
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new HttpError(`Unsupported protocol ${url.protocol}`, 'EINVALIDURL')
    }
    const response = await openResponse(url, options)
    const status = response.statusCode ?? 0
    if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
      response.resume()
      try {
        url = new URL(response.headers.location, url)
      } catch {
        throw new HttpError(`Invalid redirect from ${rawUrl}`, 'EREDIRECT')
      }
      continue
    }
    if (status !== 200) {
      response.resume()
      throw new HttpError(`HTTP ${status} while downloading ${url.toString()}`, 'EHTTPSTATUS')
    }
    const declared = Number(response.headers['content-length'] ?? 0)
    if (Number.isFinite(declared) && declared > maxBytes) {
      response.destroy()
      throw new HttpError(`Refusing a download larger than ${formatBytes(maxBytes)}`, 'ETOOLARGE')
    }
    let received = 0
    const out = fs.createWriteStream(destination, { mode: 0o600 })
    await new Promise<void>((resolve, reject) => {
      let settled = false
      const fail = (error: unknown) => {
        if (settled) return
        settled = true
        response.destroy()
        out.destroy()
        reject(error instanceof Error ? error : new Error(String(error)))
      }
      response.on('data', (chunk: Buffer) => {
        received += chunk.length
        if (received > maxBytes) fail(new HttpError(`Refusing a download larger than ${formatBytes(maxBytes)}`, 'ETOOLARGE'))
      })
      response.on('error', fail)
      out.on('error', fail)
      out.on('finish', () => {
        if (settled) return
        settled = true
        resolve()
      })
      response.pipe(out)
    })
    return { bytes: received, url: url.toString() }
  }
  throw new HttpError(`Too many redirects for ${rawUrl}`, 'EREDIRECT')
}
