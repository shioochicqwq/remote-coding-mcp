# Connection / desktop / WebUI integration handoff

This branch integrates #19, #20, #23, and #27 on main v0.5.1. The original
branches remain untouched. Do not merge the original four changes separately
after merging this integration without checking their ancestry. No production
deployment is part of this change.

## Completed shared architecture

- `src/cli/quick-controller.ts`: shared typed `QuickSessionController` extracted
  from the CLI foreground runner. Owns validated session config, operation IDs,
  abort/cancel propagation, typed lifecycle events (`starting-gate`,
  `starting-tunnel`, `preflight`, `ready`, `reconnecting`, `telemetry`,
  `stopping`, `stopped`, `error`), owned gate/tunnel/server handles,
  `active.lock` profile locking, fresh (`>= sessionStarted`) vs historic
  telemetry classification, secret-file reveal, and guaranteed cleanup.
- `src/cli/tunnel-provider.ts`: exported `tunnelProviderAvailability()`,
  `availableTunnelProviders()`, `automaticTunnelOrder()`, and
  `stableProvider()` are consumed directly by both `rcm quick` and the WebUI
  `GET /api/v1/capabilities` + `POST /api/v1/connections/plan` endpoints.
  Availability reflects OS gating and executable presence only, not remote
  provider auth or verified desktop compatibility.
- `src/cli/client.ts`: `CLIENT_PRESETS` and `resolveClientPreset()` power all
  five client presets (`gemini`, `claude`, `codex`, `cursor`, `chatgpt`) and
  exact callback defaults across CLI and WebUI. Quick profiles remain isolated
  by provider and client preset with legacy Gemini paths preserved.
- `src/cli/quick-tunnel.ts`: `startQuickGate()` and supervised process handle.
  The public gate starts closed and exposes only MCP/OAuth/health paths; the
  local WebUI management controller runs on a separate authenticated loopback
  listener (`127.0.0.1`).
- `src/cli/https-setup.ts`: `verifyPublicEndpoint()` verifies HTTP/TLS,
  discovery metadata, and the unauthenticated MCP challenge; it is not an
  authenticated handshake. Telemetry strictly separates fresh session milestones
  from historic activity.
- `src/platform/windows-acl.ts`: Windows-specific private directory and file
  enforcement. Native Windows Quick Connect requires explicit Full Access and
  experimental Windows opt-in (`consentExperimentalWindows` in WebUI,
  `--experimental-windows --full-access` in CLI).
- `src/ui/` & `web/src/` (PR #27 integrated into PR #26):
  - `GET /api/v1/capabilities` populates `providers` from
    `tunnelProviderAvailability(process.platform)`, `clientPresets` from
    `CLIENT_PRESETS`, and enables real-mode `start`, `stop`, and `cancel`.
  - `POST /api/v1/connections/plan` reuses `quickPlatformPolicy`,
    `tunnelProviderAvailability`, `resolveClientPreset`, `validateAllowedRepos`,
    and `validatePublicUrl`, surfacing exact consent requirements
    (`consentPublicAccess`, `consentUnsandboxed`, `consentExperimentalWindows`)
    and same-origin vs changed-origin explicit rebind rules.
  - `POST /api/v1/connections/start`, `POST /api/v1/connections/stop`, and
    `POST /api/v1/operations/:id/cancel` wire real mode directly to
    `QuickSessionController` (with optional `sessionHooks` DI for offline
    automated testing), enforce explicit consent before starting, bridge
    controller events into `OperationTracker` and SSE `/api/v1/events`, and
    ensure `server.close()` stops any active session so `active.lock` and child
    processes are never leaked.
  - `POST /api/v1/clients/:clientId/reveal` checks both registered system
    clients and the active Quick Connect session's `activeHandle.revealSecret()`
    with `Cache-Control: no-store`; secrets are never emitted in status,
    clients, diagnostics, logs, or SSE events.
  - `rcm ui --fixture` remains 100% isolated in memory with zero host side
    effects.

## Validation limits

Linux and Termux keep existing provider options. Experimental Windows supports
Cloudflare Quick/Named, ngrok, and custom; macOS additionally supports SSH
providers. Managed Tailscale on desktop and Windows SSH remain gated pending
process/key-store validation. No live external tunnel or real Gemini pairing
was performed inside the isolated development workspace; automated WebUI
integration tests exercise the real `QuickSessionController` lifecycle via
injected `sessionHooks`. First-time provider installation/authentication still
requires operator action (no silent package installation or elevation). Native
desktop CI builds portable archives, which remain previews until verified on
real macOS and Windows hosts.
