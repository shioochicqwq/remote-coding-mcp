import { CLIENT_PRESETS } from '../cli/client.js'
import { buildProviderCatalog, evaluateConnectionPlan, type AdapterActionResult, type UiBackendAdapter } from './adapters.js'
import type { OperationTracker } from './operations.js'
import type {
  CapabilitiesDto,
  ClientsDto,
  ConnectionPlanRequest,
  ConnectionPlanResponse,
  ConnectionStartRequest,
  DiagnosticsDto,
  HandshakeState,
  LocalServiceState,
  LogsDto,
  ProviderId,
  RevealSecretResponse,
  RuntimesDto,
  StatusDto,
  TunnelState,
  WorkspacesDto,
} from './types.js'

export const FIXTURE_CLIENT_ID = 'rcm_demo00000000000000000001'
export const FIXTURE_CLIENT_SECRET = 'rcm_fixture_demo_secret_do_not_use_in_production'
export const FIXTURE_EXISTING_ORIGIN = 'https://demo-preview.trycloudflare.com'

interface FixtureSimState {
  localService: LocalServiceState
  tunnel: TunnelState
  handshake: HandshakeState
  endpointUrl: string | null
  provider: ProviderId | null
  temporary: boolean | null
  repos: string[]
  securityMode: 'sandboxed' | 'full-access'
  oauthAuthorizedAt: string | null
  mcpInitializedAt: string | null
  toolsListedAt: string | null
  lastSeenAt: string | null
  isHistorical: boolean
}

export interface FixtureAdapterOptions {
  platform?: NodeJS.Platform
  stepDelayMs?: number
}

