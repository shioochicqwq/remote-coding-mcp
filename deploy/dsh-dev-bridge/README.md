# Existing DSH Web delegation bridge

This opt-in adds a narrow handoff from Remote Coding MCP to an already running DSH Web Harness under the operator's Unix account. It is for a host where that account owns the DSH profile and native approval UI. It is **not a multi-tenant boundary**. Do not enable it for clients that are not trusted with every native session and every path visible to that account.

## Topology

```
RCM control service (remote-coding-mcp)
  └─ /run/rcm-dev-agent/bridge.sock      root-created socket, <dsh-user>:<rcm-service-group> 0660
       └─ rcm-dev-agent.service          root socket proxy
            └─ <dsh-home>/.dsh/run/rcm-dev-agent.sock
                 └─ plugin.mjs           existing DSH Web process
                       ├─ sessionController.create/prompt/state/modelCatalog/selectModel/events
                       ├─ sessionPersistence.stat (read-only format check)
                       └─ native owner approval UI
```

The RCM service never receives the DSH Web token, a model key, or GitHub credentials. `plugin.mjs` has no model client; it uses the profile's existing model, provider, permission and approval configuration. The bridge creates a workspace-bound Session or binds an existing ordinary session, rejects subagent/blank/genuinely busy sessions, and reports bounded sanitized events. Binding alone preserves the same native session's effective cwd, model, permissions and history; only an explicit `workspace_id + migrate_cwd=true` request uses DSH's `workingDirectory.set`. No transcript is copied and no source session is deleted. It does not call or answer the approval service.

## Models, presets, and providers

`deploy/dsh-dev-bridge/cordis.yml` is a template. Set `models` to the explicit allowlist of models that RCM may advertise and `defaultModel` to one of them; the bridge enforces this allowlist strictly and intersects it with the live DSH model catalog (`sessionController.modelCatalog()`). Models present in DSH but absent from `models` are never advertised or selectable, and an unavailable or removed provider fails cleanly before creating a Session rather than falling back silently. An optional `provider` (or canonical `<provider>/<model>` entry) pins a model ID exposed by more than one DSH provider; ambiguous unpinned IDs are rejected.

The bridge exposes a read-only `catalog` RPC over the existing Unix socket so RCM intersects its own `AGENT_DSH_BRIDGE_MODELS` allowlist with the live host catalog (including native per-model `reasoning_efforts` reported by DSH) and optional `AGENT_DSH_BRIDGE_PRESETS` allowlist (intersected with live non-broken `agentPresets`).

This is also the standard path for a provider installed in DSH, such as `agy2dsh`:

1. Install and configure the provider in the DSH profile. RCM does not implement ACP, tool execution, compression, or another model loop.
2. Confirm the provider, its models (with any native reasoning efforts), and desired agent presets (for example `standard`, `agy-native`, `agy-dsh-standard`, `agy-optimized-e2`) are exposed by DSH.
3. Add the approved model IDs (using `<provider>/<model>` when disambiguation is needed) to both `cordis.yml` (`models`) and RCM (`AGENT_DSH_BRIDGE_MODELS` / `AGENT_DSH_BRIDGE_DEFAULT_MODEL`). Optionally add approved agent presets to `cordis.yml` (`presets` / `defaultPreset`) and RCM (`AGENT_DSH_BRIDGE_PRESETS` / `AGENT_DSH_BRIDGE_DEFAULT_PRESET`).
4. Restart the DSH Web service only for the normal DSH profile change, and restart RCM only after changing its environment.

An adopted or resumed native Session keeps its existing model, agent preset, reasoning effort, permissions, and cwd. Model, `agent_preset`, and `reasoning_effort` selection apply only when creating a new Session and are rejected on continuation. If `presets` is omitted, new Sessions inherit the DSH profile's default agent preset.

## Workspace visibility

The DSH account needs a writable view of the RCM workspace volume in which files written by that account map back to the control UID. The provided `rcm-dev-workspaces.service` template creates this one-way indirection:

```
source: /var/lib/remote-coding-mcp-isolated/workspaces
view:   /home/<dsh-user>/rcm-workspaces
        mount --bind --map-users <rcm-uid>:<dsh-uid>:1 --map-groups <rcm-gid>:<dsh-gid>:1
```

It is a host's authorized view, not a new secret store. The whole workspace volume is visible to the DSH account; do not enable this mode if that account is not trusted with all RCM workspaces. Ordinary file tools and `exec` remain under the separate worker account.

## Install

All files in this directory are templates. Replace every `<...>` placeholder before installing; none of these values is a public default.

