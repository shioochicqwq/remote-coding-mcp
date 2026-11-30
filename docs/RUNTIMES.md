# Pluggable Harness Runtimes (`v0.3.0-preview`)

Remote Coding MCP separates three independent dimensions:

| Dimension | Env / CLI | Purpose |
| --- | --- | --- |
| **Runtime provider** | `RUNTIME_PROVIDER` (`native \| pi \| dsh \| codex`) | Tool definitions and native tool execution semantics |
| **Tool mode** | `RUNTIME_TOOL_MODE` (`compatible \| native`) | External MCP tool contract exposed to clients |
| **Isolation provider** | `EXEC_BACKEND` (`sandbox \| local \| podman`) + `ALLOW_UNSANDBOXED_EXEC` | Filesystem, process, network, and credential boundary |

All OAuth 2.1 authentication, per-client workspace ownership, workspace leases, trusted Git publication (`push_branch`), and GitHub control-plane tools remain owned by RCM regardless of runtime provider. External runtimes never receive GitHub PATs, OAuth secrets, control-plane state directories, or model API keys.

## Verified Compatibility Matrix

| Provider | Status | Tested Version / Source | Supported Modes | Verified Profiles / Isolation | Notes |
| --- | --- | --- | --- | --- | --- |
| `native` | **Verified (Default)** | Built-in (`0.2.0` + binary/image `read` + piped `stdin`) | `compatible`, `native` | `development`, `preview`, `isolated` (`sandbox` & `full-access`) | 18 MCP tools, zero external dependencies. |
| `pi` | **Verified (Preview)** | `@earendil-works/pi-coding-agent@1.7.0` on Node `v22.21.1` (model-free `env -i`) | `native` only | `development`, `full-access`; `sandbox` wrapper requires host bwrap verification | Loads cwd-bound tool factories (`read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`) directly without Pi CLI inference or user extensions. `compatible` mode is explicitly rejected because Pi `edit` semantics differ from atomic `batch_edit`. |
| `codex` | **Verified (Preview)** | `@openai/codex@0.172.0` (`codex app-server` JSON-RPC over stdio, model-free `env -i`) | `native` only | `development`, `full-access`; `isolated + sandbox` explicitly blocked until nested sandbox check | Exposes `exec_command` & `write_stdin` (`command/exec`, `command/exec/write`, `command/exec/terminate`, `command/exec/outputDelta`). Keeps RCM native file tools (`read`, `grep`, `batch_edit`, `write`) because `codex-cli 0.172.0` has no standalone model-free `apply_patch`. Disconnect marks active jobs `interrupted`. |
| `dsh` | **Experimental** | `deepseek-ai/deepseek-harness@841f76d3` (`cua-mcp` stdio bridge pattern) + fake stdio MCP bridge contract test | `native` only | `development` only (`isolated` explicitly rejected until live `dsh` + `dsh-preset-pareto` verification) | Connects via MCP stdio client with isolated `DSH_HOME`, strips and rejects `sandbox_permissions` / `justification` escalation fields, forwards `DSH_PRESET`. |

Unsupported combinations fail closed at startup (`assertSafeStartup`) and in `rcm runtime use` without silently downgrading to another provider or unsandboxed mode.

## Phase 0 Findings & Reproduction

- **Pi (`@earendil-works/pi-coding-agent@1.7.0`)**:
  - Requires **Node >= 22.19.0** (`undici` uses `zlib.createZstdDecompress`; Node `22.14.0` fails at import time, Node `22.21.1` passes).
  - In `1.7.0`, `edit` expects `{ path, edits: [{ oldText, newText }] }` and `read` includes `structuredContent` (stripped by `pi-worker.ts`).
  - Reproduce: `RCM_TEST_PI_PATH=/path/to/node_modules/@earendil-works/pi-coding-agent npm test`
- **Codex (`@openai/codex@0.172.0`)**:
  - Verified JSON-RPC `initialize` -> `initialized` -> `command/exec` (with `streamStdoutStderr`, `streamStdin`, `processId`) -> `command/exec/outputDelta` -> `command/exec/write` (`deltaBase64`, `closeStdin`) -> `command/exec/terminate` with isolated `CODEX_HOME` and zero OpenAI API keys.
  - No standalone model-free `apply_patch` entrypoint exists in `codex-cli 0.172.0`; RCM retains its own file tools alongside Codex command tools.
  - Reproduce: `RCM_TEST_CODEX_PATH=/path/to/node_modules/@openai/codex/bin/codex.js npm test`
- **DSH (`deepseek-ai/deepseek-harness@841f76d3`)**:
  - Audited `packages/experimental/cua-mcp/src/server.ts` and `projection.ts`: confirms model-free profile execution via `dsh --profile <name>` over stdio MCP and stripping of `sandbox_permissions` / `justification`.
  - Contract-tested via fake stdio MCP bridge in `tests/runtime-provider.test.ts`; live `dsh` binary and `dsh-preset-pareto` execution remain pending on a host with `dsh` installed.

## CLI Usage

```bash
rcm runtime detect [--json]
rcm runtime status [--json]
rcm runtime use pi --mode native --path /abs/path/to/@earendil-works/pi-coding-agent
rcm runtime use codex --mode native --path /abs/path/to/codex
rcm runtime use native
rcm doctor
```

Switching refuses if any job is currently `running`, preserves all existing workspaces, and requires restarting the service and reconnecting MCP clients to refresh the static tool catalog.

## Not Yet Verified

- Live Gemini client connection against `pi` or `codex` native tool catalogs.
- Running `pi-worker.ts` or `codex app-server` inside `bubblewrap` on a production systemd host (`RCM_TEST_BWRAP=1`).
- Live `dsh` binary + `dsh-preset-pareto` execution through `DshBridgeProvider`.
