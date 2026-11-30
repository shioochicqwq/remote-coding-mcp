# Pluggable Harness Runtimes (`v0.3.0-preview.1`)

Remote Coding MCP separates three independent dimensions and binds the coding harness **per workspace** at creation time:

| Dimension | Env / CLI / Parameter | Purpose |
| --- | --- | --- |
| **Workspace binding** | `open_workspace(runtime_provider=...)` | Binds one provider to a workspace at creation time (persisted in `workspaces.json`; legacy workspaces default to `native`; no in-place switching) |
| **Admin provider config** | `RUNTIME_PROVIDER` (default for new workspaces), `ENABLED_RUNTIME_PROVIDERS`, `PI_INSTALL_PATH`, `CODEX_INSTALL_PATH`, `DSH_INSTALL_PATH`, `RUNTIME_PRESET` | Administrator-controlled paths and enabled providers; never supplied by MCP callers |
| **Isolation provider** | `EXEC_BACKEND` (`sandbox \| local \| podman`) + `ALLOW_UNSANDBOXED_EXEC` | Filesystem, process, network, and credential boundary |

## Preserved 18 Core Tools & Prefixed Native Tools

- All **18 original MCP tools** are always preserved with unchanged names and backward-compatible schemas.
- Compatible operations route by workspace binding (for example, `exec` / `job_status` on a `codex`-bound workspace route to `CodexAppServerProvider` using RCM's principal check, concurrency cap, persistent `StateStore`, and workspace write lease).
- Native tools whose semantics differ from the 18 core tools are exposed with **explicit fixed prefixes** only for administrator-enabled providers (`pi_read`, `pi_edit`, `pi_write`, `pi_bash`, `pi_grep`, `pi_find`, `pi_ls`, `codex_exec_command`, `codex_write_stdin`, `dsh_<tool>`). Pi `edit` never impersonates atomic `batch_edit`.
- Image responses (`read(encoding="image")`) are **opt-in** via `ALLOW_IMAGE_CONTENT=1` (default `false`); default compatibility keeps `TextContent` and chunked `base64`.

## Verified Compatibility Matrix

| Provider | Status | Tested Version / Source | Verified Profiles / Isolation | Explicitly Rejected | Notes |
| --- | --- | --- | --- | --- | --- |
| `native` | **Verified (Default)** | Built-in (`0.3.0-preview.1`) | `development`, `preview`, `isolated` (`sandbox` & `full-access`) | — | 18 MCP tools, zero external dependencies. |
| `pi` | **Verified (Preview)** | `@earendil-works/pi-coding-agent@1.7.0` on Node `v22.21.1` (model-free `env -i`) | `development`, explicit `full-access` | `isolated + sandbox`, `compatible` mode | Uses Pi SDK directly without wrapping an extra sandbox; `isolated + sandbox` is rejected until Pi's own sandbox is wired and verified. |
| `codex` | **Verified (Preview)** | `@openai/codex@0.172.0` (`codex app-server` JSON-RPC over stdio, model-free `env -i`) | `development`, explicit `full-access` | `isolated + sandbox`, `compatible` mode | Async jobs hold RCM write lease while running, write bounded 2 MiB disk logs to `StateStore`, route `job_status`/`codex_write_stdin` by `job_id` without lock contention, wait for confirmed exit before marking `cancelled` and releasing the lease, and enforce 15 s control RPC timeouts. File tools remain RCM native (`codex-cli 0.172.0` has no standalone model-free `apply_patch`). |
| `dsh` | **Experimental** | `deepseek-ai/deepseek-harness@841f76d3` (`cua-mcp` pattern) + persistent fake stdio MCP bridge contract test | `development` only (fake bridge) | `isolated` (`sandbox` & `full-access`) | Readiness probe requires real `initialize` + `tools/list`; maintains a persistent per-workspace stdio bridge session; strips and rejects `sandbox_permissions` / `justification`. Live `dsh` binary + `dsh-preset-pareto` execution remains pending on a host with `dsh` installed. |

## Reproduction

```bash
RCM_TEST_PI_PATH=/path/to/@earendil-works/pi-coding-agent \
RCM_TEST_CODEX_PATH=/path/to/@openai/codex/bin/codex.js \
npm test

npm run verify:mcp
```

## Not Yet Verified

- Live Gemini client connection with `ALLOW_IMAGE_CONTENT=1` or prefixed harness tools.
- Live `dsh` binary + `dsh-preset-pareto` execution on a host with `dsh` installed.
- `isolated + sandbox` with Pi's own sandbox or Codex nested sandbox.