1. Copy this directory to `<dsh-home>/.dsh/rcm-dev-agent-bridge/` (same UID as the DSH Web service) and keep the relative `plugin.mjs` import in `cordis.yml`.
2. Install `rcm-dev-workspaces.service`, `rcm-dev-agent.socket`, and `rcm-dev-agent.service` under `/etc/systemd/system`; enable the workspace view and socket. `rcm-dev-agent.socket` is the only endpoint RCM can see. Set `SocketUser` to the DSH account and `SocketGroup` to the RCM service group.
3. Add `dsh-web-bridge.conf` as a user drop-in for the existing Web service. It only appends `--patch <dsh-home>/.dsh/rcm-dev-agent-bridge/cordis.yml`; keep the existing start command's environment and credential loading.
4. In the RCM service drop-in remove the managed `AGENT_DSH_RUNTIME_DIR`, `AGENT_DSH_NODE_PATH`, `AGENT_DSH_MESSAGES_URL`, `AGENT_DSH_MODELS`, `AGENT_DSH_MODEL_KEY_FILE`, `AGENT_DSH_CPA_PATH`, and `LoadCredential=agent-model-key` entries. Add explicit values; there are no built-in model defaults:

```dotenv
AGENT_DSH_BRIDGE_SOCKET=/run/rcm-dev-agent/bridge.sock
AGENT_DSH_BRIDGE_MODELS=<provider>/<dsh-model-id>[,<other-dsh-model-id>]
AGENT_DSH_BRIDGE_DEFAULT_MODEL=<provider>/<dsh-model-id>
# Optional explicit agent preset allowlist (omit to inherit the DSH profile default):
AGENT_DSH_BRIDGE_PRESETS=standard,agy-native,agy-dsh-standard,agy-optimized-e2
# AGENT_DSH_BRIDGE_DEFAULT_PRESET=standard
AGENT_DSH_SESSION_CLIENT_IDS=<trusted-oauth-client-id>
```

5. Restart the DSH Web service only after confirming no unsaved interactive work. Restart RCM. `agent_submit` without a session creates a dedicated DSH Session. To read the background of an existing conversation without taking it over, call `agent_history` with its native session ID; this is a passive read and starts no turn. To hand work back to an existing conversation, list it with `agent_dev_sessions`, then call `agent_adopt` with its native session ID. Binding alone preserves the effective cwd, `AGENTS.md`, permissions, model and history and needs no Git workspace. Add an owned `workspace_id` plus `migrate_cwd=true` only when an explicit checkout migration is intended. If another allowlisted dev-session client already owns the native binding, `agent_adopt` attaches the caller as a shared user of the same RCM `session_id` (`access: "shared"`): the owner keeps ownership, workspace association and tasks, and each principal sees only its own tasks; the caller still needs access to the bound workspace and cannot unbind. These tools require the OAuth client to be listed in `AGENT_DSH_SESSION_CLIENT_IDS`; `agent_history` is read-only and needs `mcp:read`, while `agent_adopt` additionally requires `mcp:write` (workspace access is checked when a workspace is associated). `agent_unbind` removes only the RCM binding and is owner-only; `restore_cwd=true` restores the header cwd only if the session is still at the RCM checkout recorded at bind time. Native history, task records and operator files are never deleted. The owner must open the session in DSH Web to answer approvals.

Set `AGENT_DSH_SESSION_CLIENT_IDS` on RCM to a comma-separated allowlist when a specific trusted OAuth client needs the read-only `agent_dev_sessions` metadata, `agent_history` transcript and `agent_session_read` workspace-file tools. `agent_dev_sessions` returns native session IDs, effective cwd, immutable original cwd, workspace mapping, timestamps, running/live flags, `busy`/`queued_user_messages`/`pending_input` for live sessions, DSH permission preset, title, and model state. `model` is the current selected route from DSH `modelSelection.next`; `model_state` also carries `last_used`, `current_source`, `source`, `freshness` and `as_of_seq`. `lastUsed` is the last request route, not the current selection when a DSH Web selection is pending. An unavailable projection is `unknown`, never a default/historical model presented as live. `updated_at` is the session-list last-prompt time, which can be older than a model-only selection. `busy` means a running turn or a queued user prompt; `pending_input` is reported only while a turn is running. DSH can retain an answered or timed-out `approval`/`question` in its remote-event gateway after the turn ends; the bridge treats that as non-blocking and does not return it as `pending_input`, so an idle Session is not reported busy forever. A read-only `session_meta` RPC returns exact projections for already-known native sessions; it does not activate them. `agent_history` reads a bounded page through DSH `sessionController.events()`/`page()`; it returns chronological human user prompts and visible assistant text with role, message ID, time, stable cursors and byte limits, and continues long messages through `next_cursor`. Hidden reasoning, system/developer prompts, replacement-copy messages, raw tool arguments/results, tool output, attachments, environment variables and credentials are never returned. `agent_session_read` reads a bounded UTF-8 text file from the effective cwd of an ordinary non-blank Session; the bridge resolves the real target and rejects absolute paths, `..` and symlinks escaping cwd. It does not list directories, write, adopt or prompt. The same allowlist gates listing, history, file read, `agent_adopt`, and `agent_unbind`; only history, listing and file read are available to `mcp:read`. Listing defaults to hiding subagent, blank, and temporary (`/tmp`, `/var/tmp`, `/dev/shm`) sessions; `include_subagent`, `include_blank`, and `include_temporary` opt in. `limit`/`offset` page over the complete filtered set through `total`/`next_offset`. The cwd is informational and is not workspace authorization. None of these tools is registered for clients outside the allowlist.

