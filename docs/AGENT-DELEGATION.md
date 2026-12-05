# Agent delegation / 远程 Agent 委派

`agent_submit` runs a **complete local DSH coding agent** in a persistent RCM workspace. DSH chooses and runs its own tools and owns its conversation. RCM dispatches turns, holds an exclusive workspace write lease, and reports bounded progress and observed results back over MCP. This is separate from `runtime_provider` (the working tools exposed by an MCP route).

## Operator setup

This feature is **off by default**. Enable it on a **non-root Linux** RCM instance with `DEPLOYMENT_PROFILE=isolated`, `EXEC_BACKEND=sandbox`, a private `DATA_DIR`, and a manual OAuth client registry. On Linux Full Access (`EXEC_BACKEND=local` with the explicit full-access opt-in), delegation runs without bubblewrap under the same [separate worker identity](../deploy/full-access-worker/README.md) as ordinary `exec`. Update the worker daemon from the same release before enabling this mode. Plain same-UID full access, preview, Docker/Podman, macOS, Windows, Termux, unauthenticated and bearer modes cannot enable delegation. Sandbox mode never falls back to Full Access. An incompatible opt-in fails startup; remove the `AGENT_DSH_*` settings to roll back without deleting state. This feature neither creates a service nor alters an existing production service by itself.

Install the reviewed **DSH 0.2.3-alpha.2** distribution (with its matching packaged Node). Provision its runtime as an operator-managed, read-only worker artifact; do not point it at a checkout, the operator's DSH home, or a directory writable by a remote job. Put settings in the service environment, not the repository or a browser request:

```dotenv
AGENT_DSH_RUNTIME_DIR=/opt/dsh-runtime/0.2.3-alpha.2/app
AGENT_DSH_NODE_PATH=/opt/dsh-runtime/0.2.3-alpha.2/node/bin/node
AGENT_DSH_MODEL_KEY_FILE=/var/lib/rcm-private/agent-model.key
AGENT_DSH_MESSAGES_URL=https://api.deepseek.com/anthropic/v1/messages
AGENT_DSH_MODELS=deepseek-flash
```

For the existing dev DSH Web Harness, configure `AGENT_DSH_BRIDGE_SOCKET` and `AGENT_DSH_BRIDGE_MODELS` instead of the managed runtime/key settings; the operator maps each advertised model ID to the dev profile provider in the overlay. `AGENT_DSH_SESSION_CLIENT_IDS` is a comma-separated OAuth client-ID allowlist for both the read-only `agent_dev_sessions` metadata tool and the write-capable `agent_adopt` binding tool; leave it empty to disable both. The tested dev profile maps `deepseek-flash` to `deepseek-official` and `gpt-6.2-sol` to `cpa`. The matching plugin overlay and systemd/socket plumbing live in `deploy/dsh-dev-bridge/`. It requires a dedicated idmapped view of the RCM workspace root readable by the dev account; the overlay's `visibleRoot` must name that view. The bridge can create a native DSH Session or explicitly bind an existing ordinary session to an owned RCM workspace. Binding preserves the same native session and history, moves its DSH working directory to the canonical workspace checkout through `workingDirectory.set`, and never copies or deletes the source session. A session whose current cwd already maps to a different RCM workspace is rejected; subagent, blank and busy sessions are rejected. The cwd returned by `agent_dev_sessions` is metadata only and is never used as workspace authorization. The bridge does not answer tool approvals; only the owner in the DSH Web UI can do that. Model credentials stay in the dev Harness.

The key is a one-line private file readable by the RCM service identity with no group/other permissions. Under systemd use `LoadCredential=agent-model-key:/path/to/root-only-key` and omit `AGENT_DSH_MODEL_KEY_FILE` to use the credential mount. Use a separate scoped model-provider credential. `AGENT_DSH_MESSAGES_URL` accepts a fixed Anthropic Messages-compatible HTTPS endpoint, or an explicitly configured `http://127.0.0.1:PORT/.../v1/messages` operator gateway. The key is sent as `x-api-key`. Up to eight operator-allowed model IDs may be configured; the first is the default. These are model IDs, not arbitrary providers/URLs. `auto` uses DSH; it does not repurpose the workspace's tool runtime or switch provider. A resumed conversation keeps its original harness and model.

