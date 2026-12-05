# Agent delegation / 远程 Agent 委派

`agent_submit` runs a **complete local DSH coding agent** in a persistent RCM workspace. DSH chooses and runs its own tools and owns its conversation. RCM dispatches turns, holds an exclusive workspace write lease, and reports bounded progress and observed results back over MCP. This is separate from `call_model` (one inference call) and `runtime_provider` (the working tools exposed by an MCP route).

## Operator setup

This feature is **off by default**. Enable it on a **non-root Linux** RCM instance with `DEPLOYMENT_PROFILE=isolated`, `EXEC_BACKEND=sandbox`, a private `DATA_DIR`, and a manual OAuth client registry. An existing Linux `local` full-access service may enable delegation only with the separately provisioned [ordinary worker identity](../deploy/full-access-worker/README.md); plain same-UID full access, preview, Docker/Podman, macOS, Windows, Termux, unauthenticated and bearer modes cannot enable it. There is no unsandboxed fallback. An incompatible opt-in fails startup; remove the `AGENT_DSH_*` settings to roll back without deleting state. This feature neither creates a service nor alters an existing production service by itself.

Install the reviewed **DSH 0.2.3-alpha.2** distribution (with its matching packaged Node). Provision its runtime as an operator-managed, read-only worker artifact; do not point it at a checkout, the operator's DSH home, or a directory writable by a remote job. Put settings in the service environment, not the repository or a browser request:

```dotenv
AGENT_DSH_RUNTIME_DIR=/opt/dsh-runtime/0.2.3-alpha.2/app
AGENT_DSH_NODE_PATH=/opt/dsh-runtime/0.2.3-alpha.2/node/bin/node
AGENT_DSH_MODEL_KEY_FILE=/var/lib/rcm-private/agent-model.key
AGENT_DSH_MESSAGES_URL=https://api.deepseek.com/anthropic/v1/messages
AGENT_DSH_MODELS=deepseek-flash
```

The key is a one-line private file readable by the RCM service identity with no group/other permissions. Under systemd use `LoadCredential=agent-model-key:/path/to/root-only-key` and omit `AGENT_DSH_MODEL_KEY_FILE` to use the credential mount. Use a separate scoped model-provider credential. `AGENT_DSH_MESSAGES_URL` accepts a fixed Anthropic Messages-compatible HTTPS endpoint, or an explicitly configured `http://127.0.0.1:PORT/.../v1/messages` operator gateway. The key is sent as `x-api-key`. Up to eight operator-allowed model IDs may be configured; the first is the default. These are model IDs, not arbitrary providers/URLs. `auto` uses DSH; it does not repurpose the workspace's tool runtime or switch provider. A resumed conversation keeps its original harness and model.

The worker reuses RCM's bubblewrap file, PID, and network namespaces, not DSH's nested sandbox. DSH's inner `rcm-jail` preset relies on the **outer** RCM kernel boundary, denies extra approvals, and removes optional delegation, workflow and web tools. It sees only the checkout, the required read-only runtimes, an ephemeral home, its own durable session log directory, and a per-turn model-only socket. It does not mount operator credentials, the control plane, other workspaces, the package-network proxy or host network. The host-side relay is fixed to the configured model and endpoint, drops inbound credentials/unknown request fields, limits requests and bytes, and does not follow redirects. Its key is never passed to DSH. The configured model service **does** receive the prompt and the context/tool results that DSH uses. Do not use it with repositories whose contents may not be sent to that service. Ordinary full-access execution requires the dedicated worker identity. Both modes share the same per-workspace lease; the checkout remains shared and is not a secret store.

## Importing existing local DSH sessions

`agent_sessions` lists DSH sessions from the operator-configured import root
(`AGENT_DSH_IMPORT_ROOT`, a read-only copy of a DSH `sessions/` directory).
Sub-sessions (`origin: subagent` / `delegationDepth > 0`), sessions without any user
message, and sessions recorded under `/tmp` or `/var/tmp` are excluded.

`agent_adopt` copies one of those sessions into a **new** RCM session and rewrites the copy's
recorded working directory to the sandbox workspace mount (`/workspace`), so DSH headless can
adopt it. The rewrite drops the `agentPreset` field and `agent-preset/selected` events that
headless refuses, and re-points working-directory text in user messages. The source session is
only read and is never modified; the returned `session_id` is new. `consent_adopt: true` is
required.

