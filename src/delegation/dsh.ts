import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { accessSync, closeSync, constants, realpathSync, statSync, readFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { ServerConfig } from '../config.js'
import { BWRAP, SANDBOX_NODE, buildSandboxLaunch, pinWorkspaceCheckout } from '../runtime/sandbox.js'
import { launchIdentity } from '../runtime/worker-launch.js'
import type { WorkspaceManager } from '../workspace/manager.js'
import type { WorkspaceRecord } from '../workspace/store.js'
import type { AgentAdapter, AgentEvent, AgentWorkspaceSnapshot } from './manager.js'
import { readModelKey, startAgentModelRelay, validateMessagesUrl } from './model-relay.js'

export interface AgentDshConfig {
  /** Absolute path to the packaged app directory containing node_modules/. */
  runtimeDir: string
  /** Absolute path to the Node executable shipped with this DSH runtime. */
  nodePath: string
  messagesUrl: string
  modelKeyFile: string
  models: string[]
  /** Operator-provided read-only copy of DSH `sessions/` used for adoption. */
  importRoot?: string
}

const DSH_MANIFEST = 'node_modules/@deepseek-ai/dsh/package.json'
const DSH_ENTRY = 'node_modules/@deepseek-ai/dsh/lib/bin.js'
const MAX_LINE_BYTES = 512 * 1024
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024
const MAX_HARNESS_EVENTS = 4000
const TOOL_NAME = /^[a-z][a-z0-9_.-]{0,63}$/i
const MODEL_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,95}$/
const NATIVE_SESSION = /^session-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const INSTRUCTION = `Implement the requested software change within this checkout. Keep Git changes local; do not commit, push, open PRs, or deploy unless the supervisor has explicitly instructed you and the tools allow it. Do not inspect, copy, or transmit credentials. For tests use a finite foreground command. In the final answer separate changes, test commands and observed results, and unfinished work.\n\nTask:\n`

type Json = Record<string, unknown>
function obj(value: unknown): Json | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined
}

