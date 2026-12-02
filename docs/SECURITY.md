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
3. **Authorization.** The OAuth client registration is the principal. With the default `WORKSPACE_SHARING=all`, every registered client can use every workspace; `WORKSPACE_SHARING=explicit` restricts each checkout to its owner plus administrator-issued grants. Unregistered principals reach nothing. Job logs and controls remain private to the job initiator. Unauthorised and nonexistent objects return the same error; a grant does not elevate read-only OAuth scopes.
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

Deferred by design: general multi-tenant roles and delegated sharing beyond administrator-managed workspace grants, incremental Git baselines for very large repositories, dependency installation inside the sandbox, and per-request attestation of the OAuth client.

## Clarifications for 0.2.0

This section is additive. It records new boundaries introduced after the review above; the review itself and its residual risks still apply.

### Package registry egress (`exec` with `network: 'dependencies'`)

The sandbox network namespace is still unshared, and the default path is still "no network". A new per-call option lets one `exec` opt into a restricted egress path:

- The control plane listens on a per-job UNIX socket at `<DATA_DIR>/egress/<job_id>.sock` (directory `0700`, socket `0600`, outside every workspace) and mounts it read-only at `/runtime/egress.sock`.
- An in-sandbox launcher starts a loopback-only bridge on `127.0.0.1:8899` and forwards connections to that socket. If the bridge cannot start, the command is never run.
- The control-plane proxy accepts only `CONNECT host:443` and absolute-URL plain HTTP on port 80, resolves DNS itself, and refuses any resolved address in loopback, private, link-local, CGNAT, unique-local, multicast, reserved, documentation, or IPv4-mapped ranges.
- The allowlist is exact-hostname or label-boundary subdomain matching. Defaults: `registry.npmjs.org`, `registry.yarnpkg.com`, `pypi.org`, `files.pythonhosted.org`. `DEPENDENCY_ALLOW_HOSTS` replaces the list; an empty value disables the mode; an invalid entry fails startup.
- TLS is never terminated: the proxy is a raw byte pipe, so the client still verifies the registry certificate.
- Per-job limits: 256 MiB transferred, 256 connections, 32 concurrent connections, 30 s connect timeout, 120 s idle timeout. Diagnostics carry hostnames only, never paths.

What this does not change: there is no general internet access, no GitHub access, and no host networking; the proxy is not reachable from the sandbox except through the mounted socket. What it does introduce:

- **Exfiltration channel.** A hostile client with `mcp:write` can already run commands; with this option it can send arbitrary bytes to an allowlisted registry host or one of its subdomains (for example as a request path or a package upload). The allowlist narrows the destination but does not eliminate covert exfiltration. Treat write-scoped clients as able to reach those hosts.
- **Validation is partial.** npm install has been exercised end to end. The PyPI hosts are allowlisted and TLS-reachable, but pip is not installed or tested in this release. Do not treat Python dependency installation as validated.

### Full access mode

`rcm setup --full-access` writes `EXEC_BACKEND=local` and `ALLOW_UNSANDBOXED_EXEC=1`. This is an explicit decision to remove the execution boundary documented in "Boundaries" item 1:

- Commands and file tools run as the `remote-coding-mcp` service user on the host network, with the workspace volume writable.
- OAuth, per-client workspace ownership, the OAuth client registry, and the trusted Git broker remain enforced. The credential separation and the broker's object handoff still apply.
- Kernel-level isolation, the private network namespace, the read-only system mounts, and the sandbox resource limits do not apply.
- The service refuses `EXEC_BACKEND=local` without `ALLOW_UNSANDBOXED_EXEC=1`; the pair is required and is never inferred. `rcm setup --sandboxed` removes the flag again.
- `rcm doctor` reports this as `WARN`, not `PASS`: a clean doctor result does not mean the host is sandboxed.

This mode is for a trusted single-operator host where the sandbox cannot run. It is not equivalent to the isolated profile, and the blast-radius claim in the review above does not hold under it.

### `exec` working directory

`cwd` is resolved with `realpath` against the checkout before any process starts. Absolute paths, `.`/`..` segments, backslashes, missing paths, non-directories, and symlink escapes are rejected. In the sandbox it becomes `--chdir /workspace/<cwd>`; it cannot move execution outside the mounted checkout.

### Workspace leases and operator commands

- Each workspace has one lease namespace: concurrent readers, one exclusive writer for a job, publish, sync, or purge. Leases are FIFO, non-reentrant, time out after 60 seconds, and are released on error. A second writer is refused rather than queued indefinitely.
- `rcm workspace clean` is a host-local operator command. It reads the control-plane state directly, refuses checkouts outside `WORKSPACE_DIR` and symbolic links, refuses a dirty tree unless `--force`, and now also refuses any workspace with a running job (even under `--force`).
- `node dist/src/index.js workspace ...` is the control-plane lifecycle path. It additionally requires a clean tree and a HEAD contained in the published assigned branch before deleting, prunes job logs, and never deletes a workspace with a running job.
- Neither command authenticates callers: they are operator tools, like `oauth-client`, and assume host access as the service user or root. Do not expose them as network services.

### Verification scope for this release

- Protocol-level verification: OAuth discovery, PKCE exchange, refresh and revocation, 18 tools, `TextContent`-only output, static schemas with annotations, anonymous `401`, `GET /mcp` `405`, and the isolated workspace workflow.
- Not verified by automated tests: a live Gemini app connection against Google's production flow, writes to a real GitHub remote, very large repositories, Windows/macOS hosts, Docker Compose, and pip-based dependency installation.
- Start with one read-only tool call (`list_workspaces`) from the real client before enabling write workflows.

### Update to the deferred list

Dependency installation inside the sandbox is no longer wholly deferred: the opt-in registry-proxy path above provides a restricted form of it. Incremental Git baselines for very large repositories and per-request attestation of the OAuth client remain deferred.

### Auditing which mode is running

`GET /healthz` reports `deployment_profile`, `exec_backend`, and `isolation` (`sandbox` or `none`) alongside the version. `rcm status` and `rcm doctor` read the same env file and surface the isolation state; `rcm update` refuses to keep an update whose restarted service reports a different `exec_backend` than the one configured. Use these fields, not the presence of a unit file, to decide whether a host is actually sandboxed.