Limits: headless rejects any session recorded under an agent preset or as a subagent, so only
sessions created by a preset-free composition (RCM's own headless runs) are guaranteed to adopt.
Desktop DSH sessions record `agentPreset: "standard"`; stripping that field is a best-effort
copy, not a supported upstream migration, and their history may reference paths that no longer
exist. Do not rely on imported sessions for audit continuity.

## MCP tools

All six tools return one MCP `TextContent` containing a JSON object. They are visible only on an enabled OAuth instance. Mutations additionally require `mcp:write`; an OAuth principal may delegate only on its **owned** workspace, even if other users share the checkout. A new OAuth access token for the same registered client can reconnect to its task/session. Never give another client raw DSH session IDs; RCM exposes only opaque `agent_session_…` IDs.

| Tool | Arguments and response |
|---|---|
| `agent_capabilities` | No arguments. Configured harness, allowed/default models, limits, cancellation and approval support. Does not probe upstream account health. |
| `agent_submit` | `workspace_id`, `prompt`; optional `harness` (`auto` / `dsh`), `model`, `session_id`, `timeout_ms`, `client_request_id`. Returns a task and session ID after persisting admission. Reuse the same request ID **and** arguments on network retries; a conflicting reuse is rejected. |
| `agent_status` | `task_id`; optional `cursor` (start at 0), `limit` (≤32) and `wait_ms` (≤10,000). Continue with `next_cursor`; `has_more` indicates retained pages; `output_capped` indicates the bounded event log omitted further events. The wait only controls this query. |
| `agent_message` | `session_id`, `prompt`; optional `timeout_ms`, `client_request_id`. Creates a new task with the native history after the previous turn ends. If the previous turn is still active, returns an error instead of pretending to inject. |
| `agent_cancel` | `task_id`. Cancels a queued task or requests worker teardown. Continue polling if `stop_requested` is present and the task is still running. No rollback of produced files. |
| `agent_list` | Optional `workspace_id`, `limit` (≤50). Compact latest tasks and session entries (including last status, update time and resumability). |

States: `queued`, `running`, `completed`, `failed`, `cancelled`, `timed_out`, `interrupted`. DSH headless has no `waiting_approval` response channel. Requests DSH reports as requiring extra authority are shown as refusal events; RCM does not pause the turn or approve them. Narrow the task instead. `codex`, `pi`, and Antigravity are not advertised as available: their tool runtimes do not implement this session adapter. The installed Codex exposes `exec --json` / `exec resume`; Pi exposes JSON/RPC and session selection. Their credential transport, launch boundaries, native records and end-to-end behavior need independent adapter tests before enabling either.

## ChatGPT / Gemini App examples

Connect the App to the same OAuth-enabled RCM `/mcp` endpoint used for regular tools. If it cached an older tool catalog, reconnect/refresh that connector. Example chat requests:

- **ChatGPT:** “Find my `owner/repo` workspace. Ask the local DSH agent to fix the parsing bug in `src/parser.ts`, add a focused test and run it; no commit or push. Poll task status. Then inspect the files and independently re-run the test before summarizing.”
- **Gemini:** “把给定方案交给这个工作区的本地 DSH 实现，保留 task_id 和 session_id。结束后用 RCM 独立核对 diff 和测试。如果错误处理漏了空字符串，在原会话追加修正，不要重新开一个 Agent。”

Example calls (the connector supplies OAuth):

```json
{"workspace_id":"ws_0123456789abcdef01234567","harness":"auto","prompt":"Fix the parser and run its unit test. Report exact command and results. Do not publish.","client_request_id":"parser-fix-1"}
{"task_id":"agent_task_0123456789abcdef01234567","cursor":0,"limit":8,"wait_ms":2000}
{"session_id":"agent_session_0123456789abcdef01234567","prompt":"Also reject an empty input and re-run the focused test.","client_request_id":"parser-fix-2"}
```

## What the result proves

- `completed` requires both RCM-observed process exit 0 and a matching DSH `final.reason.kind=completed`, not successful tests or a correct implementation.
- `changes.before` / `changes.after` are RCM's sandboxed Git observations (bounded paths/status, diff statistics, branch, HEAD). The before snapshot distinguishes pre-existing dirt. This is not a full patch or an attribution claim for unchanged status entries.
- Tool activity and the final report are **harness evidence**, not independently verified by RCM. A shell command can fail even when the tool returned normally. Nonzero exit markers reported by DSH are distinct from the worker process exit; lack of a marker is not a verified zero. Run a separate `exec` after the agent releases the lease to check exit status. Use `read`, `grep` and `workspace_status` as before. Token costs are not inferred. The API returns retained, sanitized event pages, not raw stderr, tool output, thinking, upstream messages, or an unbounded transcript.
- No automatic commit, push, PR, or deployment. Use RCM's existing authorized publication tools explicitly from the supervising chat. The worker has no GitHub credential or route to GitHub.
- `DATA_DIR/agent-delegation` is private. Keep the task records and the corresponding session directories together if backing up. Incomplete turns become `interrupted` on restart; they are not replayed. When DSH durably established a native conversation, the supervisor can request a new turn, or use a new session if the native log was not durably recorded. Admission is bounded at 1,024 records; when full, stop the service and archive old completed sessions **with all their task records**, preserving sessions still needed and the deduplication history the operator wants to retain. Disk quotas for the private data/workspace volumes are still recommended. No automated archive or purge runs.

## Reference and verification

[`chushixixin/dsh-harness-mcp-server`](https://github.com/chushixixin/dsh-harness-mcp-server/tree/d174cea870aaa9f6dd67f2e9c3f3e3fa0f0e041e) runs a real Cordis-hosted Agent and has an inbox. It is a useful design reference, not the security boundary: its separate MCP server uses optional bearer auth and a cwd allowlist, and session reuse by cwd is not RCM OAuth-principal/workspace ownership. RCM uses the shipped headless `--json`, `--session-id` and stdin interfaces instead, without mounting that plugin or reimplementing the agent loop.

`npm test` includes the queue/parser tests. To run the opt-in DSH integration with a deterministic local Messages fixture (no model credits):

```sh
npm run build
RCM_TEST_AGENT_DSH_RUNTIME=/opt/dsh-runtime/0.2.3-alpha.2/app \
RCM_TEST_AGENT_DSH_NODE=/opt/dsh-runtime/0.2.3-alpha.2/node/bin/node \
  node --test dist/tests/agent-dsh-live.test.js
```

Set `RCM_TEST_AGENT_DSH_MODEL_URL`, `RCM_TEST_AGENT_DSH_MODEL_KEY_FILE` and `RCM_TEST_AGENT_DSH_MODEL` to use a real provider instead; this sends a small synthetic coding task and follow-up upstream. The provider test uses temporary local Git, OAuth, and MCP state; it does not contact production or create a GitHub PR.