function safeText(value: string, limit: number): string {
  return value.slice(0, limit).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
    .replace(/\/(?:tmp\/dsh-home|runtime\/dsh)\b[^\s"'`]*/g, '[internal path]')
}

/** For DSH's reviewed headless protocol; never return raw tool output, thinking, or launch errors. */
export class DshEvents {
  private session?: string
  private answer?: string
  private finalReason?: string
  private invalid = false
  private readonly shellCalls = new Map<string, { name: string; command?: string }>()

  constructor(private readonly expected?: string, private readonly modelKey?: string, private readonly relayToken?: string) {}

  private sanitize(value: string, limit: number): string {
    for (const secret of [this.modelKey, this.relayToken]) if (secret) value = value.split(secret).join('[redacted]')
    return safeText(value, limit)
  }

  event(raw: string): AgentEvent | undefined {
    let evt: Json | undefined
    try { evt = obj(JSON.parse(raw)) } catch { return }
    if (!evt || this.invalid || this.finalReason !== undefined) return
    if (evt.type === 'session') {
      const id = evt.sessionId
      if (typeof id !== 'string' || !NATIVE_SESSION.test(id) || this.session || (this.expected && id !== this.expected)) {
        this.invalid = true
        return
      }
      this.session = id
      return { kind: 'session', nativeSessionId: id }
    }
    if (!this.session) return
    if (evt.type === 'final') {
      if (evt.sessionId !== this.session) { this.invalid = true; return }
      this.finalReason = typeof obj(evt.reason)?.kind === 'string' ? String(obj(evt.reason)!.kind) : 'missing'
      if (typeof evt.text === 'string') this.answer = this.sanitize(evt.text, 10000)
      return
    }
    if (evt.type === 'tool_call' && typeof evt.tool === 'string' && TOOL_NAME.test(evt.tool)) {
      const input = obj(evt.input)
      if (input?.sandbox_permissions !== undefined) {
        return { kind: 'approval', text: `${evt.tool} requested additional permissions. RCM does not grant escalation; the outer workspace/network boundary cannot be changed by a task.` }
      }
      if (typeof evt.callId === 'string' && this.shellCalls.size < 64) {
        const command = evt.tool === 'bash' && typeof input?.command === 'string' ? this.sanitize(input.command, 420) : undefined
        this.shellCalls.set(evt.callId, { name: evt.tool, command })
      }
      return { kind: 'tool', name: evt.tool, status: 'started' }
    }
    if (evt.type === 'tool_result' && typeof evt.callId === 'string') {
      const call = this.shellCalls.get(evt.callId)
      this.shellCalls.delete(evt.callId)
      const err = obj(evt.error)
      if (typeof err?.code === 'string' && /APPROVAL|PERMISSION|SANDBOX_DENIED/.test(err.code)) {
        return { kind: 'approval', text: `DSH reported a permission refusal for ${call?.name ?? 'a tool'}; no live approval channel is available.` }
      }
      if (call) {
        const output = typeof evt.result === 'string' ? evt.result : ''
        const nonzero = /(?:^|\n)\[exit code: (-?\d+)\]$/.exec(output)?.[1]
        // DSH does not emit a numeric zero for success. Tool completion is not a test pass.
        return { kind: 'tool', ...call, status: evt.status === 'completed' ? 'reported_completed' : 'reported_error',
          ...(nonzero === undefined ? {} : { exitCode: Number(nonzero) }) }
      }
    }
    if (evt.type === 'status' && evt.phase === 'turn_start') return { kind: 'progress', text: 'DSH started the turn.' }
    return
  }

  outcome(exitCode: number | null, signal: string | null, relayFailure?: string) {
    return {
      exitCode, signal, finalReport: this.answer,
      failure: !this.invalid && this.finalReason === 'completed' && exitCode === 0 ? undefined :
        relayFailure ?? (this.invalid || !this.session ? 'DSH did not open a valid session.' :
          this.finalReason === undefined ? 'DSH exited without a final turn event.' : 'DSH did not complete the turn successfully.'),
    }
  }
}

function policy(model: string, mode: string): string {
  // No nested DSH sandbox: use RCM's bubblewrap or the separate Full Access UID.
  // Disable alternate agent loops, external tools, escalation and background jobs.
  const disabled = [
    'plugin-manager', 'session-title-llm', 'session-telemetry-otel', 'llm-pi-ai',
    'tool-web', 'web-search-deepseek', 'web-fetch-http', 'web-deepseek-api', 'mcp-resources',
    'tool-subagent', 'tool-subagent-fork', 'tool-subagent-control', 'tool-agent-team', 'tool-workflow',
    'tool-jobs', 'tool-goal', 'tool-skill', 'goal-round-driver',
  ]
  return JSON.stringify([
    ...disabled.map(id => ({ id, disabled: true })),
    { id: 'agent-default-model', config: { provider: 'deepseek-official', model } },
    { id: 'llm-deepseek', config: { models: [{ id: model }], maxTokens: 8192 } },
    { id: 'tool-bash', config: { enableRunInBackground: false, promoteOnTimeout: false } },
    { id: 'permission', config: { defaultPreset: mode, presets: { [mode]: { sandbox: 'danger-full-access', approval: 'never' } } } },
  ])
}

function cleanLaunch(config: AgentDshConfig, sandbox: boolean) {
  if (![config.runtimeDir, config.nodePath, config.modelKeyFile].every(value => path.isAbsolute(value))) throw new Error('Agent DSH paths must be absolute.')
  const runtime = realpathSync(config.runtimeDir)
  const node = realpathSync(config.nodePath)
  const entry = path.join(runtime, DSH_ENTRY)
  if (!statSync(runtime).isDirectory() || realpathSync(entry) !== entry || !statSync(entry).isFile()) throw new Error('Invalid DSH runtime.')
  const manifest = JSON.parse(readFileSync(path.join(runtime, DSH_MANIFEST), 'utf8'))
  if (manifest.name !== '@deepseek-ai/dsh' || manifest.version !== '0.2.3-alpha.2') throw new Error('Unsupported DSH launcher version; use the reviewed 0.2.3-alpha.2 distribution.')
  accessSync(node, constants.X_OK)
  if (sandbox) accessSync(BWRAP, constants.X_OK)
  return { runtime, node }
}

async function snapshot(workspaces: WorkspaceManager, workspace: WorkspaceRecord): Promise<AgentWorkspaceSnapshot> {
  const run = (argv: string[]) => workspaces.runWorkspaceGit(workspace, argv, { maxOutputBytes: 64 * 1024 })
  const [status, head, branch, diff, index] = await Promise.all([
    run(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']),
    run(['rev-parse', '--verify', 'HEAD']), run(['symbolic-ref', '--short', '-q', 'HEAD']),
    run(['diff', '--no-ext-diff', '--no-textconv', '--stat', 'HEAD', '--']),
    run(['diff', '--no-ext-diff', '--no-textconv', '--stat', workspace.baseCommit, 'HEAD', '--']),
  ])
  if (status.code !== 0) throw new Error('Git status unavailable.')
  const entries = status.stdout.split('\0')
  const incomplete = entries.pop() !== ''
  const parsed = entries.filter(line => /^[ MADRCU?!]{2} /.test(line))
  return {
    changes: parsed.slice(0, 100).map(line => ({ path: safeText(line.slice(3), 512), status: line.slice(0, 2) })),
    branch: branch.code === 0 ? safeText(branch.stdout.trim(), 240) : undefined,
    commit: head.code === 0 && /^[a-f0-9]{40,64}\s*$/.test(head.stdout) ? head.stdout.trim() : undefined,
    diffStat: [diff.code === 0 && diff.stdout.trim() ? `Uncommitted:\n${diff.stdout.trim()}` : '',
      index.code === 0 && index.stdout.trim() ? `Commits since workspace base:\n${index.stdout.trim()}` : ''].filter(Boolean).map(text => safeText(text, 1500)).join('\n') || undefined,
    truncated: Boolean(incomplete || parsed.length > 100 || status.stdout.length >= 63 * 1024),
  }
}

async function runProcess(launch: ReturnType<typeof buildSandboxLaunch> & { cwd?: string }, prompt: string, signal: AbortSignal, observe: (line: string) => Promise<void>, pinned?: number) {
  signal.throwIfAborted()
  const child = spawn(launch.file, launch.args, { cwd: launch.cwd ?? '/', env: launch.env, stdio: ['pipe', 'pipe', 'pipe', ...(pinned === undefined ? [] : [pinned])] })
  if (!child.stdin || !child.stdout || !child.stderr) throw new Error('Could not open DSH worker pipes.')
  let timer: NodeJS.Timeout | undefined
  let closed = false
  const stop = () => {
    if (closed || timer) return
    child.kill('SIGTERM')
    timer = setTimeout(() => { if (!closed) child.kill('SIGKILL') }, 1500)
    timer.unref()
  }
  signal.addEventListener('abort', stop, { once: true })
  if (signal.aborted) stop()
  let startFailure = false
  const exit = new Promise<{ code: number | null; processSignal: string | null }>(resolve => {
    child.on('error', () => { startFailure = true })
    child.once('close', (code, processSignal) => { closed = true; clearTimeout(timer); resolve({ code, processSignal }) })
  })
  child.stdin.on('error', () => {})
  child.stdin.end(prompt)
  if (process.env.RCM_AGENT_DEBUG_STDERR === '1') child.stderr.on('data', (chunk: Buffer) => process.stderr.write(chunk))
  else child.stderr.resume() // Raw diagnostics can contain prompts, paths or upstream data.
  let bytes = 0, count = 0
  let pending = Buffer.alloc(0)
  let streamFailure = false
  try {
    for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
      bytes += chunk.length
      if (bytes > MAX_OUTPUT_BYTES) throw new Error('Bounded DSH output exceeded.')
      let i = 0
      while (i < chunk.length) {
        const j = chunk.indexOf(10, i)
        const end = j === -1 ? chunk.length : j
        if (pending.length + end - i > MAX_LINE_BYTES) throw new Error('Bounded DSH event exceeded.')
        pending = Buffer.concat([pending, chunk.subarray(i, end)])
        if (j === -1) break
        if (++count > MAX_HARNESS_EVENTS) throw new Error('Bounded DSH event count exceeded.')
        await observe(pending.toString('utf8'))
        pending = Buffer.alloc(0)
        i = j + 1
      }
    }
    if (pending.length) streamFailure = true
  } catch { streamFailure = true; stop() }
  const result = await exit.finally(() => signal.removeEventListener('abort', stop))
  return { ...result, failure: startFailure ? 'Could not start the DSH sandbox.' : streamFailure ? 'DSH event stream did not finish within its limits.' : undefined }
}

export async function createDshAgentAdapter(config: ServerConfig, workspaces: WorkspaceManager): Promise<AgentAdapter | undefined> {
  const dsh = config.agentDsh
  if (!dsh) return
  if (process.platform !== 'linux' || process.getuid?.() === 0 || config.deploymentProfile !== 'isolated' ||
      (config.execBackend !== 'sandbox' && !(config.execBackend === 'local' && config.workerIdentity)) || config.authMode !== 'oauth21' || !config.oauthClientRegistry) {
    throw new Error('Agent delegation requires non-root isolated Linux and manual OAuth; ordinary full-access tools require a separate worker identity.')
  }
  if (dsh.models.length === 0 || dsh.models.length > 8 || dsh.models.some(model => !MODEL_ID.test(model))) throw new Error('Provide one to eight approved DSH model IDs.')
  const models = [...new Set(dsh.models)]
  const sandbox = config.execBackend === 'sandbox'
  const worker = sandbox ? undefined : config.workerIdentity!
  const mode = sandbox ? 'rcm-jail' : 'rcm-full-access'
  const { runtime, node } = cleanLaunch(dsh, sandbox)
  const importRoot = dsh.importRoot
  if (importRoot !== undefined) {
    if (!path.isAbsolute(importRoot) || !statSync(importRoot).isDirectory()) throw new Error('The DSH session import root must be an absolute directory.')
    const resolvedImport = realpathSync(importRoot)
    if ([realpathSync(config.workspaceDir), realpathSync(config.dataDir)].some(root => resolvedImport === root || resolvedImport.startsWith(root + path.sep))) {
      throw new Error('The DSH session import root must be separate from workspace and control storage.')
    }
  }
  const roots = [realpathSync(config.workspaceDir), realpathSync(config.dataDir)]
  const within = (root: string, candidate: string) => root === candidate || candidate.startsWith(root + path.sep)
  if (roots.some(root => within(runtime, root) || within(root, runtime) || within(root, node))) {
    throw new Error('The DSH runtime must not overlap workspace or control-plane storage.')
  }
  const keyPath = realpathSync(dsh.modelKeyFile)
  if ([...roots, runtime, '/usr/bin', '/usr/lib', '/usr/lib64', '/usr/libexec', '/usr/share/git-core', '/usr/share/zoneinfo', '/proc', '/dev']
      .some(root => within(root, keyPath)) || keyPath === node) {
    throw new Error('The agent model key must stay outside all sandbox mounts and RCM storage.')
  }
  const url = validateMessagesUrl(dsh.messagesUrl)
  await readModelKey(keyPath) // Startup validation only; reread for rotation per turn.
  if (worker) {
    // A legacy daemon rejects the managed lifetime field; fail startup rather
    // than silently imposing its fixed job timeout or using the control UID.
    const probe = launchIdentity(worker, '/bin/bash', ['--noprofile', '--norc', '-ec', `
      test "$(id -u)" = "$1"
      test -x "$2" && test -r "$3"
      for protected in "$2" "\${3%/*}" "$3" "$4"; do test ! -w "$protected"; done
      test ! -r "$5" && test ! -x "$6"
      test -z "$7" || test ! -x "$7"
      printf ready
    `, 'rcm-dsh-probe', `${worker.uid}`, node, path.join(runtime, DSH_ENTRY), runtime, keyPath,
    config.oauthClientRegistry, process.env.CREDENTIALS_DIRECTORY ?? ''], {
      cwd: worker.scratchDir, env: { PATH: '/usr/bin:/bin' }, lifetime: 'managed',
    })
    try {
      const { stdout } = await promisify(execFile)(probe.file, probe.args, { cwd: probe.cwd, env: probe.env, timeout: 8000, maxBuffer: 4096 })
      if (stdout !== 'ready') throw new Error()
    } catch { throw new Error('Full Access Agent worker probe failed. Check the matching daemon (managed lifetime), read-only runtime and credential isolation.') }
  }
  return {
    id: 'dsh', models, defaultModel: models[0]!, isolation: sandbox ? 'rcm_linux_bubblewrap' : 'rcm_full_access_worker',
    snapshot: workspace => snapshot(workspaces, workspace),
    async run(input) {
      if (!models.includes(input.model) || (input.nativeSessionId && !NATIVE_SESSION.test(input.nativeSessionId))) throw new Error('Invalid DSH turn configuration.')
      const runPolicy = policy(input.model, mode)
      const key = await readModelKey(keyPath)
      const relay = await startAgentModelRelay({ url, key, model: input.model, signal: input.signal, transport: worker ? 'loopback' : undefined })
      const events = new DshEvents(input.nativeSessionId, key, relay.loopback?.token)
      const observe = async (line: string) => {
        const event = events.event(line)
        if (event) await input.emit(event)
      }
      const args = ['--json', '--permission-mode', mode, '--approval-policy', 'never',
        ...(input.nativeSessionId ? ['--session-id', input.nativeSessionId] : []), '-']
      let result: Awaited<ReturnType<typeof runProcess>>
      try {
        if (worker) {
          if (!relay.loopback) throw new Error('Full Access model relay did not bind loopback.')
          // Only the worker accesses this state; the control process must not
          // read mutable worker paths or trust logs as control-plane metadata.
          const session = path.basename(input.sessionDirectory)
          if (!/^agent_session_[a-f0-9]{24}$/.test(session)) throw new Error('Invalid Agent session directory.')
          const home = path.join(worker.scratchDir, 'agent-dsh', session)
          const launch = launchIdentity(worker, '/bin/bash', ['--noprofile', '--norc', '-ec', `
            umask 077
            mkdir -p -- "$DSH_HOME"
            overlay=$(mktemp -- "$DSH_HOME/.overlay.XXXXXXXX")
            trap 'unlink -- "$overlay"' EXIT
            printf '%s' "$RCM_DSH_OVERLAY" > "$overlay"
            unset RCM_DSH_OVERLAY
            node=$1 entry=$2; shift 2
            "$node" "$entry" --profile headless --patch "$overlay" "$@"
          `, 'rcm-dsh-worker', node, path.join(runtime, DSH_ENTRY), ...args], {
            cwd: input.workspace.checkoutDir, lifetime: 'managed', env: {
              PATH: `${path.dirname(node)}:/usr/local/bin:/usr/bin:/bin`, LANG: 'C.UTF-8', HOME: input.workspace.checkoutDir,
              DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1', GIT_TERMINAL_PROMPT: '0',
              RCM_DSH_OVERLAY: runPolicy, DEEPSEEK_API_KEY: relay.loopback.token, DEEPSEEK_BASE_URL: relay.loopback.baseUrl,
            },
          })
          result = await runProcess(launch, INSTRUCTION + input.prompt, input.signal, observe)
        } else {
          if (!relay.socketPath) throw new Error('Sandbox model relay socket was not created.')
          const policyDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-agent-policy-'))
          try {
            const policyFile = path.join(policyDir, 'dsh.json')
            await fs.writeFile(policyFile, runPolicy, { flag: 'wx', mode: 0o600 })
            const pinned = pinWorkspaceCheckout(config.workspaceDir, input.workspace.checkoutDir)
            try {
              const launch = buildSandboxLaunch({ workspaceDir: input.workspace.checkoutDir, workspaceFd: 3, command: SANDBOX_NODE,
                args: [`/runtime/dsh/${DSH_ENTRY}`, '--profile', 'headless', '--patch', '/runtime/dsh-policy.yml', ...args],
                nodeExecutable: node, egressSocket: relay.socketPath,
                dsh: { runtimeDir: runtime, sessionDir: input.sessionDirectory, policyFile } })
              result = await runProcess(launch, INSTRUCTION + input.prompt, input.signal, observe, pinned)
            } finally { closeSync(pinned) }
          } finally { await fs.rm(policyDir, { recursive: true, force: true }) }
        }
      } finally { await relay.close() }
      return { ...events.outcome(result.code, result.processSignal, relay.failure()), ...(result.failure ? { failure: result.failure } : undefined) }
    },
  }
}
