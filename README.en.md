# Remote Coding MCP

[中文](README.md) | [English](README.en.md)

**Give Gemini a coding environment on your own machine or server.**

Remote Coding MCP (RCM) is a self-hosted remote coding MCP server that provides Gemini App (or other MCP-compatible AI clients) with persistent workspaces, file inspection and editing, command execution, and GitHub collaboration. You can use the built-in **Native** runtime (with Linux `bubblewrap` sandboxing) or reuse the tool layer of **Pi**, **Codex**, or **DSH**.

```text
Gemini App (or other MCP client)
                │
                ▼
        Remote Coding MCP
                │
     Native / Pi / Codex / DSH
                │
       Workspace + GitHub
```

## Quick Start

On a Linux host (Debian/Ubuntu recommended, x86-64 / arm64), run the one-line installer:

```bash
curl -fsSL https://raw.githubusercontent.com/shioochicqwq/remote-coding-mcp/main/scripts/install.sh | sudo bash
```

The script defaults to the latest stable [GitHub Release](https://github.com/shioochicqwq/remote-coding-mcp/releases); it does not build the service from `main`. The wizard and `rcm connect` below require a release archive containing those features. If none has been published yet, follow the [deployment guide](docs/DEPLOYMENT.md) to build and install an offline archive.

The installer checks prerequisites (Git, ripgrep, Node.js ≥ `20.19.0`, `bubblewrap`), verifies the release archive with SHA-256, and launches the packaged `rcm setup`. The new interactive wizard covers:

1. Environment and sandbox check
2. GitHub credential and allowed repositories (`ALLOWED_REPOS`)
3. Coding runtime (`native` by default) and isolation mode
4. Public HTTPS endpoint (Caddy, Cloudflare Tunnel, or existing reverse proxy) and live reachability check
5. Gemini OAuth client registration and `systemd` service startup

If you skipped the connection step during setup, run `rcm connect` at any time to register or reuse the Gemini OAuth client and display your connection details (pass `--verify` to also probe the public HTTPS endpoint):

```bash
sudo rcm connect
```

### Add the MCP server in Gemini App

`sudo rcm connect` prints your connection parameters and writes the private secret to a `0600` file (under `/etc/remote-coding-mcp/client-secrets/` by default):

1. Open Gemini App's custom MCP / Connected Apps settings and choose to add a custom MCP server.
2. Enter the **MCP URL** (for example `https://mcp.example.com/mcp`, or an enabled per-runtime endpoint such as `/mcp/native`).
3. Enter the **Client ID** and **Client Secret** from the server's `0600` secret file in the OAuth settings.
   - Use the exact callback URI displayed by Gemini. On first registration use `sudo rcm connect --redirect-uri '<displayed-callback-uri>'`; to change an existing registration use `sudo rcm connect --rotate --redirect-uri '<displayed-callback-uri>'`. Rotation requires reauthorization but preserves the Client ID and existing workspace ownership.
4. Save and complete the browser OAuth approval flow.

### Your first message to Gemini

Start with a read-only check to verify the end-to-end connection:

> Inspect `owner/repo`, open a workspace, run the test suite, and summarize the current test results.

Once verified, continue in the same workspace to fix an issue and open a PR:

> Diagnose the failing test, apply the fix, re-run the test suite to confirm everything passes, then commit your changes, push the task branch, and open a Pull Request against `main`.

> For other installation methods (macOS `launchd`, Windows / WSL2, Docker Compose, offline `--tarball` installs, `--no-setup`, and `--non-interactive` unattended setups), see [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md).

## Usage Examples

Send natural-language requests directly in Gemini App — no manual MCP JSON required. Four core workflows:

1. **Explore a repository**
   > Open `owner/repo`, map out the modules under `src/`, and show me where configuration loading and OAuth authentication are implemented.
2. **Edit code and run tests**
   > In the current workspace, fix config validation so empty strings are rejected, add unit tests, and run `npm test` to verify.
3. **Resume an existing persistent workspace**
   > List my existing workspaces, return to the auth-refactor workspace from earlier, check `git status` and recent commits, and finish the remaining changes.
4. **Commit changes and open a PR**
   > Review `git diff` in the workspace, commit the changes to the task branch, push to GitHub, and open a Pull Request against `main` with a summary and test results.

> All file operations and shell commands execute on the host running RCM, bounded by `ALLOWED_REPOS`, task-branch rules, and the active isolation mode.

## Coding Runtimes

A **Coding Runtime** in RCM is the **tool and execution layer** (file I/O, search, editing, and shell execution) — **not model selection**. Reasoning is always driven by the model you use in Gemini App; if you want an optional tool to query an external model from a workspace, enable the separate Model Broker ([`call_model`](docs/MODELS.md)).

### Overview

| Runtime | Endpoint | Role & Tool Source | Default | Isolation Support |
| --- | --- | --- | --- | --- |
| **Native** | `/mcp/native` | Built-in RCM tool layer with zero external harness dependencies, atomic batch edits, and async jobs | Built-in default | `development`, `preview`, `isolated` (`bubblewrap` sandbox or explicit `full-access`) |
| **Pi** | `/mcp/pi` | Reuses the Pi SDK (`@earendil-works/pi-coding-agent` / `@mariozechner/pi-coding-agent`) tool layer | Optional | `development` or explicit `full-access` only (`isolated + sandbox` rejected) |
| **Codex** | `/mcp/codex` | Reuses `codex app-server` for shell jobs, supplemented with RCM's built-in file tools | Optional | `development` or explicit `full-access` only (`isolated + sandbox` rejected) |
| **DSH** | `/mcp/dsh` | Reuses DSH Pareto coding tools over a private stdio bridge (escalation and background fields stripped) | Experimental optional | `development` (local) or explicit `full-access` only (`sandbox` / `podman` rejected) |

> Connecting to `/mcp` (or `/mcp/v1`) serves the server's default `RUNTIME_PROVIDER`. Passing `runtime_provider="auto"` to `open_workspace` assigns the least-loaded enabled runtime and dynamically mounts its unprefixed tool catalog onto the current MCP session.

### Shared Control-Plane Tools (Available on All Runtimes)

All 4 runtimes share the same **12** workspace and GitHub control-plane tools provided by **RCM**:

- **Workspace management (3)**: `open_workspace` (clone an authorized repo onto a dedicated persistent task branch), `list_workspaces` (list resumable workspaces), `workspace_status` (inspect branch, HEAD, ahead/behind, dirty status, and recent commits)
- **Controlled publish & GitHub API (9)**: `push_branch` (push task-branch commits with server-managed credentials; refuses protected branches and force-pushes), `github_list_repos`, `github_list_issues`, `github_get_issue`, `github_create_issue`, `github_comment_issue`, `github_list_prs`, `github_create_pr`, `github_ci_status`
- **Optional extension (1, disabled by default)**: `call_model` (exposed only when an administrator configures the Model Broker for write-enabled OAuth 2.1 clients; see [`docs/MODELS.md`](docs/MODELS.md))

### Coding Tools Exposed per Runtime

Each endpoint exposes **only one active runtime's unprefixed coding toolset** alongside the 12 shared tools above:

- **Native (`/mcp/native`, 6 coding tools, all built into RCM)**
  - `read`: Read numbered UTF-8 lines, chunked `base64`, or images (with `ALLOW_IMAGE_CONTENT=1`) using pagination cursors
  - `grep`: Search workspace text with `ripgrep` (regex or literal) with match pagination
  - `batch_edit`: Atomic multi-edit literal replacements on one UTF-8 file (up to 32 edits per call, 4 MiB file cap; writes nothing if any edit fails)
  - `write`: Create a UTF-8 file (`overwrite=true` required to replace existing files)
  - `exec`: Run a shell command in the workspace (or relative `cwd`); offline by default, optional per-call `network="dependencies"` allowlisted package-registry proxy in `isolated + sandbox`, optional `stdin_open`
  - `job_status`: Poll background job output by byte cursor, write/close stdin, or cancel a running job
- **Pi (`/mcp/pi`, 7 coding tools, all provided by Pi SDK with RCM path jailing and scrubbed env)**
  - `read`, `edit`, `write`, `bash`, `grep`, `find`, `ls`
  - Does not expose RCM's `batch_edit`, `exec`, or `job_status`.
  - Prerequisites: `@earendil-works/pi-coding-agent` requires Node.js ≥ `22.19.0` and an administrator-set absolute `PI_INSTALL_PATH`; supports `RUNTIME_TOOL_MODE=native` only.
- **Codex (`/mcp/codex`, 2 provided by Codex harness + 4 supplemented by RCM)**
  - **Provided by Codex harness (2)**: `exec_command` (runs commands via `codex app-server` holding RCM's workspace write lease with bounded 2 MiB logs), `write_stdin` (poll output by cursor, write/close stdin, or terminate a running job)
  - **Supplemented by RCM (4)**: `read`, `grep`, `batch_edit`, `write` (RCM native file tools, since `codex-cli` has no standalone model-free `apply_patch`)
  - Does not expose RCM's `exec` or `job_status`.
  - Prerequisites: Requires an administrator-set absolute `CODEX_INSTALL_PATH`; supports `RUNTIME_TOOL_MODE=native` only.
- **DSH (`/mcp/dsh`, 5 coding tools, all provided by the DSH bridge)**
  - `read`, `write`, `edit`, `batch_edit` (Pareto batch edit), `bash` (foreground commands only; `sandbox_permissions`, `justification`, and `run_in_background` are stripped)
  - Does not expose RCM's built-in coding tools.
  - Prerequisites: Requires the reviewed `@deepseek-ai/dsh`, `dsh-preset-pareto`, and `deploy/dsh-coding-bridge/launch` (`DSH_INSTALL_PATH` / `DSH_CLI_PATH` / `DSH_PARETO_PATH`) plus a Linux Node runtime with `process.execve` (Node 24 recommended); supports `RUNTIME_TOOL_MODE=native` only.

### Runtime Management Commands

```bash
rcm runtime detect                          # Read-only probe of installed harnesses (never reads model credentials)
rcm runtime status                          # Show default and enabled runtimes, paths, and isolation compatibility
sudo rcm runtime enable pi --full-access    # Probe and enable an external runtime (requires explicit full-access)
sudo rcm runtime use pi                     # Switch the default runtime (run "sudo rcm restart" to apply)
sudo rcm runtime disable pi --restart       # Disable a non-default runtime and restart the service
```

For multi-runtime architecture, per-session dynamic mounting, and DSH bridge setup, see [`docs/RUNTIMES.md`](docs/RUNTIMES.md).

## CLI

Common day-to-day commands:

| Command | Purpose |
| --- | --- |
| `sudo rcm setup` | Interactive 5-step setup wizard (or `--non-interactive` with flags) |
| `sudo rcm connect` | Register or reuse the Gemini OAuth client and print connection details (`--runtime`, `--rotate`, `--verify`) |
| `sudo rcm status` | Concise overview of service, endpoint, GitHub, runtime, Gemini connection, and workspaces |
| `sudo rcm doctor [--json]` | Read-only diagnostics (runtime, sandbox, config, permissions, GitHub, OAuth, public TLS); exits non-zero on `FAIL` |
| `sudo rcm config [section]` | Lightweight interactive editor for individual settings (`github`, `repos`, `endpoint`, `runtime`, `gemini`, `advanced`) |
| `rcm runtime detect\|status\|use\|enable\|disable` | Detect, inspect, switch, enable, or disable coding runtimes |
| `sudo rcm logs [--lines N]` | Show the last N service log entries |
| `sudo rcm update [--version V]` | Verified release update with automatic rollback on failure |
| `sudo rcm uninstall [--purge]` | Remove unit and releases (keeps data and credentials unless `--purge` is passed) |

For lower-level commands (`rcm client`, `rcm workspace`, `rcm model`, `rcm proxy`, `rcm dev`, `rcm start|stop|restart`, `rcm version`), run `rcm --help` or see [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md).

## Security

- **Repository authorization**: Access is strictly scoped to `ALLOWED_REPOS`. Every approved OAuth client inherits that share of GitHub write access, so use a least-privilege token and revoke unused clients promptly.
- **GitBroker credential custody**: The GitHub token is loaded by the trusted control plane as a `systemd` credential and never enters the sandbox, `.git/config`, or tool output. Server-side Git publishing validates pack objects, refuses protected branches (`main`/`master`), and never force-pushes.
- **Linux `bubblewrap` sandbox & external runtime boundaries**: In the default `isolated + sandbox` mode, Native file tools and `exec` run inside an offline `bubblewrap` sandbox (with optional per-call `network="dependencies"` reaching only allowlisted package registries). Enabling external runtimes (Pi, Codex, DSH) currently requires explicit `full-access` (`EXEC_BACKEND=local` + `ALLOW_UNSANDBOXED_EXEC=1`), which disables kernel sandboxing and should only be used on a trusted single-operator host.

See [`docs/SECURITY.md`](docs/SECURITY.md) for the full threat model and residual risks.

## Documentation

- [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) — Platform installs (Linux, macOS, Windows/WSL2, Docker), offline/unattended setup, reverse proxies, upgrades, rollback, and workspace maintenance
- [`docs/RUNTIMES.md`](docs/RUNTIMES.md) — Multi-runtime architecture, per-endpoint tool catalogs, dynamic session mounting, and DSH bridge setup
- [`docs/SECURITY.md`](docs/SECURITY.md) — Security review, isolation boundaries, and residual risks
- [`docs/MODELS.md`](docs/MODELS.md) — Optional Model Broker (`call_model`) setup, key isolation, and limits
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — Control and execution planes, workspace layout, job lifecycle, and Git object handoff
- [`docs/TROUBLESHOOTING.md`](docs/TROUBLESHOOTING.md) — Install failures, `bubblewrap` sandbox, OAuth, TLS, ports, and dependency-network diagnostics
- [`docs/REUSE-DECISION.md`](docs/REUSE-DECISION.md) — External coding harness reuse evaluation and decision log
- [`CONTRIBUTING.md`](CONTRIBUTING.md) · [`SECURITY.md`](SECURITY.md) · [`LICENSE`](LICENSE)
