# Remote Coding MCP

[中文](README.md) | [English](README.en.md)

A self-hosted MCP server that gives an OAuth-capable AI client a persistent, isolated remote coding workspace and delivers the result through GitHub. Workspaces survive chat sessions and restarts; commands, file access, and local Git run inside a `bubblewrap` sandbox; clones and pushes are performed by a trusted server-side Git publisher, so the GitHub credential never enters the sandbox.

- **18 tools**: workspace lifecycle, bounded file I/O, shell execution with background jobs, and a GitHub control plane.
- **Clients**: Gemini custom apps / Connected Apps (first choice), Gemini Enterprise, and any MCP client that supports a confidential OAuth 2.1 client with PKCE.
- **Verified scope**: OAuth discovery, PKCE exchange, refresh and revocation, the 18 tools, `TextContent` output, static schemas, anonymous `401`, `GET /mcp` returning `405`, and the isolated workspace workflow end to end. A live Gemini app connection is not part of this release's automated tests — run one read-only tool call yourself before enabling writes.

> **It edits code and pushes branches.** Approving an OAuth client hands it that share of the configured GitHub write access.

## Quick start

Prerequisites: Linux with unprivileged user namespaces, `bubblewrap` ≥ 0.12, Node.js ≥ 20.19, Git ≥ 2.40, ripgrep, `curl`/`tar`/`sha256sum`, root access, and a hostname you can serve over HTTPS. You also need a GitHub token, from one of the sources below. No database is required.

Install a pinned release with one command (SHA256 verified, extracted to `/opt/remote-coding-mcp`):

```bash
curl -fsSL https://raw.githubusercontent.com/shioochicqwq/remote-coding-mcp/main/scripts/install.sh \
  | sudo bash -s -- --version 0.2.0
```

The installer then runs the interactive `rcm setup` wizard. If no terminal is available (for example in CI or without `/dev/tty`), it installs the release, prints the release path and the `rcm setup` command to run, and exits. A configured host can install unattended:

```bash
curl -fsSL https://raw.githubusercontent.com/shioochicqwq/remote-coding-mcp/main/scripts/install.sh \
  | sudo bash -s -- --version 0.2.0 --non-interactive \
      --port 3101 --public-url https://mcp.example.com --repos 'owner/repo' \
      --github-token-file /root/github-token
```

`--github-token-file` points at a `0600` file containing a single token line; without it, setup tries `<etc>/github-token`, then `GITHUB_TOKEN`, then `gh auth token`.

The wizard asks, in order, for the install prefix, configuration directory, state directory, loopback port, public HTTPS origin, allowed repositories, GitHub token file, whether to create an OAuth client in the same run, and whether to install and start the systemd unit:

```text
Install prefix [/opt/remote-coding-mcp]: /opt/remote-coding-mcp
Configuration directory [/etc/remote-coding-mcp]: /etc/remote-coding-mcp
State and workspace root [/var/lib/remote-coding-mcp-isolated]: /var/lib/remote-coding-mcp-isolated
Loopback port (>= 1024) [3101]: 3101
Public HTTPS origin: https://mcp.example.com
Allowed repositories (exact owner/repo, comma separated, or *) [*]: owner/repo
GitHub token file (empty: reuse existing token or "gh auth token"):
Create an OAuth client now (name, empty to skip) []: Gemini
Exact client redirect URI: https://gemini.google.com/oauth-redirect
Secret output file (absolute, empty for default): /root/gemini-client.json
Execution isolation: 1 = bubblewrap sandbox (recommended), 2 = full access (no sandbox) [1]: 1
Install and start the systemd service? [Y/n]: y
```

Afterwards `rcm` is linked at `/usr/local/bin/rcm` and the service is already running by default. Self-check:

```bash
sudo rcm status
sudo rcm doctor
curl -fsS https://mcp.example.com/healthz
```

If the wizard skipped the systemd install, no unit exists and `rcm` is not linked: re-run `sudo rcm setup` and choose to install. If it is installed but stopped, run `sudo rcm start` (a no-op when already running).

`/healthz` should report `deployment_profile: isolated`, `exec_backend: sandbox`, and `isolation: sandbox`. `rcm doctor` checks runtime versions, a live sandbox probe, configuration, permissions, systemd, the port, storage, the GitHub credential, the OAuth registry, the OAuth endpoints and public TLS; any `FAIL` makes it exit non-zero.

### Domain and HTTPS

The backend listens on loopback only. Two supported ingress shapes:

