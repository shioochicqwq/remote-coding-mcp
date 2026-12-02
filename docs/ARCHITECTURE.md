# Architecture

This document describes the `isolated` deployment profile, which is the production shape. `development` and `preview` reuse the control plane without the intended security boundary; they are not covered here except where noted.

The isolated profile has one explicit exception: `EXEC_BACKEND=local` together with `ALLOW_UNSANDBOXED_EXEC=1` enables full-access mode, where the control plane and the trusted Git broker stay the same but `exec` and the file tools run as the service user with host networking and no `bubblewrap`. It is opt-in, reported as a `WARN` by `rcm doctor`, and not equivalent to the sandboxed profile.

## Two planes

**Control plane** — one Node.js process. It owns the HTTP listener (loopback only), OAuth 2.1 endpoints, the on-disk state store, the workspace manager, the job manager, the GitHub API client, and the trusted Git broker. It holds the GitHub credential and the OAuth client registry path.

**Execution plane** — `bubblewrap` children spawned per operation. Every `exec`, every file tool call, and every workspace Git read runs in its own short-lived sandbox with no GitHub credential, no control-plane state mounted, and no host network. Nothing the worker writes is trusted by the broker.

`exec` with `network: 'dependencies'` does not add host networking to a sandboxed job. The sandbox keeps its unshared network namespace; the control plane listens on a private UNIX socket under `DATA_DIR/egress/`, that socket is bind-mounted read-only into the child, and an in-sandbox launcher starts a loopback-only bridge on `127.0.0.1:8899` that forwards each connection to the socket. The proxy on the control-plane side accepts only allowlisted package registry hosts, resolves DNS itself, refuses loopback/private/link-local/CGNAT/ULA targets, and tears the socket down when the job ends.

With `EXEC_BACKEND=local` (full access) the same proxy and allowlist are used, but the host process binds a loopback TCP bridge for the job and injects `HTTP(S)_PROXY`/`ALL_PROXY` plus the `npm_config_*` equivalents. That makes ordinary package managers registry-only, yet it is **advisory**: full access keeps host networking, so a command that ignores the proxy variables is not blocked. Treat it as a guard against accidental internet use in trusted workspaces, not as a boundary.

```
                 ┌────────────────────────────────────────────┐
  MCP client ──▶ │ HTTPS ingress (Caddy / Cloudflare Tunnel)  │
  (OAuth 2.1)    └───────────────────┬────────────────────────┘
                                     │ loopback HTTP
                 ┌───────────────────▼────────────────────────┐
                 │ Control plane (one Node process)           │
                 │  /mcp + /oauth/* + /healthz                │
                 │  OAuth service · StateStore                │
                 │  WorkspaceManager · JobManager             │
                 │  GitHubClient · GitBroker                  │
                 └───────┬──────────────────────┬─────────────┘
                         │ spawn per op         │ credential only
                 ┌───────▼──────────┐   ┌───────▼──────────────┐
                 │ bubblewrap child │   │ Git broker transport │
                 │ workspace / + /  │   │ private bare repo    │
                 │ no creds, net off│   │ push one assigned    │
                 └──────────────────┘   └──────────────────────┘
```

## Workspace layout

```
WORKSPACE_DIR/
  ws_<24 hex>/                 # per-workspace root, mode 0700
    checkout/                  # the only host directory mounted into the sandbox

DATA_DIR/
  state/workspaces.json        # workspace records (owner, repo, branch, base commit)
  state/jobs.json              # job records and status
  logs/jobs/job_<24 hex>.log   # retained command output, mode 0600
  egress/job_<24 hex>.sock     # per-job dependency proxy socket, mode 0600, removed with the job
  git-broker/transfer-*/       # ephemeral broker staging, removed after each exchange
```

`WORKSPACE_DIR` must differ from `DATA_DIR`; the isolated startup check refuses a shared path. The workspace record is the only join between a client principal, a repository, an assigned task branch, and a checkout directory. `checkout` is mounted read-write for `write`, `batch_edit`, `exec`, and the broker's clone/sync, and read-only for `read`, `grep`, `workspace_status`, and the outbound object pack in `push_branch`.

## Job lifecycle

```
exec ──▶ gate: pending + running < MAX_CONCURRENT_JOBS
     ──▶ resolve cwd against the checkout with realpath (no "..", no absolute path, no symlink escape)
     ──▶ validate network mode (dependencies requires isolated + sandbox + a non-empty allowlist)
     ──▶ acquire the workspace write lease (one writer per workspace)
     ──▶ create log file, status=running
     ──▶ start the egress proxy and socket when network='dependencies'
     ──▶ spawn sandbox child (detached process group)
     ──▶ append stdout/stderr, stop at the 2 MiB log cap (output_capped=true)
     ──▶ child close ──▶ succeeded | failed | timed_out | cancelled
     ──▶ close the egress socket, release the lease
     ──▶ readJobWindow(job_id, cursor) returns one byte-bounded page
```

