# Remote Coding MCP

[中文](README.md) | [English](README.en.md)

**Let Gemini App write code, run tests, manage Git workspaces, and open pull requests on your own computer or server.**

Remote Coding MCP (RCM) is a self-hosted remote coding MCP server. You don't need to run another AI model locally, buy a server, or own a domain to get started. Configure a connection through a browser or CLI, then let Gemini App (or another compatible MCP client) use your development environment.

- **Connect:** Local WebUI, CLI wizard, OAuth 2.1, and multiple HTTPS tunnel providers.
- **Execute:** Persistent workspaces, file tools, shell jobs, GitHub collaboration, and Native / Pi / Codex / DSH tool layers.
- **Deploy:** Linux sandbox and long-running service; experimental native foreground connections on macOS, Windows, and Termux.

> See [GitHub Releases](https://github.com/shioochicqwq/remote-coding-mcp/releases) for prebuilt artifacts, platform support and release notes, or build from source below.

## Access and workspaces

Choose **Development** (default) or **Read only** per OAuth connection in Clients or with `rcm client access <client-id> read-only|development`. This controls MCP writes, independently of the execution sandbox or Full Access setting. Downgrading affects existing tokens immediately; a read-only grant must authorize again to gain write access.

Registered clients share workspaces by default. Set `WORKSPACE_SHARING=explicit` for individual grants. Use `workspace_manage` to rename, group, archive, restore or fast-forward a checkout. Archiving retains files and sessions; use `list_workspaces(include_archived=true)` to find archived entries. `workspace_status(compare_published=true)` distinguishes known remote status from unavailable counts.

Agents can start turns in accessible workspaces. `agent_list` also exposes accessible native bindings independently of recent task history. Native host session access and individual task control remain separately authorized.

## Getting Started

### 1. Install and build

Install Git, Node.js ≥ 20.19 (with npm), ripgrep, and your chosen tunnel program. For a first try, install cloudflared. Linux sandbox mode also needs bubblewrap at `/usr/bin/bwrap`.

In a regular-user terminal (Git Bash recommended on Windows):

```bash
git clone https://github.com/shioochicqwq/remote-coding-mcp.git
cd remote-coding-mcp
npm ci --ignore-scripts
npm run build
```

Dependency guides: [Node.js](https://nodejs.org/en/download), [ripgrep](https://github.com/BurntSushi/ripgrep#installation), and [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/). Debian / Ubuntu are recommended on Linux; Homebrew and winget are options on macOS and Windows respectively.

### 2. Start the WebUI (recommended)

```bash
# Linux
node bin/rcm.mjs ui

# macOS / Termux (explicit unsandboxed-execution opt-in)
node bin/rcm.mjs ui --allow-full-access

# Native Windows (experimental; non-elevated terminal)
node bin/rcm.mjs ui --experimental-windows --allow-full-access
```

Open the local URL displayed in your terminal and enter the one-time unlock code within five minutes. In the connection wizard:

1. Check dependencies and choose a temporary or stable tunnel.
2. Configure GitHub credentials, allowed repositories, and execution permissions. Run `gh auth login` beforehand (requires GitHub CLI), or launch the UI with `--github-token-file FILE` pointing to a private user-readable token file.
3. Review the plan, start the connection, and wait for HTTPS and OAuth preflight.
4. Retrieve the MCP URL, Client ID, and Client Secret. Add the remote MCP server in Gemini App and authorize it; the UI displays actual handshake milestones.

The WebUI also offers workspace, runtime, client, log, and diagnostic views. It shares the Quick Connect controller with the CLI. **The management UI listens locally and is never published by the MCP tunnel.**

For a headless host, use `ui --no-open --port 3102` and SSH local port forwarding to `127.0.0.1:3102`. Never publish the management port directly. Run `node bin/rcm.mjs ui --fixture` for a demo without starting a real connection.

### 3. Or use the CLI

If you prefer a terminal-only workflow:

```bash
node bin/rcm.mjs quick
```

Add `--full-access` on macOS / Termux; Windows also requires `--experimental-windows`. The CLI guides you through tunnel selection, repository authorization, credentials, and MCP pairing.

Gemini is the default client. Select another preset with `--client chatgpt`, `claude`, `codex`, or `cursor`; override the callback with `--redirect-uri URI` when required by the client. Keep the terminal running and press Ctrl+C to stop Quick Connect.

## Choose a Connection Method

| Method | Own domain needed? | Address | Use case |
| --- | --- | --- | --- |
| Automatic / Cloudflare Quick | No | Temporary | Try without an account |
| Tunnl.gg / localhost.run | No | Temporary | SSH tunnel alternatives |
| Tunnl.gg Stable / ngrok | No | Stable | Account-based everyday use |
| Tailscale Funnel | No | Stable | Signed-in device; CLI only |
| Cloudflare Named | Yes | Stable | Existing domain and named tunnel |
| Custom HTTPS | Provide HTTPS endpoint | Stable | Existing proxy or tunnel |

Run `node bin/rcm.mjs quick --list-providers` for platform support and dependency presence. Some providers require prior authorization or credentials. Launch the WebUI with `--ngrok-token-file`, `--ssh-key`, or `--credentials-file` for ngrok, Tunnl.gg Stable, or Cloudflare Named respectively. See the [deployment guide](docs/DEPLOYMENT.md#quick-connect-experimental).

Temporary addresses are suited to trials and may require re-pairing after restart. Stable addresses retain OAuth credentials when the origin, callback, repository and execution authorization conditions remain unchanged. Changes require explicit reauthorization. A stable address does not guarantee uptime.

## Long-Running Linux Deployment

For boot-time startup, persistent service operation, and Linux sandboxing, use the systemd installation instead of keeping a Quick Connect terminal open.

```bash
curl -fsSL https://raw.githubusercontent.com/shioochicqwq/remote-coding-mcp/main/scripts/install.sh | sudo bash
```

The installer verifies the release archive's SHA-256 checksum and defaults to the latest published GitHub Release. To package the newer source and install a local archive, follow the [deployment guide](docs/DEPLOYMENT.md#1-automated-install). The newer `rcm setup` offers a six-step wizard for environment checks, GitHub authorization, runtimes, HTTPS, OAuth registration, and handshake confirmation.

### Platform Support

| Platform | Installation / operation | Isolation |
| --- | --- | --- |
| Linux x86_64 / arm64 | One-command install, source, WebUI / Quick Connect | bubblewrap sandbox by default |
| Windows WSL2 | Linux installation | bubblewrap (user namespaces required) |
| macOS | Source or CI portable archive; Quick Connect, launchd user service | Explicit Full Access; no kernel sandbox |
| Native Windows | Source or CI ZIP; Quick Connect, `rcm serve` | Experimental Full Access; native ACL checks, non-elevated user |
| Android Termux | Clone the repository and run `bash scripts/install-termux.sh`; foreground CLI | Experimental Full Access |
| Docker Compose | Local development with `deploy/compose.yaml` | Bearer token development mode |

Native macOS / Windows CI and portable package builds have passed; live external tunnels and Windows standard-user OAuth pairing still require validation. Portable packages are CI artifacts, not official desktop releases yet. Termux still needs device validation.

## Delegate work to a local Agent

With DSH delegation enabled in the Linux sandbox, submit a coding task from the current ChatGPT or Gemini chat using `agent_submit`, check progress with `agent_status`, and continue the same local conversation with `agent_message`. To read the background of an existing DSH conversation first, the read-only `agent_history` tool returns human prompts and visible assistant text by native session ID without adopting or binding it, starting a turn, or changing its cwd, model, permissions, history or busy state. This is separate from `exec` and workspace `runtime_provider`. It is disabled by default and never publishes or deploys automatically. See [configuration, tools and examples](docs/AGENT-DELEGATION.md).

## Coding Tools and Runtimes

```text
Gemini App / MCP Client
          │  OAuth 2.1 + HTTPS
          ▼
  Remote Coding MCP
          │
  Native / Pi / Codex / DSH
          │
 Persistent Workspaces + GitHub
```

The runtime controls file I/O, search, editing, and command execution. Reasoning stays with the AI client. Quick Connect defaults to Native; long-running services can configure additional runtimes.

| Runtime | MCP endpoint | Tool layer | Isolation |
| --- | --- | --- | --- |
| **Native** | `/mcp/native` | Built-in tools; atomic batch edits, background jobs, file and image reading | Linux bubblewrap or explicit Full Access |
| **Pi** | `/mcp/pi` | Pi SDK tools, path constraints, scrubbed environment | development / Full Access |
| **Codex** | `/mcp/codex` | codex app-server command execution + RCM file tools | development / Full Access |
| **DSH** | `/mcp/dsh` | Private stdio bridge reusing DSH Pareto tools (experimental) | development / Full Access |

Supports the default `/mcp` route, runtime-specific endpoints, and session-level dynamic mounting via `open_workspace(runtime_provider="auto")`.

Native provides tools such as `open_workspace`, `list_workspaces`, `read`, `grep`, `write`, `batch_edit`, `exec`, `job_status`, `push_branch`, and GitHub issue, PR, and CI operations. Workspaces persist across sessions and use exclusive write leases when shared with authorized clients. See the [runtime guide](docs/RUNTIMES.md) for the full catalog.

## Security Boundaries

- The default Linux sandbox isolates workspaces from service credentials. Jobs run offline by default and may use `exec(network="dependencies")` for allowlisted package-registry access. Full Access supports the controlled dependency proxy too, but is not network isolation.
- GitHub credentials are managed by the control plane; repositories are scoped by an allowlist. The server-side Git broker refuses protected branch pushes and force-pushes by default. The OAuth registry stores secret hashes; credential files are protected by POSIX permissions or Windows ACLs.
- Full Access **is not a sandbox**: remote jobs have the running account's file, credential, and network permissions. Only authorize trusted clients, preferably on a dedicated account or device.

## Everyday Commands

For source builds, substitute `node bin/rcm.mjs` for `rcm`. Installed Linux system service management normally requires sudo, but `ui` and `quick` must run as a regular user.

| Command | Purpose |
| --- | --- |
| `rcm ui` | Start the local WebUI |
| `rcm quick` | CLI Quick Connect |
| `rcm setup` | Configure a long-running service |
| `rcm connect --check` | Read-only public endpoint and OAuth preflight |
| `rcm connect --client gemini` | Register, inspect, or rotate OAuth credentials for a configured service |
| `rcm status` / `rcm doctor` | Service status and diagnostics |
| `rcm runtime detect` / `rcm runtime status` | Detect runtimes and inspect their status |

Run `rcm --help` for configuration, workspace maintenance, updates, and uninstall commands.

## Documentation

- [Storage pressure: preflight, shared runtimes, safe cache reclamation and emergency recovery](docs/DISK-PRESSURE.md)

- [Deployment and upgrades](docs/DEPLOYMENT.md) · [Runtime tools](docs/RUNTIMES.md) · [Security model](docs/SECURITY.md)
- [Architecture](docs/ARCHITECTURE.md) · [Troubleshooting](docs/TROUBLESHOOTING.md)
- [Harness reuse decisions](docs/REUSE-DECISION.md) · [Contributing](CONTRIBUTING.md) · [Security reporting](SECURITY.md) · [MIT License](LICENSE)

## Acknowledgments

The macOS / Windows native support and portable distribution design draws on the cross-platform process lifecycle, user-level startup and tunnel connectivity approaches of [ssesweb/chatgpt-local-control-mcp](https://github.com/ssesweb/chatgpt-local-control-mcp). RCM uses an independent implementation and retains its own OAuth, authorization and execution boundaries.