- **Existing reverse proxy**: proxy one hostname to `127.0.0.1:3101` with flushing enabled — see [`deploy/Caddyfile.example`](deploy/Caddyfile.example). Set `PUBLIC_BASE_URL` to that HTTPS origin.
- **No public IP**: use Cloudflare Tunnel; only outbound connectivity is needed:

  ```bash
  cloudflared tunnel login
  cloudflared tunnel create remote-coding-mcp
  cloudflared tunnel route dns remote-coding-mcp mcp.example.com
  ```

  Then set the tunnel id, hostname, and `service: http://127.0.0.1:3101` in [`deploy/cloudflared.example.yml`](deploy/cloudflared.example.yml) and install it as a service. TLS terminates at Cloudflare's edge; keep `PUBLIC_BASE_URL=https://mcp.example.com`.

Do not put Cloudflare Access or a browser challenge in front of `/mcp` or the OAuth endpoints — MCP clients are not browsers. See [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) for the full procedure.

## Connect an AI client

Using a Gemini custom app / Connected App:

1. Create the app in Gemini and set the MCP server URL to `https://mcp.example.com/mcp`.
2. Gemini shows the exact callback URL (of the form `https://oauth-redirect.googleusercontent.com/r/<project>`; use whatever the page displays).
3. Register the client on the server, passing the callback as a positional argument:

   ```bash
   sudo rcm client create "Gemini" \
     "https://oauth-redirect.googleusercontent.com/r/<project>" \
     --out /root/gemini-client.json
   ```

   The command prints the client ID and client secret once and writes them to a `0600` file; the registry stores only a hash of the secret. `sudo rcm client list` later shows the ID, name, and callback, never the secret.

4. Put the Client ID and Client Secret into Gemini's manual/advanced OAuth settings, with the MCP URL from step 1.
5. The first connection runs the OAuth flow. After approval, call `list_workspaces` once to prove the link before letting the model write files or push.

Where each value goes: the **MCP URL** goes into the client; the **OAuth Client ID / Secret** go into the client's OAuth settings; the **callback URL** is registered on the server only and must match the client's value exactly. The callback may be any exact HTTPS URL, or HTTP loopback with an explicit port. The legacy dynamic-registration mode (`OAUTH_REDIRECT_URI` + owner password) still works for experiments but is not the recommended shape.

## Tools

**Workspace** — `open_workspace`, `list_workspaces`, `workspace_status`

**Runtime** — `read`, `grep`, `write`, `batch_edit`, `exec`, `job_status`

**Publish** — `push_branch`

**GitHub API** — `github_list_repos`, `github_list_issues`, `github_get_issue`, `github_create_issue`, `github_comment_issue`, `github_list_prs`, `github_create_pr`, `github_ci_status`

The runtime tools do the daily work: `grep` to locate, `read` to inspect, `batch_edit` for exact replacements, `write` for new files, `exec` to run tests, `job_status` to collect output.

Minimal workflow:

```
list_workspaces → open_workspace → grep/read → batch_edit → exec("npm test") → job_status → push_branch → github_create_pr
```

All responses are MCP `TextContent`. Schemas are static and flat, with explicit `annotations`.

Administrators can opt in to [`call_model`](docs/MODELS.md) so write-enabled OAuth clients can ask DeepSeek V4.1 Flash or CPA GPT 6.2 Sol from workspaces they own. This does not replace the coding harness or upload files automatically. Only the separate model broker gets the upstream keys.

## Runtime contracts

| Tool | Continuation |
|---|---|
| `read` | `next_offset_line` + `next_offset_byte` → `offset_line` + `offset_byte`. The byte offset is within the first requested UTF-8 line. |
| `grep` | `next_offset_matches` → `offset_matches` with the same query on an unchanged checkout. `literal=true` matches a fixed string; otherwise the pattern is a ripgrep regex. |
| `batch_edit` | Exact literal replacements, up to 32 per call and 4 MiB per file. Any failure writes nothing and reports `error_code` / `edit_number`. |
| `write` | Creates files; replacing requires `overwrite=true`. |
| `exec` / `job_status` | `sync_wait_ms` controls the first wait; `max_output_bytes` bounds a page. Poll with `cursor=next_cursor`. `has_more` means retained output is unread; `output_capped` means bytes past the 2 MiB job log were discarded. |

`exec` takes two more optional parameters: `cwd` (a relative subdirectory inside the workspace; it must already exist, and absolute paths, `..`, and symlink escapes are rejected) and `network` (default `off`; `dependencies` is opt-in per call and allows package registry hosts only — see Security and limits).

## Daily management

