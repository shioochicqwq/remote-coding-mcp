# Pluggable Harness Runtimes

A **Coding Runtime** in Remote Coding MCP is the **tool and execution layer** (file I/O, search, editing, and shell execution) — **not AI model selection**. Model reasoning stays in Gemini App (or your MCP client); optional external model calls are configured separately through the Model Broker ([`MODELS.md`](MODELS.md)).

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
  - Subsequent `tools/list` and `tools/call` requests on `/mcp` with that server-issued `Mcp-Session-Id` serve **only** that session's mounted harness's unprefixed native tool catalog. The ID is bound to the OAuth client when issued; unknown, expired or foreign IDs require a new `initialize`. Headerless requests and explicit harness routes remain stateless.
- Requesting `/mcp/<provider>` for a provider that is not enabled on the server returns HTTP `404` (`runtime_provider_unavailable`).
- Calling any coding tool against a workspace bound to a different provider returns a clear error directing the caller to `/mcp/<bound>`.
- Image responses (`read(encoding="image")`) are **opt-in** via `ALLOW_IMAGE_CONTENT=1` (default `false`); default compatibility keeps `TextContent` and chunked `base64`.

## Verified Compatibility Matrix

| Provider | Status | Tested Version / Source | Verified Profiles / Isolation | Explicitly Rejected | Notes |
| --- | --- | --- | --- | --- | --- |
| `native` | **Verified (Default)** | Built-in (`0.3.0-preview.1`) | `development`, `preview`, `isolated` (`sandbox` & `full-access`) | — | 18 MCP tools, zero external dependencies. |
| `pi` | **Verified (Preview)** | `@earendil-works/pi-coding-agent@1.7.0` on Node `v22.21.1` (model-free `env -i`) | `development`, explicit `full-access` | `isolated + sandbox`, `compatible` mode | Uses Pi SDK directly without wrapping an extra sandbox; `isolated + sandbox` is rejected until Pi's own sandbox is wired and verified. |
| `codex` | **Verified (Preview)** | `@openai/codex@0.172.0` (`codex app-server` JSON-RPC over stdio, model-free `env -i`) | `development`, explicit `full-access` | `isolated + sandbox`, `compatible` mode | Async jobs hold RCM write lease while running, write bounded 2 MiB disk logs to `StateStore`, route `write_stdin` by `job_id` without lock contention, wait for confirmed exit before marking `cancelled` and releasing the lease, and enforce 15 s control RPC timeouts. File tools remain RCM native (`codex-cli 0.172.0` has no standalone model-free `apply_patch`). |
| `dsh` | **Preview** | `@deepseek-ai/dsh@0.2.3-alpha.2` + `dsh-preset-pareto@0.2.1` | `development` with local backend, explicit `full-access` | `sandbox`, `podman`, `compatible` mode | Dedicated model-free stdio profile mounted in a fresh private `DSH_HOME`, with DSH `read`, `write`, `edit`, `bash` and the real Pareto `batch_edit`. The bridge serves foreground commands only; it does not load model credentials, job tools or desktop tools.|

## Managing Runtimes with `rcm`

Use `rcm runtime` (or `sudo rcm config runtime`) to inspect and manage coding runtimes:

```bash
rcm runtime detect                          # Read-only probe of installed harnesses (never reads model credentials)
rcm runtime status                          # Show default and enabled runtimes, paths, versions and isolation matrix
sudo rcm runtime enable pi --full-access    # Probe and enable an external runtime (requires explicit full-access)
sudo rcm runtime use pi                     # Switch default RUNTIME_PROVIDER (run "sudo rcm restart" to apply)
sudo rcm runtime disable pi --restart       # Disable a non-default runtime and restart the service
sudo rcm connect --runtime pi               # Print Gemini App connection details for /mcp/pi
```

## Configure the DSH bridge

Install the reviewed DSH CLI (`@deepseek-ai/dsh@0.2.3-alpha.2`) and Pareto package (`dsh-preset-pareto` commit `3f5e21d6a1de0249827341729e1b7077cb00c2ec`) under root-owned, service-readable paths. Do not use an operator's personal DSH profile. Set `DSH_INSTALL_PATH` to the deployed `deploy/dsh-coding-bridge/launch`, `DSH_CLI_PATH` to the installed `@deepseek-ai/dsh/lib/bin.js`, and `DSH_PARETO_PATH` to the installed Pareto package root. `DSH_NODE_PATH` optionally selects the trusted Node executable; `RUNTIME_PRESET` may be omitted or set to `pareto`. The launcher builds the private stdio profile at boot; installing the bare `dsh` CLI is not sufficient.

The bridge requires a Linux Node runtime with `process.execve` (Node 24 recommended). Only enable DSH on an explicitly trusted full-access service (`EXEC_BACKEND=local`, `ALLOW_UNSANDBOXED_EXEC=1`), or a local development instance. Running as full access is not process, filesystem or network isolation. See the bridge's README for setup and limits.

## Reproduction

```bash
RCM_TEST_PI_PATH=/path/to/@earendil-works/pi-coding-agent \
RCM_TEST_CODEX_PATH=/path/to/@openai/codex/bin/codex.js \
RCM_TEST_DSH_LAUNCHER="$PWD/deploy/dsh-coding-bridge/launch" \
RCM_TEST_DSH_CLI_PATH=/path/to/@deepseek-ai/dsh/lib/bin.js \
RCM_TEST_DSH_PARETO_PATH=/path/to/dsh-preset-pareto \
npm test

npm run verify:mcp
```

## Not Yet Verified

- Live Gemini client connection with `ALLOW_IMAGE_CONTENT=1` or non-default `/mcp/<provider>` endpoints.
- `isolated + sandbox` with Pi's own sandbox, Codex nested sandbox or DSH. These combinations remain disabled.
