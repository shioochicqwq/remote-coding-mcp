# Connection / desktop integration handoff

PR #26 brought the connection and desktop foundation (#19, #20 and #23)
to main. The WebUI and `rcm quick` now use the same session supervisor.

## CLI and WebUI integration contract

- `src/cli/tunnel-provider.ts`: use exported `tunnelProviderAvailability()`,
  `availableTunnelProviders()`, `automaticTunnelOrder()`, and
  `stableProvider()`. Availability is the OS gate + executable presence only,
  not a claim of provider auth, remote connectivity, or verified desktop
  compatibility. `rcm quick --list-providers --json` is a read-only CLI view
  of the same data. Auto exposes dependency alternatives, not a mandatory
  cloudflared binary. Custom requires an independently configured proxy.
- `src/cli/quick-controller.ts`: `QuickSessionController`, `quickBaseDirectory()`, `quickPlatformPolicy()`, private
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

## Running the local WebUI

1. From a private, unprivileged terminal, run `rcm ui`. Open its tokenless
   loopback URL and enter the one-time code from that terminal.
2. Choose a provider, exact repository allowlist, and OAuth client preset.
   The UI reads a GitHub credential from `--github-token-file`, the readable
   RCM layout, `GITHUB_TOKEN`, or local `gh auth login`. No browser credential
   input or provider installation is performed. Use `--credentials-file`,
   `--ngrok-token-file` or `--ssh-key` for providers that need a private file.
3. Review the plan and confirm public exposure. Linux uses bubblewrap unless
   the operator starts the UI with `--allow-full-access` and separately
   confirms unsandboxed execution in the browser. macOS/Termux require that
   opt-in; native Windows also needs `--experimental-windows` and native ACL
   verification. There is no silent sandbox fallback.
4. Wait for HTTPS/OAuth preflight, then pair the client. Only explicitly
   requesting Reveal for the session's active client returns its secret.
   That request is POST, same-origin, authenticated, CSRF-protected and
   `no-store`. Existing service clients, host logs and running `doctor` are
   outside this WebUI's authority. An expired or reloaded browser must restart
   `rcm ui` to unlock again; use Ctrl+C in the terminal to stop the owned session.

The UI can cancel startup or stop its own foreground MCP/tunnel session; it
cannot stop a service or profile owned by another CLI/UI process. A custom
HTTPS proxy needs a dedicated loopback target port; RCM neither configures nor
removes the external route. Device-wide Tailscale Funnel stays CLI-only.
Browser preflight uses direct HTTPS on port 443, no redirects, and connects
only to addresses resolved and checked as public. Provider readiness is not
an authenticated MCP handshake.

CLI and UI share the per-profile lock and state. Stable reuse requires the
same origin, callback, GitHub token, repo allowlist and execution mode. A
legacy binding without policy metadata requires one explicit rebind. A
browser-confirmed rebind to a different issuer also requires the exact new
HTTPS origin; reconnect never silently changes it. Interrupted profiles are
not automatically unlocked: verify their original process has stopped.

## Validation limits

Linux and Termux keep existing provider options. Experimental Windows
supports Cloudflare Quick/Named, ngrok and custom; macOS additionally
supports SSH providers. Managed Tailscale on desktop and Windows SSH
remain gated pending process/key-store validation. No live external tunnel
or real Gemini pairing was performed inside the isolated development
workspace. First-time provider installation/authentication still needs
operator action; no silent package installation/elevation. Native desktop
CI builds portable archives, but these are previews until verified.