```bash
sudo rcm status                 # version, unit state, listen address, isolation mode, storage
sudo rcm start                  # systemctl start, then wait for /healthz
sudo rcm stop                   # stop the unit
sudo rcm restart                # restart, then wait for /healthz
sudo rcm logs --lines 200       # last N journald lines (default 100)
sudo rcm doctor                 # read-only checks; non-zero exit on FAIL
sudo rcm update                 # download the latest release, verify SHA256, swap, restart, roll back on failure
sudo rcm update --version 0.2.0 # pin a version
sudo rcm uninstall              # stop and remove the unit and releases, keep data and credentials
sudo rcm uninstall --purge --yes  # also delete data and credentials
```

Clients and workspaces:

```bash
sudo rcm client list
sudo rcm client revoke <client-id>
sudo rcm workspace list
sudo rcm workspace clean --yes
```

`rcm update` only replaces `<prefix>/releases/<version>` and swaps `isolated-current`; data, workspaces, and the mode recorded in `isolated.env` are untouched. `rcm workspace clean` prints a preview and then deletes checkouts: a dirty tree needs `--force`, records whose checkout is already gone need `--all`, and any path outside `WORKSPACE_DIR` is always refused. Workspaces with running jobs are refused even with `--force`.

For safer cleanup and sync, use the server-side lifecycle command (also preview-only by default; `--yes` applies; workspaces with running jobs, uncommitted changes, or unpublished commits are excluded). It reads `DATA_DIR`/`WORKSPACE_DIR` from the process environment, not from `isolated.env`; run it as the service user so state-file ownership is preserved:

```bash
sudo -u remote-coding-mcp env \
  DATA_DIR=/var/lib/remote-coding-mcp-isolated/control \
  WORKSPACE_DIR=/var/lib/remote-coding-mcp-isolated/workspaces \
  node /opt/remote-coding-mcp/isolated-current/dist/src/index.js workspace clean --yes
```

The same entry point also has `workspace list`, `workspace purge <workspace-id> --yes`, `workspace sync <workspace-id>`, and `workspace prune-logs --yes`.

## Security and limits

- **GitHub credential risk**: the control plane holds a GitHub token that can push to task branches and read or write issues and pull requests within `ALLOWED_REPOS`. Every approved client inherits that access. Use a least-privilege token and revoke clients you no longer use. The credential arrives as a systemd credential and never reaches the sandbox, `.git/config`, or a tool response.
- **Network**: the sandbox has no network by default. `exec` with `network: 'dependencies'` is opt-in per call and only reaches the default npm/Yarn and PyPI package registry hosts through a controlled proxy; it never allows GitHub, the general internet, or the host network, and the sandbox network namespace stays unshared. npm is verified; the PyPI hosts are allowlisted but pip is untested.
- **Full access mode (dangerous, not the default)**: `sudo rcm setup --full-access` disables `bubblewrap`, so commands, file tools, and worker-side Git all run as the service user with host network access. OAuth, per-client workspace ownership, and the trusted Git publisher remain, but kernel-level isolation is gone. It requires explicit confirmation, `rcm doctor` reports it as `WARN` and never as a pass, and `sudo rcm setup --sandboxed` restores isolation.
- **Platform**: Linux only. Windows and macOS hosts are not supported for isolated mode; Docker Compose is experimental; the legacy `podman` backend is not an isolation mechanism for this server.
- **Scale**: Git object handoff is capped at 32 MiB and 100,000 objects; very large repositories need a pre-seeded baseline, which is not implemented.
- **Resources**: up to 2 concurrent jobs, a 30-minute job ceiling, and a 2 MiB retained log per job.

See [`docs/SECURITY.md`](docs/SECURITY.md) and [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for details.

## More documentation

- [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) — manual install, systemd, Caddy, Cloudflare Tunnel, storage and permissions, upgrade and rollback, uninstall, full access mode
- [`docs/TROUBLESHOOTING.md`](docs/TROUBLESHOOTING.md) — install failures, sandbox, OAuth callbacks, ports, TLS, MCP compatibility, disk and dependencies
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — control and execution planes, workspace layout, job lifecycle, Git object handoff, OAuth principals, where limits live
- [`docs/SECURITY.md`](docs/SECURITY.md) — security review and residual risks
- [`CONTRIBUTING.md`](CONTRIBUTING.md) — local development, the `rcm` dev workflow, tests
- [`SECURITY.md`](SECURITY.md) — vulnerability reporting
- [`LICENSE`](LICENSE) — MIT

Development and tests:

```bash
npm ci
npm run build
npm test                 # unit + integration; live sandbox and dependency-network tests need RCM_TEST_BWRAP=1
npm run verify:mcp       # HTTP and MCP protocol compatibility check
```