- **Sandbox:** DSH uses RCM's bubblewrap file, PID and network namespaces, not a nested DSH sandbox. It sees the checkout, read-only runtime, ephemeral home, one durable session directory and a per-turn model-only Unix socket. Host networking and other workspaces are not mounted.
- **Full Access:** DSH uses the same worker UID, filesystem views, cgroup and host network as ordinary Full Access tools, without bubblewrap or a nested DSH sandbox. Its native history is in `RCM_WORKER_SCRATCH/agent-dsh`; this is worker-UID state, **not** a tenant boundary. Authorized Full Access peers share this UID and can affect each other's jobs, workspaces and Agent history. OAuth, GitHub and provider credentials remain on the control side. The worker receives only a scoped, random per-turn token for a model-only listener bound to IPv4 loopback; it cannot request arbitrary URLs or replace the upstream credential. Full Access commands can use host networking but receive no GitHub credential. The optional `AGENT_DSH_BRIDGE_SOCKET` mode instead hands each turn to the already-running dev DSH Web Harness. It creates a dedicated DSH Session in the mapped workspace, leaves tool approvals to the dev Harness UI, and never gives RCM the Web token. Its native history is dev-owned under the Harness home; the bridge only accepts configured workspace IDs and one active turn per session. It requires the matching `deploy/dsh-dev-bridge` overlay and does not expose the RCM control plane to dev.

Both modes deny interactive escalation, use the same owner authorization and exclusive workspace lease, and relay fixed model requests to the configured upstream. The upstream receives the prompt and tool context; only delegate repositories authorized for that disclosure. Changing execution mode takes effect on new sessions. Existing sessions remain visible, but resume requires their original mode because DSH binds session history to the original checkout path.

## MCP tools

The task lifecycle tools return one MCP `TextContent` containing a JSON object; the optional `agent_dev_sessions` metadata tool and bridge-only `agent_adopt` binding tool follow the same text-only contract. They are visible only on an enabled OAuth instance. Mutations additionally require `mcp:write`; an OAuth principal may delegate only on its **owned** workspace, even if other users share the checkout. A new OAuth access token for the same registered client can reconnect to its task/session. Never give another client raw DSH session IDs; RCM exposes only opaque `agent_session_…` IDs.

