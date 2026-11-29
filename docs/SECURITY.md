# Security review and threat model

This document records the review that produced the current design. It applies to the `isolated` deployment profile; `development` is unsandboxed and must never be exposed.

## Assets and adversaries

Assets: the GitHub credential, OAuth client secrets and tokens, the control-plane state (workspace metadata, job logs, OAuth grants), workspace contents, and the host itself.

Adversaries considered: a remote unauthenticated caller, a client holding a stolen bearer token, and code executed by the model inside a workspace. The last one is assumed hostile: it may write any file in the checkout, including `.git` metadata, and may attempt to escape.

## Upstream starting point

The initial revision of this server ran `exec` in the control-plane process's identity, with the same `DATA_DIR` readable by worker commands, and pushed with the GitHub token from the worker-writable checkout. `core.hooksPath=/dev/null` does not constrain other Git configuration, so a worker could influence a credentialed push. The first design decision was therefore not to deploy that shape at all — not even "temporarily, read-only".

## Boundaries

1. **Execution.** Every command, file operation, and workspace Git invocation runs under `bubblewrap`: new user, PID, IPC, UTS and cgroup namespaces, no network namespace, all capabilities dropped, `--die-with-parent`, read-only `/usr` runtime, bounded `/tmp` and `/dev/shm`, and `no-new-privileges`. Only the selected checkout is mounted writable. The control plane's state directory is not mounted.
2. **Git publication.** The worker produces a pack of reachable objects for a captured commit. The broker imports it into a private bare repository with its own clean configuration (no system/global config, no hooks, no replace objects, strict `fsck`, bounded size and object count), verifies ancestry against the recorded base, and pushes one ref to exactly one server-assigned branch. The credential exists only in the broker's single credentialed transport child, via `--config-env` for the exact canonical repository URL, with redirects disabled. Force-push, tags, submodules, and protected branches are refused.
3. **Authorization.** The OAuth client registration is the principal. Workspace and job ownership is checked on every call, and "not yours" is reported the same as "does not exist". Read-only scopes cannot register write tools.
4. **OAuth.** Strict redirect parsing (exact scheme/host/port, no userinfo, no fragment, no pre-bound callback parameters), one-time approval bound to client, callback, scope and PKCE challenge, `client_secret_basic`/`client_secret_post` verification on code exchange, refresh and revocation, hashed storage of secrets and tokens, bounded clients/codes/grants, unknown-state fail-closed behavior, and rate limiting on enrollment.
5. **Input handling.** Authentication precedes body parsing; request bodies, connections, headers and timeouts are bounded; internal exception text is not reflected. File tools are bounded and resumable; edits are atomic and size-limited; job logs are capped and report discarded bytes explicitly.

## Residual risks

- A bearer token is a direct capability. There is no per-request proof that the caller is the client the operator approved. Protect tokens; revoke unused clients.
- The sandbox shares the host kernel. It is strong isolation, not a virtual machine. Keep the host patched, and keep the service user unprivileged.
- A compromised control plane has the GitHub credential. That is inherent to a self-hosted server with push access; restrict the credential to the repositories you intend to expose.
- Tokens are read from disk on each verification without a per-request cache, which bounds memory but costs I/O.
- Enrollment rate limiting is per-process and in-memory. It accepts a client address from a loopback peer only (`X-Real-IP` or `CF-Connecting-IP`), so a local proxy or `cloudflared` must be the sole loopback client; anything else talking to the port can appear as any address.
- The Chrome-based check covers only the cross-origin redirect of the legacy consent form. A live Gemini client flow is not covered by automated tests.
- Binary files can be scanned by `grep`; control characters are escaped, but content from binary files may still be surprising.

## Fixed versus deferred

Fixed in this repository: unsandboxed execution, credentialed push from worker metadata, pre-authentication body parsing, prefix-based redirect matching, unverified client secrets, ignored scopes, plaintext token storage, unbounded reads/greps/logs, and the mismatched build entry point.

Deferred by design: multi-tenant object-level authorization beyond per-client isolation, incremental Git baselines for very large repositories, dependency installation inside the sandbox, and per-request attestation of the OAuth client.
