# Workspace model calls / 工作区模型调用

The model broker is opt-in and independent of the coding harness. It does not run an agent, select tools, read files, or send checkout contents automatically. It sends the exact caller-supplied `prompt` to the selected provider. Don't include secrets or project data you aren't authorized to send to that provider.

## MCP

Set `MODEL_BROKER_SOCKET=/run/remote-coding-mcp-models.sock` on the MCP service. In an authenticated, write-enabled OAuth session with an owned workspace, call `call_model` on the same MCP endpoint you use for that workspace:

```json
{
  "workspace_id": "ws_example",
  "model": "deepseek-v4.1-flash",
  "prompt": "Explain how to structure tests for an idempotent function.",
  "max_output_tokens": 256
}
```

- `deepseek-v4.1-flash` → DeepSeek's `deepseek-flash`, Anthropic Messages, thinking disabled.
- `gpt-6.2-sol` → the exact `gpt-6.2-sol` on a local CLIProxyAPI instance at `127.0.0.1:8317`, Chat Completions. The broker rejects a different returned model name rather than silently substituting it. Use a CPA setup that actually provides this model; do not point it at a generic alias fallback.

`max_output_tokens` defaults to 1024 and is forwarded to the provider as `max_tokens` (upstream implementations may differ in enforcement). Requests accept 16,384 UTF-16 units of prompt, return plain text only, and are not retried. The socket service caps starts at 12/minute (rolling, per broker) and concurrency at 4. These controls are not a billing quota; configure provider-side limits separately. Only a workspace owner with `mcp:write` can use the MCP tool. Anonymous, bearer-only and read-only clients cannot call it; preview does not advertise it. The active harness's coding tools are unchanged.

## Linux/systemd setup

The packaged `.socket` and `.service` units under `deploy/` assume the default MCP service group `remote-coding-mcp` and deployment symlink `/opt/remote-coding-mcp/isolated-current`. Adjust the unit copies if your layout differs. The model service runs under a distinct dynamic UID; only it receives the upstream keys, via systemd credentials. As root, provision single-line `0600`, root-owned key files at `/etc/remote-coding-mcp/model-deepseek-api-key` and `/etc/remote-coding-mcp/model-cpa-api-key`. Prefer model credentials dedicated to this broker, with provider budgets and rotation policy. Never add them to `isolated.env`, a workspace, or a command argument. After rotating a key file, restart `remote-coding-mcp-models.service` to reload it; the existing CPA and DeepSeek credentials must already be usable.

Install the units in `/etc/systemd/system`, reload systemd and `systemctl enable --now remote-coding-mcp-models.socket`; enable the `MODEL_BROKER_SOCKET` setting and redeploy the MCP service. The broker has no public HTTP listener. A healthy MCP server with model names in `/healthz` advertises configuration, **not** upstream availability; verify each alias with a real `call_model`. To disable, remove `MODEL_BROKER_SOCKET`, restart MCP, then disable/stop the model socket and service. Stop/restart the broker on MCP release changes so the activated worker uses the intended release.

### Standalone local testing (Linux and macOS)

The standalone broker accepts an absolute Unix socket path via `--socket` or `MODEL_BROKER_SOCKET`, in an existing, canonical `0700` directory owned by the broker user. It creates a `0600` socket and does not unlink existing paths; check that the old broker is stopped before removing a stale socket. Do not grant additional directory access with filesystem ACLs. Pass the provider credentials through private key files using `--deepseek-key-file` and `--openai-key-file` (the latter is the CPA key). Standalone mode is for trusted local testing; the broker and workspace must not share a user if you need key isolation. Windows named pipes are not supported without a verified private ACL. With socket activation, only the systemd-provided credential files are accepted.

### Full-access caveat

The socket is group-accessible to the RCM service user. In **full access**, workspace shells run as that same user: they can also call `POST /generate` over the socket with the same `model`, `prompt`, and `max_output_tokens` fields. The broker applies the same model allowlist and shared limits, but **cannot enforce OAuth workspace ownership on this direct local path**. Full access remains for trusted operators only. With sandboxed execution, do not mount this socket into the sandbox; use the authenticated MCP tool instead. The RCM worker's UID is not entitled to read the separate broker's keys in either mode.
