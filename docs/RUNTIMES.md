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
| `dsh` | **Experimental (Not Enabled)** | Probe-only (`dsh` binary detection) | `native` (planned) | Not enabled | Refused at startup and by `rcm runtime use` until a model-free DSH coding bridge and Pareto preset verification are completed. |
| `codex` | **Experimental (Not Enabled)** | Probe-only (`codex` binary detection; npm `@openai/codex@0.172.0`) | `native` (planned) | Not enabled | Refused at startup and by `rcm runtime use` until JSON-RPC `app-server` `command/exec` integration is verified end to end. |

Unsupported combinations fail closed at startup (`assertSafeStartup`) and in `rcm runtime use` without silently downgrading to another provider or unsandboxed mode.

## Phase 0 Findings & Reproduction

- **Pi (`@earendil-works/pi-coding-agent@1.7.0`)**:
  - Requires **Node >= 22.19.0** (`undici` uses `zlib.createZstdDecompress`; Node `22.14.0` fails at import time, Node `22.21.1` passes).
  - Exports `createReadTool`, `createBashTool`, `createEditTool`, `createWriteTool`, `createGrepTool`, `createFindTool`, `createLsTool`, `createCodingTools`, and `createReadOnlyTools` from `dist/index.js`.
  - In `1.7.0`, `edit` expects `{ path, edits: [{ oldText, newText }] }` (not flat `oldText`/`newText`), and `read` returns `structuredContent` alongside `content` (stripped by `pi-worker.ts`).
  - Reproduce live integration test (zero model credentials):
    ```bash
    RCM_TEST_PI_PATH=/path/to/node_modules/@earendil-works/pi-coding-agent npm test
    ```

## CLI Usage

```bash
rcm runtime detect [--json]
rcm runtime status [--json]
rcm runtime use pi --mode native --path /abs/path/to/@earendil-works/pi-coding-agent
rcm runtime use native
rcm doctor
```

Switching refuses if any job is currently `running`, preserves all existing workspaces, and requires restarting the service and reconnecting MCP clients to refresh the static tool catalog.

## Not Yet Verified

- Live Gemini client connection against `pi` native tool catalog.
- Running `pi-worker.ts` inside `bubblewrap` on a production systemd host (`RCM_TEST_BWRAP=1`).
- DSH coding bridge (including `dsh-preset-pareto`) and Codex `app-server` live execution.
