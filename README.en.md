# Remote Coding MCP

[中文](README.md) | [English](README.en.md)

**Connect Gemini (and MCP-compatible AI clients) to isolated, auditable remote coding workspaces on your own server or machine — with built-in GitHub collaboration and multi-harness execution.**

Remote Coding MCP (RCM) is a self-hosted MCP server that gives your AI client persistent workspaces, file inspection and editing, command execution, and controlled GitHub publishing. It ships with a zero-dependency **Native** runtime (sandboxed with Linux `bubblewrap` by default) and can optionally mount **Pi**, **Codex**, or **DSH** as the coding tool layer.

```text
Gemini App / MCP Client
          │  OAuth 2.1 + HTTPS
          ▼
  Remote Coding MCP (RCM)
          │
  Native / Pi / Codex / DSH
          │
 Isolated Workspaces + GitHub
```

## Quick tryout (no domain required)

With Git, ripgrep, Node.js and cloudflared installed, run `rcm quick` as a regular user (or `node bin/rcm.mjs quick` after a source build). Choose repositories, GitHub credentials, and a temporary tunnel without an account or a stable provider (Tunnl.gg Stable, ngrok, Tailscale Funnel, an existing Cloudflare Named Tunnel, or custom proxy). Stable addresses retain OAuth across restarts; temporary addresses require reconnecting. Linux uses bubblewrap by default; Termux/macOS require explicit `--full-access`, and Windows also requires `--experimental-windows`. Native desktop connections are experimental; use `rcm quick --list-providers` for platform availability. Experimental foreground session; see the [deployment guide](docs/DEPLOYMENT.md#quick-connect-experimental).

## One-Command Setup

On a Linux (`x86_64` / `arm64`, `systemd`) host, run one command and let the interactive CLI handle the rest:

```bash
curl -fsSL https://raw.githubusercontent.com/shioochicqwq/remote-coding-mcp/main/scripts/install.sh | sudo bash
```

The installer verifies the release archive's SHA-256 checksum and runs the wizard shipped in that archive. Current stable `v0.3.0` still ships the earlier wizard; this **6-step flow** applies to source builds and later releases that include it:

1. **Dependencies & environment** — Checks Git, ripgrep, `bubblewrap`, Node.js ≥ `20.19.0`, and loopback port availability, offering package installation when needed.
2. **GitHub auth & repository access** — Reuses existing `gh` authentication or accepts a hidden token input, then scopes `ALLOWED_REPOS`.
3. **Coding runtime detection** — Probes installed harnesses (`Native`, `Pi`, `Codex`, `DSH`) and confirms the isolation policy.
4. **Domain & HTTPS endpoint** — Configures Caddy, Cloudflare Tunnel, or an existing reverse proxy and verifies live public HTTPS reachability.
5. **Gemini OAuth credentials & service** — Registers or reuses the Gemini OAuth client, writes `0600` secret files, and starts the `systemd` service.
6. **Live connection confirmation** — Watches server handshake telemetry and confirms the moment Gemini connects and authorizes (pass `--no-wait` to skip).

> Run `sudo rcm connect` to view or rotate connection details. Select another client with `--client chatgpt` (or `claude`, `cursor`, `codex`). Use `rcm connect --check --runtime native` for a read-only endpoint and route preflight without creating credentials.

## Key Capabilities & Security Model

- **Persistent isolated workspaces**: Clones authorized repositories onto dedicated task branches with resumable sessions, write leases, and controlled cleanup.
- **Multi-runtime coding layer**: A runtime controls file I/O, search, editing, and shell execution (reasoning always stays with the model in Gemini App). Supports the default `/mcp` route, per-runtime endpoints, and dynamic per-session mounting via `open_workspace(runtime_provider="auto")`:

  | Runtime | Endpoint | Role | Isolation |
  | --- | --- | --- | --- |
  | **Native** | `/mcp/native` | Built-in tool layer with zero external dependencies, atomic batch edits, and async jobs | Default `isolated + bubblewrap` sandbox (or explicit `full-access`) |
  | **Pi** | `/mcp/pi` | Reuses Pi SDK tools with RCM path jailing and scrubbed environment | `development` or explicit `full-access` only |
  | **Codex** | `/mcp/codex` | Reuses `codex app-server` for shell jobs, supplemented by RCM file tools | `development` or explicit `full-access` only |
  | **DSH** | `/mcp/dsh` | Reuses DSH Pareto coding tools over a private stdio bridge (experimental) | `development` or explicit `full-access` only |

- **Server-managed GitHub credentials**: The GitHub token is held by the trusted control plane as a `systemd` credential and never enters sandboxes, `.git/config`, or tool output. Server-side publishing validates Git pack objects, refuses protected branches (`main`/`master`), and never force-pushes.
- **Explicit sandbox consent**: In default `isolated + bubblewrap` mode, Native workspaces run offline with optional per-call `exec(network="dependencies")` access to an allowlisted package-registry proxy. Enabling external runtimes (`Pi`, `Codex`, `DSH`) requires explicit `full-access` consent and never silently downgrades isolation.
- **Secret-free logs & protected storage**: OAuth client secrets are written to `0600` files, the client registry stores hashes only, logs and connection telemetry never emit tokens or secrets, and repository access stays bounded by `ALLOWED_REPOS`.

## Everyday CLI Commands

| Command | Purpose |
| --- | --- |
| `sudo rcm setup` | Run the 6-step interactive setup wizard (or `--non-interactive` for automation) |
| `sudo rcm connect` | Register, inspect, or rotate Gemini OAuth credentials and confirm live connection (`--verify`, `--rotate`, `--runtime`) |
| `sudo rcm config [section]` | Lightweight interactive editor for individual settings (`github`, `repos`, `endpoint`, `runtime`, `gemini`, `advanced`) |
| `sudo rcm status` | Concise overview of service health, endpoint, GitHub, runtime, Gemini connection, and workspaces |
| `sudo rcm doctor [--json]` | Read-only diagnostics (runtime, sandbox, permissions, GitHub, OAuth, public TLS) |
| `rcm runtime detect\|status\|use\|enable\|disable` | Detect, inspect, switch, enable, or disable coding runtimes |

For maintenance and lower-level commands (`rcm logs`, `rcm update`, `rcm uninstall`, `rcm workspace`, `rcm client`, `rcm model`, `rcm proxy`, `rcm dev`), run `rcm --help`.

## Platform Support

| Platform | Install Method | Service & Isolation | Notes |
| --- | --- | --- | --- |
| **Linux (`x86_64` / `arm64`)** | Official one-line release tarball (`install.sh`) | `systemd` + `bubblewrap` sandbox (production default) | Debian / Ubuntu recommended; distro dependency hints also cover Fedora, Arch, and Alpine |
| **Windows (WSL2)** | Linux one-line release tarball inside WSL2 | `systemd` + `bubblewrap` (with user namespaces enabled) | Recommended inside a Debian / Ubuntu WSL2 distro |
| **macOS** | Source build or experimental portable archive (CI validation pending) | Experimental `launchd` user agent + `--full-access` | Loopback by default; explicit fixed HTTPS opt-in (`--allow-public-macos`) for trusted single operator, no sandbox; native CI pending |
| **Docker Compose** | Build from source (`deploy/compose.yaml`) | Local development mode (Bearer token auth) | Intended for local dev verification; no `bubblewrap` isolation |
| **Android (Termux)** | Source installer (`bash scripts/install-termux.sh`) | Foreground `rcm serve` + explicit `--full-access` (experimental) | No kernel sandbox; trusted single operator only, device validation pending |
| **Windows (native)** | Source build or experimental portable archive (CI validation pending) | Git Bash preferred; foreground `rcm serve` | Experimental single-user OAuth (`--experimental-windows --full-access`); no sandbox, Windows ACL verification required; native validation pending |

## Documentation

Detailed guides and references live in `docs/`:

- [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) — Offline `--tarball`, `--non-interactive` automation, Docker, macOS `launchd`, Windows/WSL2, reverse proxies, upgrades, and rollback
- [`docs/RUNTIMES.md`](docs/RUNTIMES.md) — Multi-runtime architecture, per-endpoint tool catalogs, dynamic session mounting, and DSH bridge setup
- [`docs/SECURITY.md`](docs/SECURITY.md) — Threat model, control-plane isolation boundaries, and residual risks
- [`docs/MODELS.md`](docs/MODELS.md) — Optional Model Broker (`call_model`) deployment and key isolation
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — Control and execution planes, workspace lifecycle, and Git object handoff
- [`docs/TROUBLESHOOTING.md`](docs/TROUBLESHOOTING.md) — Install, sandbox, OAuth, TLS, and network diagnostics
- [`docs/REUSE-DECISION.md`](docs/REUSE-DECISION.md) — External coding harness evaluation and reuse decision log
- [`CONTRIBUTING.md`](CONTRIBUTING.md) · [`SECURITY.md`](SECURITY.md) · [`LICENSE`](LICENSE)

## Acknowledgments

The macOS / Windows native support and portable distribution design draws on the cross-platform process lifecycle, user-level startup and tunnel connectivity approaches of [ssesweb/chatgpt-local-control-mcp](https://github.com/ssesweb/chatgpt-local-control-mcp). RCM uses an independent implementation and retains its own OAuth, authorization and execution boundaries.