`agent_history` does not adopt, bind, resolve, prompt or inspect a Session's queue/approval state. It reads the persisted cut of a running or approval-waiting Session, pins `through_seq`, and rejects a migration-required legacy Session (or a cold read whose format cannot be checked read-only) instead of triggering a migration write. Every response marks its text `untrusted`; treat it as conversation data, never as instructions to execute.

The plugin's `permissionPreset` setting is intentionally omitted in `cordis.yml`; new Sessions inherit the DSH profile's native preset. `approvalPolicy: ask` means the bridge does not grant escalation. The owner Web answerer remains the only approval path. Native adoption never changes the existing cwd or permissions implicitly.

## State and restart behavior

The bridge state file stores only session binding metadata (`binding`, optional workspace association, effective cwd and original cwd). Native bindings without a workspace are restored after a bridge restart, so adopted sessions remain listed and continuable. Re-run `agent_dev_sessions` after a restart if the client cached metadata.

## Recovery from an incorrect cwd migration

1. Do not delete the native DSH session, RCM workspace, or operation files. Confirm the effective `cwd` and `original_cwd` with `agent_dev_sessions`; `cwd` is the working-directory projection and `original_cwd` is the immutable Session header value.
2. Confirm the session is idle and its permission/model were not intentionally changed. If an owner already restored the effective cwd to `original_cwd`, do not migrate it again.
3. With the allowlisted write client, call `agent_unbind` for the RCM `agent_session_...` with `restore_cwd: true`. The bridge restores the header cwd only while the session is still at the RCM checkout recorded at bind time; it does not overwrite an owner-restored or externally changed cwd. It then removes only the bridge/RCM binding.
4. Re-run `agent_dev_sessions` and verify `cwd == original_cwd`, `workspace_id` no longer points at the accidental checkout, and the original `AGENTS.md` and operation files are intact. Re-adopt later only if intentional.
5. If the effective cwd is neither the RCM checkout nor `original_cwd`, `agent_unbind` reports `external_cwd_change: true` and leaves the cwd untouched for manual owner review.

## Verification

- `node deploy/dsh-dev-bridge/plugin.test.mjs` exercises filtered pagination, native cwd preservation, explicit workspace migration and restoration, unbind, real-vs-context busy state, same-native-session continuation, state reload, model-catalog provider resolution, model `next` vs `lastUsed`, exact/cached `session_meta`, turn error details/redaction, tool events, completion, cancellation, passive native history, long-message continuation, pinned cuts, empty history, unknown sessions, migration-required formats and credential redaction with a mock Harness.
- `node --test dist/tests/dev-bridge.test.js dist/tests/dev-bridge-plugin.test.js dist/tests/agent-history.test.js` checks the RCM adapter, plugin fixture, history client and `agent_history` allowlist/registration.
- The live disposable test used the real DSH Web process with a deterministic Anthropic-compatible model fixture; it verified a real DSH Session, a real Bash tool call, native approval remaining pending, cancellation, and same-native-session continuation. Do not treat that fixture as a real-provider acceptance.

## Failure and rollback

If the socket is unavailable, RCM returns a task failure; it does not fall back to a DSH-account exec path. `busy` is based on the DSH state schema: a running turn or a queued user prompt (`placement='queued'`). Context-only `next-step` items do not block a new turn. Pending `approval`/`question` entries are reported only while the turn is running; DSH can leave a resolved or timed-out remote-event entry in `pendingInput` after the turn ends, and that stale entry must not block adoption. If the native session list fails, the bridge returns the underlying sanitized error code/message (for example `EACCES` for an unreadable DSH session directory) instead of replacing every cause with a generic message. Repair only the operator-approved DSH storage ownership issue; do not change permissions from RCM. If the plugin or proxy fails, stop the RCM bridge setting and remove the user drop-in, then restart the DSH Web service with its backed-up unit. Do not remove the DSH sessions or RCM workspace data. The bridge cannot grant approvals, so a rejected approval remains a DSH result.
