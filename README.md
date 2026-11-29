# Remote Coding MCP v0.1

Persistent remote coding backend for **Gemini App / Tasks** combining **GitHub REST API** (control plane) with **isolated, persistent local Git workspaces** (execution plane) and the lean tool surface reused from `dsh-preset-pareto` (`v0.2.1`, `3f5e21d6`).

## 1. Architecture & Tool Surface

- **Protocol**: Official `@modelcontextprotocol/sdk@1.32.2` Streamable HTTP (`POST /mcp` and `/mcp/v1`; `GET` returns `405 Method Not Allowed`). All tool responses use `TextContent` (never `EmbeddedResource` or `structuredContent`), with static flat schemas and explicit MCP `annotations`.
- **Auth**: Built-in OAuth 2.1 + PKCE (`S256`) + RFC 7591 Dynamic Client Registration (`/oauth/register`) + Discovery (`/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource`) + Persistent Linking (non-rotating `refresh_token`) + `/oauth/revoke`.
- **Persistence**: Workspaces live under `<DATA_DIR>/workspaces/<workspace_id>/checkout` with durable metadata in `<DATA_DIR>/state/`. Closing Gemini chats or restarting the server preserves uncommitted edits; orphaned running jobs are marked `interrupted` on restart.
- **Credential Isolation**: `GITHUB_TOKEN` stays strictly in the control plane (`GitHubClient` and ephemeral `GIT_ASKPASS` deleted immediately after `clone`/`push`, with `-c core.hooksPath=/dev/null`). It is never written to `.git/config` and is stripped from `exec` environments.

### Registered Tools (16)

- **Workspaces**: `open_workspace`, `list_workspaces`, `workspace_status`
- **Local Pareto Toolset**: `read` (line-numbered, byte/line-bounded with continuation), `grep` (`rg` with pure-Node fallback), `batch_edit` (atomic ordered `edits[]` from `dsh-preset-pareto`), `write`, `exec` (sync-wait then background `job_id`), `job_status` (incremental byte cursor + `cancel=true`)
- **GitHub Control Plane**: `push_branch` (blocks `main`/`master` & force-push by default), `github_list_repos`, `github_list_issues`, `github_get_issue`, `github_create_issue`, `github_comment_issue`, `github_list_prs`, `github_create_pr`, `github_ci_status`

## 2. Quick Start (Local)

```bash
npm ci
npm run build
npm test
npm run verify:mcp
```

Copy `.env.example` to `.env`, set `ALLOWED_REPOS`, `GITHUB_TOKEN` (fine-grained PAT scoped only to allowed repos), `PUBLIC_BASE_URL`, and `OAUTH_ADMIN_PASSWORD`, then run:

```bash
set -a && source .env && set +a
npm start
```

## 3. Debian VPS Deployment (`dev-sg`)

1. Create a dedicated system user and data directory (isolated from other services such as SchoolFree):
   ```bash
   sudo useradd -r -m -s /usr/sbin/nologin remote-coding-mcp
   sudo mkdir -p /var/lib/remote-coding-mcp /etc/remote-coding-mcp
   sudo chown -R remote-coding-mcp:remote-coding-mcp /var/lib/remote-coding-mcp
   ```
2. Install into `/opt/remote-coding-mcp`, copy `.env.example` to `/etc/remote-coding-mcp/env` (`chmod 600`), and install `deploy/remote-coding-mcp.service` (or run rootless Podman via `deploy/compose.yaml`).
3. For command-level container isolation on the VPS, set `EXEC_BACKEND=podman` and install rootless `podman`.
4. Add a dedicated DNS record (e.g., `mcp.<domain>`) and configure Caddy using `deploy/Caddyfile.example`. Do **not** apply PoW/Anubis/5-second shields to the MCP subdomain, and do **not** modify existing production site rules.
   - **Anonymity note**: Sharing a domain with an anonymous site exposes public DNS/CT-log linkage; use a separate personal infrastructure domain if separation is required.
5. **Safe Updates**: Run updates via a host-side script or CI outside the MCP server itself so an active Gemini task does not terminate its own MCP connection.

## 4. Connecting Gemini Custom MCP

1. Ensure `https://<your-mcp-domain>/.well-known/oauth-authorization-server` and `/healthz` return HTTP `200`.
2. Add `https://<your-mcp-domain>/mcp` in Gemini Custom Apps / Developer Mode.
3. Gemini discovers `/oauth/register` (DCR), `/oauth/authorize`, and `/oauth/token`; approve access using `OAUTH_ADMIN_PASSWORD`.
4. In Gemini App / Tasks, explicitly select the custom MCP with `@<YourMcpName>` so the model invokes workspace tools directly instead of falling back to browser navigation.

## 5. Verification Boundary (Honest Status)

- **Verified locally in sandbox (Node 18.20.4)**:
  - TypeScript build (`npm run build`), full unit + integration test suite (`npm test`), and live HTTP MCP protocol check (`npm run verify:mcp`).
  - Phase 0: Streamable HTTP `initialize`, `tools/list`, `tools/call` multiline `TextContent` verification, `GET /mcp` -> `405`, OAuth 2.1 Discovery + DCR + PKCE `S256` + non-rotating `refresh_token` + `/oauth/revoke`.
  - Phase 1: Workspace persistence across server restarts, repo allowlist rejection, symlink & `..` traversal rejection, two isolated workspaces on the same repo, atomic `batch_edit`/`read`/`grep`/`write`.
  - Phase 2: Short sync `exec` + long async `job_status` incremental cursor pagination + `cancel=true` + timeout + env scrubbing (`GITHUB_TOKEN` invisible inside `exec`) + restart recovery marking orphaned `running` jobs as `interrupted`.
  - Phase 3 (local bare remote): Clone → task branch → edit → run test → `git commit` → `push_branch` (refuses `main`, succeeds on task branch).
- **Not yet verified in this environment (requires your VPS + Gemini App)**:
  - Live HTTPS connection from Gemini App / Tasks Developer Mode & OAuth consent flow against Google's live redirect URI.
  - Real `EXEC_BACKEND=podman` container execution on Debian VPS (`dev-sg`).
  - Live GitHub API calls against private repositories using your fine-grained PAT (`GITHUB_TOKEN`).

See [`docs/REUSE-DECISION.md`](docs/REUSE-DECISION.md) for the Phase 0 reuse audit.
