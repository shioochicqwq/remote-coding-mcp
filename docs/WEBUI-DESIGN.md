# RCM WebUI — connection-first prototype

Status: implementation handoff, not implemented. Base: main at 73a46c6 (v0.5.0). PR #23 (316be2d) is a pending independent change, not present in this checkout. PR #19/#20 are separate workstreams. Coordinate against their actual merge state before integrating; do not duplicate or overwrite their code.

## 1. Product and scope

RCM is a lightweight remote execution layer, not a desktop IDE or another model harness. The UI exists because the growing connection/provider/setup options are hard to discover in a CLI. Keep the CLI fully functional; WebUI is another presentation of the same management operations. The main persona is a user who has installed RCM to connect Gemini App (or another MCP client) to their own computer. From a clean installation, the user should understand what to do next without knowing about DNS, OAuth internals or reverse proxies.

P0 prototype: Connection screen and first-run wizard, real local controller bootstrap, read-only status/diagnostics, safe fixture mode, responsive shell. Connect and credential actions should use real typed management adapters where available. A fixture must be clearly labeled and cannot be presented as a live connection. Pending provider integrations may show "not available in this build" rather than fake success. P1: real start/stop/reconnect control with supervised lifecycle, workspace and runtime views. P2: richer logs, client access grants, optional remote admin as a separately reviewed project. No Electron, no embedded Chromium, no separate always-running frontend server, no custom computer-use implementation.

## 2. Design direction

Think local developer tool, not SaaS analytics dashboard. Quiet, compact and human. Use consistent neutral surfaces, a restrained accent (suggest cool blue, choose final hex values yourself), thin separators, clear typography, adequate contrast, and small status indicators. Use a familiar system font stack and monospace only for command lines/URLs/IDs. Use color to indicate actual status; avoid gradients, giant rounded cards, decorative blobs, repeated labels, metric counters without a purpose, and marketing filler. Prefer flat rows, real content hierarchy, actionable messages and a small number of primary actions. Do not copy another project's visual assets. Light and dark modes should follow OS preference with an explicit override.

Desktop: ~200px navigation, main area max width ~1120px, clear top status, content split only when it helps. Mobile: single-column, compact navigation (no horizontal scrolling or fixed-width tables); responsive down to 360px. Touch controls >=44px where practical, keyboard navigation, visible focus, semantic labels and reduced-motion support. Use actual typography and spacing tokens; do not fill empty space with dummy charts.

Suggested nav: Connection (default), Workspaces, Runtimes, Clients, Logs, Settings. Show unavailable sections as such, not pretend they are fully functional. Header: RCM wordmark, local service status, current profile/platform, optional theme toggle. One primary action per view.

## 3. Main Connection page

Empty/first use:
- A short explanation: "Connect your AI client to this computer."
- A prominent "Connect" action starts guided setup.
- If existing setup found: current endpoint, provider, temporary/stable label, actual service/connection state, Copy MCP URL, reconnect or diagnose action as appropriate. Distinguish local server up, public endpoint reachable, OAuth authorized, MCP initialized, tools listed, and a *historical* handshake from a currently live client. Never infer online just from an old timestamp.
- Show security mode (sandboxed / full access) and repository policy, with a meaningful warning for unsandboxed jobs. Show no credentials in the summary.
- A compact step list for current setup progress and recent diagnostic events; errors include cause, corrective step, retry where safe. Do not imply authenticated connectivity from /healthz or 401 alone.

Wizard:
1. Environment: detect OS, supported isolation, Git/Node/rg, selected tunnel dependency, port conflict. List missing dependencies and verified install instructions. User can explicitly invoke a reviewed package-manager adapter if available; never execute arbitrary commands from UI or elevate silently.
2. Connect method: default recommended temporary quick option for trial, clearly explain repeat-binding risk. For users wanting daily Gemini Tasks, recommend fixed address. Show provider requirements before selecting.
3. Repository & GitHub: existing gh auth or token input (masked), exact allowed repos, explicit wildcard if requested; show scoped policy. Reuse existing CLI validation; no token in client storage/logs.
4. Prepare/start: review, explicit confirmation for public/unsandboxed access, start and verify local service, tunnel and OAuth discovery. Keep each stage independently observable; cancellation and retry safe.
5. Pair client: default Gemini; reuse preset registry and allow explicit callback override. Show URL, client ID, masked secret with reveal/copy only following explicit user gesture; explain exact input steps without claiming unverified UI labels. Actual live milestones; successful previous authorization not online proof. Stable URL can reuse existing credentials. If temporary host changed, explicit reconnect instructions. No silent rebind.
6. Done: go to Connection summary, optionally Workspaces. CLI commands may be shown as optional copyable equivalents.

