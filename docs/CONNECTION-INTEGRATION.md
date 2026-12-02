# Connection / desktop integration handoff

This branch integrates #19, #20 and #23 on main v0.5.1. The original branches
remain untouched. Do not merge the original three changes separately after
merging this integration without checking their ancestry. No production
deployment is part of this change.

## CLI and WebUI integration contract

- `src/cli/tunnel-provider.ts`: use exported `tunnelProviderAvailability()`,
  `availableTunnelProviders()`, `automaticTunnelOrder()`, and
  `stableProvider()`. Availability is the OS gate + executable presence only,
  not a claim of provider auth, remote connectivity, or verified desktop
  compatibility. `rcm quick --list-providers --json` is a read-only CLI view
  of the same data. Auto exposes dependency alternatives, not a mandatory
  cloudflared binary. Custom requires an independently configured proxy.
- `src/cli/quick.ts`: `quickBaseDirectory()`, `quickPlatformPolicy()`, private
  profile setup and lock, `issueQuickClient()`, `issueStableClient()`.
  Preserve the explicit full-access consent on macOS/Termux; Windows also
  requires experimental opt-in and native ACL verification. Never silently
  change a stable origin/callback or rotate credentials on reconnect.
- `src/cli/client.ts`: `resolveClientPreset()` handles the five client types
  and exact callback defaults. Gemini remains default; callback overrides
  are supported. Quick profiles are separate by provider and client preset
  (legacy Gemini paths preserved). No implicit workspace migration.
- `src/cli/quick-tunnel.ts`: `startQuickGate()` and supervised process handle.
  Public gate starts closed and exposes only MCP/OAuth/health paths. Keep
  local management routes on a separate authenticated loopback listener.
- `src/cli/https-setup.ts`: `verifyPublicEndpoint()` checks HTTP/TLS,
  discovery and unauthenticated MCP challenge; it is not an authenticated
  handshake. The real service's telemetry distinguishes fresh milestones
  and historic activity. Never fake online status from old timestamps.
- `src/platform/windows-acl.ts`: Windows-specific private directory and file
  enforcement. Do not use POSIX mode bits as an ACL substitute. Native
  Windows full access is not kernel isolation.

For the WebUI agent: import typed functions from the same source, do not
parse CLI stdout or create another tunnel implementation. The current
`runQuick()` still combines interactive prompts with a foreground
supervisor. Extract a shared typed session controller (validated config,
operation ID, abort/cancel, state events, owned tunnel/server handles,
profile lock, cleanup) before wiring start/stop actions to UI. CLI and UI
must share the same lock and ownership rules. This extraction and WebUI
integration are not implemented by this branch; coordinate with the
existing WebUI branch to avoid conflicting edits. Until ready, gate
unimplemented UI actions explicitly. Keep credentials out of status JSON,
logs, browser persistent storage and public routes.

## Validation limits

Linux and Termux keep existing provider options. Experimental Windows
supports Cloudflare Quick/Named, ngrok and custom; macOS additionally
supports SSH providers. Managed Tailscale on desktop and Windows SSH
remain gated pending process/key-store validation. No live external tunnel
or real Gemini pairing was performed inside the isolated development
workspace. First-time provider installation/authentication still needs
operator action; no silent package installation/elevation. Native desktop
CI builds portable archives, but these are previews until verified.