| Tool | Arguments and response |
|---|---|
| `agent_capabilities` | No arguments. Configured harness, allowed/default models, limits, cancellation and approval support. `native_session_adoption` is true only for an allowlisted OAuth client with `mcp:write`; the value is consistent with whether `agent_adopt` is registered. Does not probe upstream account health. |
| `agent_submit` | `workspace_id`, `prompt`; optional `harness` (`auto` / `dsh`), `model`, `session_id`, `timeout_ms`, `client_request_id`. Returns a task and session ID after persisting admission. Reuse the same request ID **and** arguments on network retries; a conflicting reuse is rejected. |
| `agent_status` | `task_id`; optional `cursor` (start at 0), `limit` (≤32) and `wait_ms` (≤10,000). Continue with `next_cursor`; `has_more` indicates retained pages; `output_capped` indicates the bounded event log omitted further events. The wait only controls this query. |
| `agent_adopt` | `workspace_id`, `native_session_id`. Available only to OAuth clients listed in `AGENT_DSH_SESSION_CLIENT_IDS`, with `mcp:write`, and only when the configured harness reports native-session adoption (the existing dev DSH bridge). RCM verifies the explicit workspace through the normal ownership path, then asks the bridge to bind the same native DSH session to that canonical checkout through DSH's working-directory service. It does not infer authorization from the session's old cwd, does not copy the transcript, does not delete the source, and does not switch the model. The response reports `model_label` (RCM bookkeeping only), `native_model` (actual provider/model read from DSH, or `null`), and `model_changed: false`. Subsequent `agent_message` calls continue the same native conversation. |
| `agent_message` | `session_id`, `prompt`; optional `timeout_ms`, `client_request_id`. Creates a new task with the native history after the previous turn ends. If the previous turn is still active, returns an error instead of pretending to inject. |
| `agent_cancel` | `task_id`. Cancels a queued task or requests worker teardown. Continue polling if `stop_requested` is present and the task is still running. No rollback of produced files. |
| `agent_list` | Optional `workspace_id`, `limit` (≤50). Compact latest tasks and session entries (including last status, update time and resumability). |
| `agent_dev_sessions` | Optional `limit` (≤50), `offset`, `include_subagent`, `include_blank`, `include_temporary`. Read-only metadata for Sessions visible to the existing dev DSH Web Harness: native session ID (bare legacy UUID or `session-<uuid>`), cwd, mapped RCM workspace ID when applicable, update time, running/live/blank state, origin, format status, title and last model. Subagent, blank and temporary (`/tmp`, `/var/tmp`, `/dev/shm`) sessions are filtered by default. `total` and `next_offset` support paging over the complete filtered set, not a hard 100/500-row window. It returns no prompt, transcript, tool output or credentials, and cwd is never workspace authorization. The tool is registered only for OAuth client IDs listed in `AGENT_DSH_SESSION_CLIENT_IDS`; it is not a public-client history browser. |

`timeout_ms` is optional on both `agent_submit` and `agent_message`. With no value RCM starts no task timer. Explicit values are positive safe integers in milliseconds, with no configured or fixed task-duration ceiling; queueing, waiting for an execution slot or workspace lease, and setup before the turn do not consume the budget. In status and capability responses `null` denotes no task deadline or cap. Ordinary job deadlines, per-request model limits, concurrency limits, and manual cancellation are unchanged.

States: `queued`, `running`, `completed`, `failed`, `cancelled`, `timed_out`, `interrupted`. Failed turns retain a sanitized `failure_code` and, when the harness/provider supplies one, `failure_status` (for example `QUOTA` / HTTP 402); a bounded `error` event also carries the code, status and redacted provider message. DSH headless has no `waiting_approval` response channel. Requests DSH reports as requiring extra authority are shown as refusal events; RCM does not pause the turn or approve them. Narrow the task instead. `codex`, `pi`, and Antigravity are not advertised as available: their tool runtimes do not implement this session adapter. The installed Codex exposes `exec --json` / `exec resume`; Pi exposes JSON/RPC and session selection. Their credential transport, launch boundaries, native records and end-to-end behavior need independent adapter tests before enabling either.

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
- No automatic commit, push, PR, or deployment. Use RCM's existing authorized publication tools explicitly from the supervising chat. The worker receives no GitHub credential; Sandbox mode also has no route to GitHub.
- `DATA_DIR/agent-delegation` is private. Keep the task records and corresponding native session directories together if backing up (under `DATA_DIR/agent-delegation/sessions` in Sandbox or `RCM_WORKER_SCRATCH/agent-dsh` in Full Access). In dev-Harness mode, task records and the durable RCM-to-native session binding index remain in `DATA_DIR/agent-delegation` while DSH native history remains under the dev Harness home; the bridge state file stores only session-to-workspace bindings and never a transcript. Incomplete turns become `interrupted` on restart; they are not replayed. When DSH durably established a native conversation, the supervisor can request a new turn, or use a new session if the native log was not durably recorded. Admission is bounded at 1,024 records; when full, stop the service and archive old completed sessions **with all their task records**, preserving sessions still needed and the deduplication history the operator wants to retain. Disk quotas for the private data/workspace volumes are still recommended. No automated archive or purge runs.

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