- Workspaces use one lease namespace. Reads take shared leases; a job, publish, sync, or purge takes an exclusive lease that waits for readers to drain and blocks new ones. Leases are FIFO, non-reentrant, time out after 60 seconds, and are always released on error. A second write attempt reports `Workspace has an active operation; retry after it completes.`

- `exec` waits at most `sync_wait_ms` (default 3000, max 30000) and never terminates the job by waiting.
- `job_status` reads from a byte cursor. A page boundary never splits a UTF-8 sequence; the incomplete tail is deferred to the next page. `has_more` means retained bytes remain unread; `output_capped` means bytes were discarded at the 2 MiB cap.
- `job_status` with `cancel=true` sends `SIGTERM` to the process group and `SIGKILL` after two seconds.
- On service start, any job still marked `running` is rewritten to `interrupted`. It is never reported as `succeeded`.
- The write lease is released only when the job finishes, so concurrent edits to a workspace with an active job are rejected.

## Git object handoff

The broker never reads the worker's Git configuration, refs, object directory, or remote. In full-access mode the worker-side Git commands run on the host under a fixed clean environment instead of inside `bubblewrap`; the broker-side validation and the single-ref push are identical.

**Clone / `open_workspace`**

1. The broker runs `git clone --bare --no-local` into a private staging directory using a fixed clean configuration (no system or global config, no hooks, no replace objects, no submodules, redirects disabled).
2. It resolves the requested base to a commit and reads at most `MAX_REFS` (1024) `refs/heads` and `refs/tags`.
3. `git pack-objects --stdout` produces a pack bounded to 32 MiB.
4. The worker runs `git init`, `git index-pack --strict`, `git remote add`, `git update-ref`, and `git reset --hard` for that pack only.
5. The assigned branch `task/<workspace_id>[/<slug>]` is created in the worker; the base commit is recorded in the workspace record.

**Publish / `push_branch`**

1. The worker must have the assigned branch checked out; anything else is refused.
2. `git pack-objects --stdout` exports the reachable objects of `HEAD`, bounded to 32 MiB and 100,000 objects.
3. The broker imports the pack into a private bare repo, runs `git cat-file -t` and `git fsck --strict --full`, and verifies that the recorded base commit is an ancestor of the proposed commit.
4. It pushes exactly `HEAD:refs/heads/<assigned branch>` with `--no-verify`, `--no-follow-tags`, `--recurse-submodules=no`, and never forces.
5. The credential is injected only into that single transport child via `--config-env http.<canonical repo url>.extraHeader`. It is not written to `.git/config`, argv, or any file.
6. Protected branches (`main`, `master`, `production`, `prod`) and any branch other than the assigned one are refused in both planes.

## OAuth principals

- The unit of authorization is the client registration (`rcm_<24 hex>`), not an individual user. The server never has an end-user identity.
- Each workspace records its owner (the creating client). `WORKSPACE_SHARING` selects the access policy: the default `all` lets every **registered** client use every workspace, while `explicit` requires the owner or an administrator's per-workspace grant. Both still require canonical workspace ID/path and repository checks, and unregistered principals see nothing. A workspace the caller may not use is reported exactly like a missing one.
- Sharing uses the same checkout, branch, workspace ID, and runtime binding. It does not transfer ownership or the client's MCP session. New jobs record the initiating client: logs, stdin, and cancellation require both that identity and current workspace access. Legacy jobs remain visible only to the owner. `call_model` stays owner-only so shared access does not extend the model credential.
- OAuth scopes still apply: a token without `mcp:write` only sees tools with `readOnlyHint: true`. Support for sharing does not add MCP tools or grant clients the ability to re-share.
- File mutations, online Git operations, and runtime jobs contend on the workspace ID, never the Client ID. Busy operations can be rejected with a retry message, not run in parallel.
- With `OAUTH_CLIENT_REGISTRY` set there is no dynamic registration endpoint and no consent form. The registry stores only a SHA-256 hash of each client secret and must be service-readable but service-immutable.

## Where limits are enforced

