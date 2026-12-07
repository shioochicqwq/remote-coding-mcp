# Antigravity delegation via the existing Remote origin

The optional `antigravity` adapter uses DSH Remote's AGY HTTPS API (3.17.2-alpha.12). RCM does not start a second AGY process, copy Google credentials, or implement another agent loop. Existing DSH remains the default when configured. AGY Remote retains native session ownership, model selection, permissions and context compaction.

## Owner configuration

Enable only on the isolated manual OAuth control plane with an explicit client-ID allowlist. Use a TLS-verified HTTPS origin; no redirects are followed. A locally trusted CA or the service's self-signed certificate can be provided via `AGENT_AGY_REMOTE_CA_FILE`. Do not disable TLS verification. Supply the token to the RCM control service via an administrator-provisioned private file or systemd `LoadCredential=agy-remote-token:/path/to/token`, never via MCP arguments, repository files, or worker environment.

```ini
AGENT_AGY_REMOTE_URL=https://remote.example.org/agy/m
AGENT_AGY_REMOTE_WORKSPACE_ROOT=/home/dev/rcm-workspaces
AGENT_AGY_REMOTE_MODELS=native-default
AGENT_AGY_REMOTE_DEFAULT_MODEL=native-default
AGENT_AGY_REMOTE_CLIENT_IDS=<trusted-OAuth-client-ID>
# Optional if not using the systemd credential named agy-remote-token:
# AGENT_AGY_REMOTE_TOKEN_FILE=/absolute/private/token-file
# Optional for the loopback HTTPS origin with a private CA:
# AGENT_AGY_REMOTE_CA_FILE=/absolute/trusted/remote-cert.pem
```

The workspace root is the AGY owner-visible root of the same RCM checkouts, not the coordinator's potentially different mount path. Verify this mapping and owner access before enabling. New sessions use only an owned checkout; the returned session cwd is verified. Adopted sessions retain their native cwd. `native-default` retains AGY's model; explicit model IDs must come from the installed AGY catalog and are verified against the session config. Adoption does not change the model.

## MCP usage

- `agent_capabilities` advertises `antigravity` only for the authorized client.
- `agent_submit({workspace_id, harness:"antigravity", prompt})` creates an AGY Remote session in that workspace and submits a turn.
- `agent_dev_sessions({harness:"antigravity"})` lists existing AGY Remote sessions (metadata only; running/blank are unknown with the current list API). `agent_adopt({harness:"antigravity", native_session_id})` binds one without changing cwd or model. `agent_message` continues it. AGY session IDs here are Remote logical IDs, not internal ACP generation IDs.
- `agent_status` reads sanitized progress and final report; approval and questions remain interactive in Remote. No RCM auto-approval. A lost send response is resolved through the receipt rather than resending blindly.
- `agent_cancel` requests native stop after identifying the delegated turn. The existing Remote stop API is session-scoped, not atomically turn-scoped; avoid simultaneous new turns from the phone while cancelling. Unconfirmed network/stop outcomes are reported. RCM never claims completion without the matching turn/end event.
- Existing DSH task dispatch remains the default. AGY-only configurations are also supported with the same OAuth profile and allowlist.

## Deployment and acceptance

Build the updated RCM release, provision the token and allowlist on the control service, verify AGY Remote authentication and API version, and perform the usual idle-service deployment/restart with rollback. No second AGY service or new public listener is required. Reconnect the MCP client to refresh tools. Smoke-test a disposable workspace with the real model, check its session in Remote, then continue a pre-existing idle session. The automated HTTPS fixture covers send/receipt, cwd, model, authorization, binding/continuation, cancellation, restart and DSH coexistence. It is not a production or live model test.
