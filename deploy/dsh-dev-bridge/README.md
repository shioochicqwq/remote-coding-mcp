# Existing dev DSH Web delegation bridge

This opt-in adds a narrow handoff from Remote Coding MCP to an already running DSH Web Harness under the operator's Unix account. It is for a host where the dev account owns the DSH profile and native approval UI. It is not a multi-tenant boundary.

## Topology

```
RCM control service (remote-coding-mcp)
  └─ /run/rcm-dev-agent/bridge.sock      root-created socket, dev:remote-coding-mcp 0660
       └─ rcm-dev-agent.service          root socket proxy
            └─ /home/dev/.dsh/run/rcm-dev-agent.sock   dev-only plugin socket
                 └─ plugin.mjs             existing dev DSH Web process
                      ├─ sessionController.create/prompt/state
                      └─ native owner approval UI
```

The RCM service never receives the DSH Web token, a model key, or GitHub credentials. `plugin.mjs` has no model client; it uses the profile's existing model and approval configuration. The bridge creates a Session for an RCM workspace ID or explicitly binds an existing ordinary session to that workspace, rejects subagent/blank/busy sessions, and reports bounded sanitized events. Binding uses DSH's `workingDirectory.set` on the same native session, so native history and identity are preserved; no transcript is copied and no source session is deleted. It does not call the approval service.

## Workspace visibility

The dev Harness needs a writable view of the RCM workspace volume in which files written by dev are mapped back to the control UID. The provided `rcm-dev-workspaces.service` creates this one-way indirection:

```
source: /var/lib/remote-coding-mcp-isolated/workspaces
view:   /home/dev/rcm-workspaces
        mount --bind --map-users 997:1000:1 --map-groups 988:1000:1
```

It is a host's authorized view, not a new secret store. The whole workspace volume is visible to the dev account; do not enable this mode if the dev account is not trusted with all RCM workspaces. Ordinary file tools and `exec` remain under the separate worker account.

## Install

1. Copy this directory to `/home/dev/.dsh/rcm-dev-agent-bridge/` (same UID as the DSH Web service) and keep the relative `plugin.mjs` import in `cordis.yml`.
2. Install `rcm-dev-workspaces.service`, `rcm-dev-agent.socket`, and `rcm-dev-agent.service` under `/etc/systemd/system`; enable the workspace view and socket. `rcm-dev-agent.socket` is the only endpoint RCM can see.
3. Add the user drop-in `dsh-web-devsg-bridge.conf` to the existing Web service. It only appends `--patch /home/dev/.dsh/rcm-dev-agent-bridge/cordis.yml`; keep the existing `start-web.sh` environment and credential loading.
4. In the RCM service drop-in remove the managed `AGENT_DSH_RUNTIME_DIR`, `AGENT_DSH_NODE_PATH`, `AGENT_DSH_MESSAGES_URL`, `AGENT_DSH_MODELS`, `AGENT_DSH_MODEL_KEY_FILE`, `AGENT_DSH_CPA_PATH`, and `LoadCredential=agent-model-key` entries. Add:

```dotenv
AGENT_DSH_BRIDGE_SOCKET=/run/rcm-dev-agent/bridge.sock
AGENT_DSH_BRIDGE_MODELS=deepseek-flash,gpt-6.2-sol
AGENT_DSH_BRIDGE_DEFAULT_MODEL=deepseek-flash
```

5. Restart the dev DSH Web service only after confirming no unsaved interactive work. Restart RCM. `agent_submit` without a session creates a dedicated DSH Session. To hand work back to an existing conversation, list it with `agent_dev_sessions`, then call `agent_adopt` with an explicitly owned `workspace_id` and its native session ID. Both tools require the OAuth client to be listed in `AGENT_DSH_SESSION_CLIENT_IDS`; `agent_adopt` additionally requires `mcp:write` and workspace ownership. The bridge binds that same session to the canonical workspace checkout and preserves its history; it reports the actual native provider/model and never switches it. The owner must open the session in DSH Web to answer approvals. Reusing the same native session is allowed only through the same RCM opaque session ID and only while it is idle.

Set `AGENT_DSH_SESSION_CLIENT_IDS` on RCM to a comma-separated allowlist when a specific trusted OAuth client needs the read-only `agent_dev_sessions` metadata tool. The tool returns native session IDs, cwd, workspace mapping, timestamps, running/live flags, title and last model. The same allowlist gates both listing and `agent_adopt`. Listing defaults to hiding subagent, blank, and temporary (`/tmp`, `/var/tmp`, `/dev/shm`) sessions; `include_subagent`, `include_blank`, and `include_temporary` opt in. `limit`/`offset` page over the complete filtered set through `total`/`next_offset`. It never returns prompts, transcripts, tool output or credentials. The cwd is informational and is not workspace authorization. It is not registered for clients outside the allowlist.

The plugin's `permissionPreset` setting is intentionally omitted in `cordis.yml`; new Sessions inherit the dev profile's native preset. `approvalPolicy: ask` means the bridge does not grant escalation. The owner Web answerer remains the only approval path.

## Verification

- `node deploy/dsh-dev-bridge/plugin.test.mjs` exercises filtered pagination, explicit workspace binding, same-native-session continuation, turn error details/redaction, tool events, completion and cancellation with a mock Harness.
- `node --test dist/tests/dev-bridge.test.js dist/tests/dev-bridge-plugin.test.js` checks the RCM adapter and plugin fixture.
- The live disposable test used the real DSH Web process with a deterministic Anthropic-compatible model fixture; it verified a real DSH Session, a real Bash tool call, native approval remaining pending, cancellation, and same-native-session continuation. Do not treat that fixture as a real-provider acceptance.

## Failure and rollback

If the socket is unavailable, RCM returns a task failure; it does not fall back to a dev UID exec path. If the native session list fails, the bridge returns the underlying sanitized error code/message (for example `EACCES` for an unreadable DSH session directory) instead of replacing every cause with a generic message. Repair only the operator-approved DSH storage ownership issue; do not change permissions from RCM. If the plugin or proxy fails, stop the RCM bridge setting and remove the user drop-in, then restart the dev Web service with its backed-up unit. Do not remove the dev DSH sessions or RCM workspace data. The bridge cannot grant approvals, so a rejected approval remains a DSH result.