| Limit | Value | Enforced in |
|---|---|---|
| Request body | 2 MiB (64 KiB in `preview`) | `src/server.ts` (`readJsonBody`) |
| HTTP request timeout | 30 s request, 10 s headers; 64 connections in service profiles | `src/server.ts` |
| Concurrent jobs | `MAX_CONCURRENT_JOBS`, default 2 | `src/runtime/job-manager.ts` (`execCommand`) |
| Job duration | `MAX_JOB_TIMEOUT_MS`, default 30 min; `exec` accepts up to 1800000 ms | `src/runtime/job-manager.ts` |
| Retained job log | 2 MiB, then `output_capped` | `src/runtime/job-manager.ts` (`LOG_LIMIT_BYTES`) |
| Output page | 512 B–256 KiB, capped by `MAX_OUTPUT_BYTES` (default 32 KiB) | `src/runtime/job-manager.ts` (`readJobWindow`) and the `exec` schema |
| `read` | 2000 lines max per call; 32 KiB page; default 500 lines | `src/protocol/server.ts` schema, `src/runtime/local-tools.ts` |
| `batch_edit` | 32 edits, 4 MiB file, atomic | `src/protocol/server.ts` schema, `src/runtime/local-tools.ts` |
| `grep` | 200 matches per call | `src/protocol/server.ts` schema, `src/runtime/local-tools.ts` |
| File worker input | 3 MiB | `src/runtime/file-worker.ts` |
| Sandbox helper output | 512 KiB stdout for file operations; 16 KiB stderr | `src/runtime/sandbox-runner.ts` |
| Git pack | 32 MiB, 100,000 objects, 1024 refs | `src/workspace/git-broker.ts` |
| Git broker child | 768 MiB address space, 60 s CPU, 64 MiB file size, 120 s wall clock | `src/workspace/git-broker.ts` (`trustedGit`) |
| OAuth clients | 128 records, 16 KiB per record | `src/auth/client-registry.ts` |
| Enrollment | 12 requests per IP per minute | `src/server.ts` (`permitEnrollment`) |
| Sandbox tmp | 64 MiB `/tmp`, 16 MiB `/dev/shm` | `src/runtime/sandbox.ts` |
| Dependency egress | 256 MiB transferred, 256 connections, 32 concurrent, 30 s connect, 120 s idle, allowlisted hosts only | `src/net/dependency-proxy.ts`, `src/net/host-policy.ts` |
| Workspace lease | one writer, readers concurrent, 60 s acquisition timeout | `src/workspace/manager.ts`, `src/workspace/store.ts` |
| Workspace retention | `WORKSPACE_MAX_AGE_DAYS` (30), `WORKSPACE_MAX_COUNT` (unlimited), `WORKSPACE_TOTAL_LIMIT_BYTES` (filesystem capacity) | `src/workspace/lifecycle.ts` |
| Job-log retention | `JOB_LOG_MAX_TOTAL_BYTES` (256 MiB), `JOB_LOG_MAX_AGE_DAYS` (14) | `src/workspace/lifecycle.ts` |
| Workspace disk | entire filesystem size | the mounted volume, outside the process |

## Workspace maintenance

Two host-local operator paths read the same durable state; neither authenticates MCP clients or enforces per-principal authorization.

- `rcm workspace list|clean` reads `DATA_DIR/state/workspaces.json` directly, checks each recorded checkout with `git status`, refuses a checkout outside `WORKSPACE_DIR` or one that is a symbolic link, and refuses a dirty checkout unless `--force`, and also refuses any workspace with a running job (even under `--force`). `clean` previews first and deletes only with `--yes`; `--all` also drops records whose checkout is already gone.
- `node dist/src/index.js workspace list|clean|purge|sync|prune-logs` is the control-plane lifecycle. It additionally excludes workspaces with running jobs (even under `--force`), requires a clean tree and a HEAD contained in the published assigned branch before deleting, prunes job logs, removes orphan directories, and can fast-forward a workspace to its published branch. Destructive subcommands preview unless `--yes` is passed.

Retention limits for this path come from the environment, not the env file: `WORKSPACE_MAX_AGE_DAYS`, `WORKSPACE_MAX_COUNT`, `WORKSPACE_TOTAL_LIMIT_BYTES`, `JOB_LOG_MAX_AGE_DAYS`, `JOB_LOG_MAX_TOTAL_BYTES`. It also reads `DATA_DIR` and `WORKSPACE_DIR` from the environment, so an operator must supply the service's values and run it as the service user to keep state-file ownership intact.

## Restart and failure model

Durable state includes the JSON files under `DATA_DIR/state`, the workspace checkouts, and manual client and sharing records in the OAuth registry. There is no database and no in-memory session affinity: every MCP request builds a fresh server and transport, so a client may reconnect without losing workspace state. A restart marks running jobs `interrupted` and leaves workspaces intact. A failed sandbox startup check at boot stops the service rather than serving unsandboxed tools.
