# Remote Coding MCP

[中文](README.md) | [English](README.en.md)

A self-hosted [Model Context Protocol](https://modelcontextprotocol.io) server that gives an AI client — Gemini custom apps / Connected Apps, Gemini Enterprise, or any MCP client with OAuth — a **persistent remote coding workspace** backed by GitHub.

You talk to the model; the model reads, edits, tests, and publishes through this server. Workspaces survive chat sessions and server restarts.

- **18 tools**: workspace lifecycle, bounded file I/O, shell execution with background jobs, and a GitHub control plane.
- **Isolated execution**: commands, file operations, and workspace Git run in a `bubblewrap` sandbox with a private network namespace, no GitHub credentials, and only the selected checkout mounted.
- **Credentialed Git is separated**: clones and pushes are performed by a trusted Git broker that never trusts worker-writable Git metadata, and only a server-assigned task branch can be fast-forwarded.
- **Bring your own OAuth client**: an operator provisions a client ID/secret on the server; the production profile exposes no public registration endpoint.

> **This server can modify code and push branches.** Approving an OAuth client is equivalent to handing over the GitHub permissions of the configured credential. Read [Security model](#security-model) before exposing it.

## Security model

| Boundary | Behavior |
|---|---|
| Transport | Loopback HTTP only; HTTPS terminates in a reverse proxy or a Cloudflare Tunnel, with a hostname-specific certificate. |
| Authentication | OAuth 2.1 authorization code + PKCE (`S256`) with confidential clients (`client_secret_basic` or `client_secret_post`). One-time owner approval in legacy mode, or a pre-provisioned client registry in production. |
| Authorization subject | The OAuth client registration is the principal. Workspaces and jobs are visible only to the client that created them. |
| Execution | `bubblewrap` user/PID/IPC/UTS/cgroup namespaces, no network, read-only system runtime, sized `/tmp` and `/dev/shm`, `no-new-privileges`, capability drop, file-descriptor and core limits. |
| Git | The worker exports bounded object packs; the trusted broker imports and validates them with its own clean Git configuration, then pushes a captured commit to exactly one assigned branch. No force-push, no protected branches, no tags, no submodules. |
| Secrets | The GitHub credential arrives as a systemd credential and is used only by the control plane and the broker's single credentialed transport child. It never reaches the sandbox or `.git/config`. OAuth client secrets are stored as SHA-256 hashes. |
| Blast radius | An approved client with `mcp:write` can run arbitrary commands inside the workspace, edit its files, and push to the assigned branch, within the limits below. It cannot reach the host network from the sandbox or read control-plane state. |

A Google/Gemini redirect URI allowlist and PKCE prove properties of the OAuth flow, not the identity of the process holding a bearer token. Keep tokens secret and revoke clients you no longer use.

## Tools

**Workspace** — `open_workspace`, `list_workspaces`, `workspace_status`

**Runtime** — `read`, `grep`, `write`, `batch_edit`, `exec`, `job_status`

**Publish** — `push_branch`

**GitHub API** — `github_list_repos`, `github_list_issues`, `github_get_issue`, `github_create_issue`, `github_comment_issue`, `github_list_prs`, `github_create_pr`, `github_ci_status`

All responses are MCP `TextContent`. Schemas are static and flat, with explicit `annotations`. `read` and `grep` return resumable cursors; `exec` and `job_status` separate job state from paginated output.

## Requirements

- Linux host with unprivileged user namespaces enabled and `bubblewrap` ≥0.12.
- Node.js ≥20.19, Git ≥2.40, ripgrep.
- A dedicated unprivileged service user and a separately sized filesystem for workspace data.
- A reverse proxy or Cloudflare Tunnel for HTTPS. No external database is required.

## Local development

```bash
npm ci
npm run build
npm test                 # 22 tests; live sandbox tests need RCM_TEST_BWRAP=1
npm run verify:mcp       # HTTP + MCP protocol compatibility check
```

```bash
cp .env.example .env
set -a && source .env && set +a
npm start                # http://127.0.0.1:3100/mcp
```

`DEPLOYMENT_PROFILE=development` runs tools without the sandbox and is for a trusted local machine only. Never expose it through a proxy.

## OAuth clients

Production uses a client registry directory that the service can read but not write:

```bash
node dist/src/index.js oauth-client create /etc/remote-coding-mcp/clients \
  "Gemini" "https://oauth-redirect.googleusercontent.com/r/<your-project>" \
  /root/credential-out/gemini.json

node dist/src/index.js oauth-client list /etc/remote-coding-mcp/clients
node dist/src/index.js oauth-client revoke /etc/remote-coding-mcp/clients <client-id>
```

The command writes the client secret once to a private file (mode `0600`); the registry stores only its hash. Enter the ID and secret in the client's manual/advanced OAuth settings. Any client that supports confidential authorization-code OAuth with PKCE works; the callback may be any exact HTTPS URL you control.

With `OAUTH_CLIENT_REGISTRY` set, OAuth metadata omits `registration_endpoint`, `/oauth/register` returns 404, and the consent form is not used. Legacy DCR mode (`OAUTH_REDIRECT_URI` + owner password) remains available for experimentation; it is not the recommended production shape.

## Deployment

See [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) for the full runbook. In short:

1. Build a root-owned, versioned release and a verified Node runtime.
2. Create the service user, the bounded data volume, and the client registry.
3. Install `deploy/remote-coding-mcp-isolated.service` with a root-only environment file and systemd credentials.
4. Publish a hostname-specific HTTPS route (`deploy/Caddyfile.example`), or use Cloudflare Tunnel when there is no public IP (`deploy/cloudflared.example.yml`).
5. Verify discovery, anonymous `401`, OAuth approval, and one tool call end to end.

The unit fails closed if the workspace volume or the sandbox launcher is unavailable.

### No public IP: Cloudflare Tunnel

Only outbound connectivity is required — no port forwarding, public address, or certificate:

```bash
cloudflared tunnel login
cloudflared tunnel create remote-coding-mcp
cloudflared tunnel route dns remote-coding-mcp mcp.example.com
```

Then set the tunnel id, hostname, and `service: http://127.0.0.1:3101` in `deploy/cloudflared.example.yml` and install it as a service. TLS terminates at Cloudflare's edge; keep `PUBLIC_BASE_URL=https://mcp.example.com`.

- Keep the backend on loopback. Cloudflare supplies the client address as `CF-Connecting-IP`, which this server honors when the peer is loopback.
- **Do not enable Cloudflare Access** in front of `/mcp` or the OAuth endpoints; MCP clients are not browsers.
- Proxied requests are capped at 100 seconds. Use `exec` + `job_status` for long work instead of blocking one call.
- A tunnel removes the need for the certificate renewal timer.

## Runtime contracts

Copy the cursors rather than guessing offsets.

| Tool | Continuation |
|---|---|
| `read` | `next_offset_line` + `next_offset_byte` → `offset_line` + `offset_byte`. The byte offset is within the first requested UTF-8 line. |
| `grep` | `next_offset_matches` → `offset_matches` with the same query on an unchanged checkout. `literal=true` matches a fixed string; otherwise the pattern is a ripgrep regex. |
| `batch_edit` | Exact literal replacements, up to 32 per call and 4 MiB per file. Any failure writes nothing and reports `error_code` / `edit_number`. |
| `write` | Creates files; replacing requires `overwrite=true`. |
| `exec` / `job_status` | `sync_wait_ms` controls the first wait; `max_output_bytes` bounds a page. Poll with `cursor=next_cursor`. `has_more` means retained output is unread; `output_capped` means bytes past the 2 MiB job log were discarded. |

## Limits and non-goals

- The sandbox has **no network**. Install dependencies during image/release provisioning, not from a tool call.
- Git object handoff is capped at 32 MiB and 100,000 objects; very large repositories need a pre-seeded baseline, which is not implemented.
- Shell state does not persist between `exec` calls; each call is a fresh process.
- `push_branch` publishes committed work only, to the assigned `task/<workspace_id>[/<slug>]` branch, with fast-forward semantics.
- Up to 2 concurrent jobs, 30-minute job ceiling, 2 MiB retained log per job.
- The legacy `podman` backend is not a supported isolation mechanism for this server.
- Windows and macOS hosts are not supported for isolated mode.

## Verification status

Tested on Linux with Node 24.22.3 and bubblewrap 0.12: 22 automated tests (including a live sandbox coding round-trip and a local Git broker), the HTTP/MCP compatibility check, and a Chromium check of the consent form's cross-origin redirect. CI runs two jobs on `ubuntu-24.04`: the normal suite and `RCM_TEST_BWRAP=1`.

Not covered by the test suite: a real public deployment, a live Gemini/custom-app connection against Google's production flow, writes to a real GitHub remote, and very large repositories.

See [`docs/SECURITY.md`](docs/SECURITY.md) for the review that drove this design and the residual risks. [`docs/REUSE-DECISION.md`](docs/REUSE-DECISION.md) records reused prior art.

## Security reporting

Please report vulnerabilities privately via GitHub Security Advisories rather than a public issue. See [`SECURITY.md`](SECURITY.md).

## License

MIT. See [`LICENSE`](LICENSE).
