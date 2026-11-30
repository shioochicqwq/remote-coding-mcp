# Pluggable Harness Runtimes (`v0.3.0-preview.1`)

Remote Coding MCP separates three independent dimensions and binds the coding harness **per workspace** at creation time:

| Dimension | Env / CLI / Parameter | Purpose |
| --- | --- | --- |
| **Workspace binding** | `open_workspace(runtime_provider=...)` | Binds one provider to a workspace at creation time (persisted in `workspaces.json`; legacy workspaces default to `native`; defaults to the active endpoint's provider when omitted; no in-place switching) |
| **Admin provider config** | `RUNTIME_PROVIDER` (default for `/mcp` and new workspaces), `ENABLED_RUNTIME_PROVIDERS`, `PI_INSTALL_PATH`, `CODEX_INSTALL_PATH`, `DSH_INSTALL_PATH`, `RUNTIME_PRESET` | Administrator-controlled paths and enabled providers; never supplied by MCP callers |
| **Isolation provider** | `EXEC_BACKEND` (`sandbox \| local \| podman`) + `ALLOW_UNSANDBOXED_EXEC` | Filesystem, process, network, and credential boundary |

## Per-Harness Single-Catalog MCP Endpoints

Each MCP endpoint exposes **only the single active harness's unprefixed native tool catalog** alongside workspace and GitHub control tools — no 18-tool mixing and no `pi_*`/`codex_*`/`dsh_*` prefixes:

| Endpoint | Active Harness | Coding Tools Exposed (Unprefixed) |
| --- | --- | --- |
| `/mcp` (or `/mcp/v1`) | Server default (`RUNTIME_PROVIDER`) | Matches the server's configured default provider |
| `/mcp/native` | `native` | Exact 18 native RCM tools (`read`, `grep`, `batch_edit`, `write`, `exec`, `job_status`, plus workspace & GitHub tools) |
| `/mcp/pi` | `pi` | Pi native tools (`read`, `edit`, `write`, `bash`, `grep`, `find`, `ls`) plus workspace & GitHub tools (no RCM `batch_edit`/`exec`/`job_status`) |
| `/mcp/codex` | `codex` | Codex `exec_command`, `write_stdin` plus RCM file tools (`read`, `grep`, `batch_edit`, `write`, since `codex-cli 0.172.0` has no standalone model-free `apply_patch`) plus workspace & GitHub tools (no RCM `exec`/`job_status`) |
| `/mcp/dsh` | `dsh` | Unprefixed DSH registry tools (with `sandbox_permissions`/`justification` stripped) plus workspace & GitHub tools (no RCM coding tools) |

- **Auto-assignment & per-session dynamic mounting (for subagents sharing `/mcp`)**:
  - Calling `initialize` on `/mcp` (or `/mcp/v1`) returns a `Mcp-Session-Id` header (while remaining fully compatible with stateless clients that omit it).
  - Calling `open_workspace(runtime_provider="auto")` automatically assigns the least-loaded enabled harness for the principal (distributing concurrent subagents evenly across `native`, `pi`, `codex`, `dsh`) and **automatically mounts** that harness onto the caller's session (`mounted_to_session: true`, `X-RCM-Active-Harness: <provider>`).
  - Subsequent `tools/list` and `tools/call` requests on `/mcp` with that `Mcp-Session-Id` immediately serve **only** that session's mounted harness's unprefixed native tool catalog; sessions are strictly bound to the OAuth principal.
- Requesting `/mcp/<provider>` for a provider that is not enabled on the server returns HTTP `404` (`runtime_provider_unavailable`).
- Calling any coding tool against a workspace bound to a different provider returns a clear error directing the caller to `/mcp/<bound>`.
- Image responses (`read(encoding="image")`) are **opt-in** via `ALLOW_IMAGE_CONTENT=1` (default `false`); default compatibility keeps `TextContent` and chunked `base64`.

## Verified Compatibility Matrix

| Provider | Status | Tested Version / Source | Verified Profiles / Isolation | Explicitly Rejected | Notes |
| --- | --- | --- | --- | --- | --- |
| `native` | **Verified (Default)** | Built-in (`0.3.0-preview.1`) | `development`, `preview`, `isolated` (`sandbox` & `full-access`) | — | 18 MCP tools, zero external dependencies. |
| `pi` | **Verified (Preview)** | `@earendil-works/pi-coding-agent@1.7.0` on Node `v22.21.1` (model-free `env -i`) | `development`, explicit `full-access` | `isolated + sandbox`, `compatible` mode | Uses Pi SDK directly without wrapping an extra sandbox; `isolated + sandbox` is rejected until Pi's own sandbox is wired and verified. |
| `codex` | **Verified (Preview)** | `@openai/codex@0.172.0` (`codex app-server` JSON-RPC over stdio, model-free `env -i`) | `development`, explicit `full-access` | `isolated + sandbox`, `compatible` mode | Async jobs hold RCM write lease while running, write bounded 2 MiB disk logs to `StateStore`, route `write_stdin` by `job_id` without lock contention, wait for confirmed exit before marking `cancelled` and releasing the lease, and enforce 15 s control RPC timeouts. File tools remain RCM native (`codex-cli 0.172.0` has no standalone model-free `apply_patch`). |
| `dsh` | **Experimental** | `deepseek-ai/deepseek-harness@841f76d3` (`cua-mcp` pattern) + persistent fake stdio MCP bridge contract test | `development` only (fake bridge) | `isolated` (`sandbox` & `full-access`) | Readiness probe requires real `initialize` + `tools/list`; maintains a persistent per-workspace stdio bridge session; strips and rejects `sandbox_permissions` / `justification`. Live `dsh` binary + `dsh-preset-pareto` execution remains pending on a host with `dsh` installed. |

## Reproduction

```bash
RCM_TEST_PI_PATH=/path/to/@earendil-works/pi-coding-agent \
RCM_TEST_CODEX_PATH=/path/to/@openai/codex/bin/codex.js \
npm test

npm run verify:mcp
```

## Not Yet Verified

- Live Gemini client connection with `ALLOW_IMAGE_CONTENT=1` or non-default `/mcp/<provider>` endpoints.
- Live `dsh` binary + `dsh-preset-pareto` execution on a host with `dsh` installed.
- `isolated + sandbox` with Pi's own sandbox or Codex nested sandbox.