function waitWithAbort(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve(false)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Isolated --fixture demo adapter.
 * Performs ZERO filesystem writes, ZERO subprocess spawns, and ZERO network side effects.
 */
export function createFixtureUiAdapter(options: FixtureAdapterOptions = {}): UiBackendAdapter {
  const platform = options.platform ?? process.platform
  const stepDelayMs = Math.max(5, options.stepDelayMs ?? 40)

  const state: FixtureSimState = {
    localService: 'running',
    tunnel: 'ready',
    handshake: 'historical',
    endpointUrl: FIXTURE_EXISTING_ORIGIN,
    provider: 'cloudflare-quick',
    temporary: true,
    repos: ['octocat/hello-world'],
    securityMode: platform === 'linux' ? 'sandboxed' : 'full-access',
    oauthAuthorizedAt: '2026-12-01T10:00:00.000Z',
    mcpInitializedAt: '2026-12-01T10:00:05.000Z',
    toolsListedAt: '2026-12-01T10:00:06.000Z',
    lastSeenAt: '2026-12-01T10:00:06.000Z',
    isHistorical: true,
  }

  return {
    mode: 'fixture',

    async getCapabilities(): Promise<CapabilitiesDto> {
      const supportsNativeOAuth = ['linux', 'darwin', 'android', 'win32'].includes(platform)
      const platformNotices = [
        'Fixture demo mode is active: all host side effects are disabled and simulated in memory.',
      ]
      if (platform === 'win32') {
        platformNotices.push('Native Windows Quick Connect is experimental, runs without a kernel sandbox (Full Access), and requires explicit Windows experimental opt-in. Use WSL2 for sandboxed mode.')
      }
      return {
        mode: 'fixture',
        version: '0.5.0-fixture',
        platform,
        arch: process.arch,
        distroLabel: 'Demo Fixture Environment',
        packageManager: 'apt',
        isRoot: false,
        supportsSandbox: platform === 'linux',
        supportsNativeOAuth,
        platformNotices,
        dependencies: [
          { id: 'node', label: 'Node.js', installed: true, version: 'v22.14.0', required: '>= 20.19.0' },
          { id: 'git', label: 'Git', installed: true, version: 'git version 2.47.1', required: '>= 2.40' },
          { id: 'rg', label: 'ripgrep (rg)', installed: true, version: 'ripgrep 14.1.1' },
          { id: 'bwrap', label: 'bubblewrap (bwrap)', installed: platform === 'linux', version: platform === 'linux' ? 'bubblewrap 0.12.0' : null, required: '>= 0.12' },
          { id: 'gh', label: 'GitHub CLI (gh)', installed: true, version: 'gh version 2.65.0' },
        ],
        providers: buildProviderCatalog('fixture', platform),
        clientPresets: Object.values(CLIENT_PRESETS).map((preset) => ({
          id: preset.id,
          label: preset.label,
          redirectUri: preset.redirectUri,
          note: preset.note,
        })),
        operations: {
          plan: true,
          start: supportsNativeOAuth,
          stop: true,
          cancel: true,
          revealSecret: true,
          diagnosticsRefresh: true,
        },
      }
    },

    async getStatus(currentOperationId: string | null): Promise<StatusDto> {
      return {
        mode: 'fixture',
        version: '0.5.0-fixture',
        profile: 'isolated (fixture)',
        securityMode: state.securityMode,
        localService: state.localService,
        tunnel: state.tunnel,
        handshake: state.handshake,
        endpoint: {
          url: state.endpointUrl,
          provider: state.provider,
          temporary: state.temporary,
          reachable: state.tunnel === 'ready',
        },
        repoPolicy: {
          configured: state.repos.length > 0,
          wildcard: state.repos.length === 1 && state.repos[0] === '*',
          repos: [...state.repos],
        },
        githubAuth: {
          configured: true,
          source: 'gh',
        },
        milestones: {
          oauthAuthorizedAt: state.oauthAuthorizedAt,
          mcpInitializedAt: state.mcpInitializedAt,
          toolsListedAt: state.toolsListedAt,
          lastSeenAt: state.lastSeenAt,
          isHistorical: state.isHistorical,
        },
        currentOperationId,
        error: null,
        checkedAt: new Date().toISOString(),
      }
    },

    async getWorkspaces(): Promise<WorkspacesDto> {
      return {
        mode: 'fixture',
        workspaces: [
          {
            id: 'ws_demo_001',
            repo: 'octocat/hello-world',
            branch: 'task/ws_demo_001/fix-tests',
            runtime: 'native',
            status: 'idle',
            updatedAt: '2026-12-02T14:20:00.000Z',
          },
          {
            id: 'ws_demo_002',
            repo: 'octocat/spoon-knife',
            branch: 'task/ws_demo_002/refactor',
            runtime: 'pi',
            status: 'running',
            updatedAt: '2026-12-03T01:15:00.000Z',
          },
        ],
        notice: 'Fixture demo workspaces (read-only simulation).',
      }
    },

    async getRuntimes(): Promise<RuntimesDto> {
      return {
        mode: 'fixture',
        defaultRuntime: 'native',
        enabledRuntimes: ['native', 'pi'],
        runtimes: [
          {
            id: 'native',
            label: 'Native (built-in)',
            isDefault: true,
            enabled: true,
            installed: true,
            version: '0.5.0-fixture',
            effectiveIsolation: platform === 'linux' ? 'sandbox' : 'local',
            allowed: true,
          },
          {
            id: 'pi',
            label: 'Pi coding agent',
            isDefault: false,
            enabled: true,
            installed: true,
            version: '1.2.0-demo',
            effectiveIsolation: platform === 'linux' ? 'sandbox' : 'local',
            allowed: true,
          },
          {
            id: 'codex',
            label: 'Codex CLI',
            isDefault: false,
            enabled: false,
            installed: false,
            version: null,
            effectiveIsolation: 'local',
            allowed: true,
          },
          {
            id: 'dsh',
            label: 'DeepSeek Harness (dsh)',
            isDefault: false,
            enabled: false,
            installed: false,
            version: null,
            effectiveIsolation: 'local',
            allowed: true,
          },
        ],
      }
    },

    async getClients(): Promise<ClientsDto> {
      return {
        mode: 'fixture',
        clients: [
          {
            clientId: FIXTURE_CLIENT_ID,
            clientName: 'Gemini (Demo)',
            redirectUri: CLIENT_PRESETS.gemini.redirectUri,
            createdAt: '2026-12-01T09:55:00.000Z',
            hasRevealableSecret: true,
            handshake: state.handshake,
            lastSeenAt: state.lastSeenAt,
          },
        ],
        notice: 'Fixture demo client — credentials are synthetic.',
      }
    },

    async getDiagnostics(): Promise<DiagnosticsDto> {
      return {
        mode: 'fixture',
        ok: true,
        checkedAt: new Date().toISOString(),
        checks: [
          { id: 'runtime', label: 'runtime versions', status: 'PASS', detail: 'Node v22.14.0; Git 2.47.1; ripgrep 14.1.1 (fixture)' },
          { id: 'sandbox', label: 'execution isolation', status: platform === 'linux' ? 'PASS' : 'WARN', detail: platform === 'linux' ? 'bubblewrap sandbox ready (fixture)' : 'No kernel sandbox on this platform (fixture)' },
          { id: 'oauth-endpoints', label: 'local OAuth endpoints', status: 'PASS', detail: 'Discovery metadata responding on loopback (fixture)' },
        ],
        notice: 'Simulated fixture diagnostics.',
      }
    },

    async getLogs(lines = 50): Promise<LogsDto> {
      const entries = [
        { timestamp: '2026-12-03T01:00:00.000Z', level: 'info', message: '[fixture] Local MCP listener ready on 127.0.0.1:3101' },
        { timestamp: '2026-12-03T01:00:02.000Z', level: 'info', message: '[fixture] OAuth discovery metadata verified' },
        { timestamp: '2026-12-03T01:00:05.000Z', level: 'info', message: '[fixture] Simulated tunnel ready (no live traffic)' },
      ]
      return {
        mode: 'fixture',
        source: 'fixture-buffer',
        entries: entries.slice(-Math.max(1, Math.min(200, lines))),
        truncated: false,
        notice: 'Fixture demo logs — no host journal accessed.',
      }
    },

    async planConnection(req: ConnectionPlanRequest): Promise<ConnectionPlanResponse> {
      return evaluateConnectionPlan(req, {
        mode: 'fixture',
        platform,
        existingOrigin: state.endpointUrl,
        defaultPort: 3101,
      })
    },

    async startConnection(req: ConnectionStartRequest, tracker: OperationTracker): Promise<AdapterActionResult> {
      const plan = evaluateConnectionPlan(req, {
        mode: 'fixture',
        platform,
        existingOrigin: state.endpointUrl,
        defaultPort: 3101,
      })
      if (!plan.valid) {
        return { status: 400, body: { error: plan.errors[0] ?? 'Invalid connection plan.', errors: plan.errors, plan } }
      }
      if (!req.consentPublicAccess) {
        return {
          status: 400,
          body: { error: 'Explicit consent for public endpoint access is required (consentPublicAccess: true).', code: 'consent_required' },
        }
      }
      if (plan.securityMode === 'full-access' && !req.consentUnsandboxed) {
        return {
          status: 400,
          body: { error: 'Explicit consent for unsandboxed full-access execution is required (consentUnsandboxed: true).', code: 'consent_required' },
        }
      }
      if (plan.requiredConsents.consentExperimentalWindows && !req.consentExperimentalWindows) {
        return {
          status: 400,
          body: { error: 'Explicit consent for experimental native Windows Quick Connect is required (consentExperimentalWindows: true).', code: 'consent_required' },
        }
      }
      if (plan.rebind.requiresExplicitRebind && !req.confirmRebind) {
        return {
          status: 400,
          body: { error: 'Origin changed; explicit rebind confirmation is required (confirmRebind: true).', code: 'rebind_confirmation_required' },
        }
      }
      if (tracker.isRunning()) {
        return { status: 409, body: { error: 'Another operation is already running.' } }
      }

      const handle = tracker.start('connection.start', 'preflight', {
        cancellable: true,
        message: `[fixture] Validating ${plan.provider.name} configuration`,
      })

      state.localService = 'starting'
      state.tunnel = 'allocating'
      state.repos = [...plan.normalizedRepos]
      state.securityMode = plan.securityMode

      // Bounded, cancellable simulated progression — zero host side effects.
      void (async () => {
        if (!(await waitWithAbort(stepDelayMs, handle.signal))) return
        if (!tracker.recordEvent(handle.operation.id, handle.generation, 'local-service', '[fixture] Local MCP service healthy on 127.0.0.1:3101')) return
        state.localService = 'running'

        if (!(await waitWithAbort(stepDelayMs, handle.signal))) return
        if (!tracker.recordEvent(handle.operation.id, handle.generation, 'allocating-tunnel', `[fixture] Allocating ${plan.provider.name} endpoint`)) return
        state.tunnel = 'verifying'

        if (!(await waitWithAbort(stepDelayMs, handle.signal))) return
        const simulatedOrigin =
          plan.rebind.targetOrigin ??
          (plan.provider.temporary
            ? `https://demo-${handle.generation}.trycloudflare.com`
            : `https://rcm-stable.example.ts.net`)
        if (!tracker.recordEvent(handle.operation.id, handle.generation, 'verifying-endpoint', `[fixture] Verified OAuth discovery at ${simulatedOrigin}`)) return

        if (!(await waitWithAbort(stepDelayMs, handle.signal))) return
        state.tunnel = 'ready'
        state.endpointUrl = simulatedOrigin
        state.provider = plan.provider.id
        state.temporary = plan.provider.temporary
        const nowIso = new Date().toISOString()
        state.oauthAuthorizedAt = nowIso
        state.mcpInitializedAt = nowIso
        state.toolsListedAt = nowIso
        state.lastSeenAt = nowIso
        state.isHistorical = false
        state.handshake = 'tools-listed'
        tracker.complete(handle.operation.id, handle.generation, 'ready', `[fixture] Simulated connection ready at ${simulatedOrigin}`)
      })()

      return {
        status: 202,
        body: {
          mode: 'fixture',
          operation: handle.operation,
        },
      }
    },

    async stopConnection(confirm: boolean, tracker: OperationTracker): Promise<AdapterActionResult> {
      if (!confirm) {
        return { status: 400, body: { error: 'Explicit confirmation is required to stop the connection (confirm: true).', code: 'confirmation_required' } }
      }
      if (tracker.isRunning()) {
        return { status: 409, body: { error: 'Another operation is already running.' } }
      }
      const handle = tracker.start('connection.stop', 'stopping', {
        cancellable: false,
        message: '[fixture] Stopping simulated tunnel and service',
      })
      state.localService = 'stopping'
      state.tunnel = 'stopped'
      state.handshake = 'historical'
      state.isHistorical = true
      state.localService = 'stopped'
      tracker.complete(handle.operation.id, handle.generation, 'stopped', '[fixture] Simulated connection stopped')
      return {
        status: 200,
        body: {
          mode: 'fixture',
          operation: tracker.get(handle.operation.id),
        },
      }
    },

    async revealClientSecret(clientId: string): Promise<AdapterActionResult<RevealSecretResponse | { error: string }>> {
      if (clientId !== FIXTURE_CLIENT_ID) {
        return { status: 404, body: { error: `Demo client "${clientId}" not found.` } }
      }
      return {
        status: 200,
        body: {
          mode: 'fixture',
          clientId,
          clientSecret: FIXTURE_CLIENT_SECRET,
          demo: true,
          warning: 'Demo fixture secret — not a real OAuth credential.',
        },
      }
    },
  }
}