Provider selection (reflect PR #23, gated by available backend capabilities):
- Automatic: no account, tries CF Quick -> Tunnl.gg -> localhost.run during initial allocation only; temporary.
- Cloudflare Quick, Tunnl.gg temporary, localhost.run temporary.
- Tunnl.gg Stable: account + linked dedicated SSH key; strict host-key verification.
- ngrok: account-provided dev hostname + agent token; no inspection.
- Tailscale Funnel: signed-in device and enabled Funnel; do not overwrite existing Serve config.
- Cloudflare Named: existing tunnel credential and HTTPS hostname (domain needed); automatic provisioning is a separate future feature.
- Custom endpoint: pre-existing TLS proxy and explicit local gate port.
Show grouping "Try without an account" / "Keep the same address" / "Advanced". Default quick; fixed address recommended for recurring work. Stable origin and callback unchanged => retain client ID/secret and tokens; changed origin requires explicit rebind. Do not advertise a provider as working on an OS without verified support. PR #23 currently uses isolated Quick profiles by provider; do not claim switching profiles migrates workspaces.

## 4. Implementation architecture

Prefer TypeScript + Preact (or plain DOM if it stays maintainable), CSS, a small Vite static build. Explain choice and dependency/lockfile changes. No Next.js, no large UI kit, no chart library, no CDN assets, no external fonts or trackers. UI assets ship in existing release artifact; production runtime only Node HTTP + static assets. Dev-only frontend tooling is fine. Suggested paths (adapt if repo conventions differ): web/ for frontend, src/cli/ui.ts for entry, src/ui/ for typed management controller/adapters, dist/web/ static build. Update package.json, lockfile, release packaging and docs only when necessary. A single rcm ui command starts a local controller and opens/prints URL; --no-open for remote/headless environments. Do not require GUI on server. Bind 127.0.0.1 on random or explicit free port; CLI still works without UI. Do not launch browser as root. For remote VPS, operator can use SSH port forwarding to loopback; no public admin ingress.

Reuse sources rather than parse CLI stdout: src/cli/connect.ts (connectGemini, fetchLocalConnectionStatus), serverenv.ts (layout, health, allowed repos, GitHub token resolution), doctor.ts (runDoctor; redact), runtime.ts (provider detection and config), service.ts (lifecycle; factor out typed operations), workspace.ts/store.ts (workspace summaries; read-only first), auth/client-registry.ts and connection-telemetry.ts. Inspect AGENTS.md, PROJECT.md, DECISIONS.md, docs/SECURITY.md. PR #23 has src/cli/quick.ts, quick-tunnel.ts and tunnel-provider.ts; do not fork a second tunnel implementation. Refactor a shared controller when available; before merge, implement typed frontend/adapter boundary plus explicitly labeled fixture data and existing main read-only adapters. Avoid direct dependency on pending code until integrated. No spawning CLI with user strings or parsing terminal output as API. The supervisor owns process handles, cancellation, state generation and cleanup. CLI and UI must share operation locks (not just a browser-side disabled button).

Proposed internal contract, not existing routes:
- GET /api/v1/capabilities -> platform, supported modes/providers, dependency state, available operations.
- GET /api/v1/status -> service, profile, security mode, endpoint, latest milestones with timestamps, current operation ID, sanitized error.
- GET /api/v1/workspaces -> id, repo, branch, runtime, status (unknown when not observable); no fake lease state.
- GET /api/v1/diagnostics -> bounded sanitized check list (may require explicit refresh for expensive probes).
- POST /api/v1/connections/plan -> validated configuration and warnings; no mutation.
- POST /api/v1/connections/start -> operation ID, explicit consent, typed validated request.
- POST /api/v1/operations/:id/cancel; POST /api/v1/connections/stop (explicit confirmation).
- POST /api/v1/clients/:id/reveal -> local operator only, explicit interaction, no-store; implement only with reviewed credential handling. Default mask.
- GET /api/v1/events -> local SSE or bounded polling (SSE is local, not on Quick Tunnel).
Only expose implemented endpoints and capabilities. Implement minimal read-only controller first, then connection writes via audited adapters. Never fake a working endpoint; UI must show unavailable actions.

State model (separate dimensions): local service {stopped, starting, running, stopping, error, unknown}; tunnel {not-configured, allocating, verifying, ready, reconnecting, stopped, error, unknown}; handshake {not-started, oauth-authorized, mcp-initialized, tools-listed, historical, unknown}. Operation has ID/generation, stage, bounded events, cancellable flag. Ignore stale events from previous operations. On different origin, stop forwarding, require explicit rebind. No background promise without process ownership. Preserve state and workspace identities where the provider supports it.

## 5. Security invariants (blocking)

- Management controller on a **separate loopback listener**, never mount /api, UI files, or local logs on public MCP listener or Quick Gate. No CORS for other origins. Deny unexpected Host/Origin and non-local remote peer; guard DNS rebinding. Unsafe requests must pass same-origin/CSRF checks and operator authentication; GET never mutates. P0 uses a five-minute one-time unlock code shown only on a private interactive terminal, not in URLs, argv, or redirected output. Start the UI unprivileged. The browser keeps an explicit session header and POST CSRF token in memory, sends them only to the exact origin, and uses an authenticated fetch stream that closes on session expiry. No cookies or persistent browser credentials. Restart the UI after reload or expiry to obtain a new code. Set no-store for API/secret responses, strict CSP, no external network resources, no iframe embedding.
- Browser is operator UI, not an OAuth client principal. Keep its credentials separate from MCP client IDs/tokens. Do not broaden OAuth scope, workspace sharing, service-user access, or weaken ACL / sandbox checks. No automatic rotation or credential disclosure on refresh.
- Never serialize env maps, raw command output with secrets, token hashes, complete credential paths, shell environment, or private keys. Explicit allowlisted DTOs. Escape output; no raw HTML log rendering.
- No shell injection: executable + fixed args, validated enums/origins/paths, explicit operation allowlist, bounded logs. No arbitrary run-command endpoint. Never overwrite existing tunnel routes/DNS. Protect against parallel starts, stale events and partial failures. Root-required installation must remain an explicit reviewed CLI action; no privileged web daemon by default.
- Full access means same OS account, files, credentials and network; show that plainly and require consent. Windows native OAuth must remain blocked until its ACL checks are implemented; macOS public mode gated by actual platform implementation, not UI promises.

## 6. Acceptance tests

- Fresh user can reach connection wizard and see temporary/stable differences. Keyboard + phone layout; no clipped URL/button. Existing configured service shows true read-only status. Error, loading, empty, retry, cancel and offline states.
- Fixture mode is visibly demo only, disabled real side effects. Real mode uses actual local API and displays unavailable when integration missing; no dummy green connection.
- Tests: auth required, wrong Host/Origin denied, CSRF mutation denied, no credentials in status/logs, GET read-only, no public admin route, cancel/stale generation handling, same-origin rebind rule, platform feature gating. Use Node test + HTTP fixtures; add browser tests only if maintainable and run available checks. Build with npm ci and npm run build; existing verify:mcp/regression unaffected; test release contains static assets. Report actual checks and failures.
- Do not deploy, merge, or modify another agent's workspace. Keep prototype commits small and independent. Deliver screenshots (desktop and narrow viewport, light/dark if possible) or describe what could not be rendered, plus actual feature status and limitations.

### Shipped P0 scope

`rcm ui` is an unprivileged, read-only preview: it inspects readable configuration and bounded local health, without executing `doctor`, exporting host logs, revealing real OAuth secrets, or managing live tunnels. Use the CLI (`rcm quick --help`, `rcm connect --help`, `rcm doctor`) for live operations. Quick Connect profiles use in-memory configuration; the P0 UI does not claim to inspect an active Quick session. `rcm ui --fixture` simulates start/stop/cancel and pairing with synthetic data. The browser opens a tokenless URL, or you can open it manually with `--no-open`; enter the code from a private terminal. Do not publish this listener through a reverse proxy or tunnel.
