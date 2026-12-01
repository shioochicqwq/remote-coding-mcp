# Troubleshooting

Start with the built-in check:

```bash
sudo rcm doctor
sudo rcm doctor --json
```

It prints one line per check as `[PASS] title: detail` (plus a `hint:` line when it has advice) and ends with `doctor OK: N checks, 0 failed, M warnings` or `doctor FAILED: ...`. The exit status is non-zero only when a check is `FAIL`; a `WARN` still exits zero, so read the lines rather than only the status.

| Check id | Title | What it verifies |
|---|---|---|
| `runtime` | runtime versions | Node ≥ 20.19, Git, ripgrep, bubblewrap, and the release-local `bin/node` |
| `sandbox` | bubblewrap sandbox probe | a live `bwrap` run as the service user with the real launcher flags |
| `configuration` | service configuration | `isolated.env` values, profile, backend, auth, repository policy, paths |
| `permissions` | credential and registry permissions | modes/owners of `<etc>`, the env file, token, owner password, and client registry |
| `systemd` | systemd unit state | unit installed, enabled, active/running |
| `port` | listen address and port | something answers `/healthz` on the configured loopback port and identifies this service |
| `storage` | storage mount, capacity and ownership | `DATA_DIR`/`WORKSPACE_DIR` exists, mode `0700`, owned by the service user, free space, separate filesystem |
| `github` | GitHub credential | the token is readable and `GET /user` accepts it |
| `oauth-registry` | OAuth client registry | directory exists, mode `2750`-style, root-owned, count of records |
| `oauth-endpoints` | OAuth discovery and anonymous 401 | discovery JSON, no dynamic registration in registry mode, anonymous `/mcp` returns `401` with `WWW-Authenticate` |
| `public-url` | public URL TLS and reachability | public `/healthz`, certificate validity, public discovery, public anonymous `401`, version match |

Add `sudo rcm status` (concise overview of service, endpoint, GitHub, runtime, Gemini connection, and workspaces) and `sudo rcm logs --lines 200` (same window as `journalctl -u remote-coding-mcp-isolated -n 200 --no-pager`) to any diagnosis. To adjust an individual setting without re-running the full wizard, use `sudo rcm config [github|repos|endpoint|runtime|gemini|advanced]`.

## Install fails

Typical output: `curl: (22) ... 404`, `unsupported architecture`, `Node.js >= 20.19 is required`, or a checksum error.

```bash
uname -m
. /etc/os-release && echo "$PRETTY_NAME"
id -u
command -v node && node --version
curl -fsSIL https://raw.githubusercontent.com/shioochicqwq/remote-coding-mcp/main/scripts/install.sh | head -n 1
```

- **404 on the script**: the branch or repository name is wrong. The URL points at `main`.
- **404 on the release**: `--version` must match a published tag; the artifact is `remote-coding-mcp-<version>-linux-<arch>.tar.gz` under `releases/download/v<version>`.
- **`unsupported architecture`**: only `x86_64`/`amd64` and `aarch64`/`arm64` are supported.
- **`Node.js >= 20.19 is required`**: install Node ≥ 20.19, or re-run after a release with `bin/node` exists.
- **`SHA256 verification failed`**: the download is corrupt or served by a proxy. Retry; do not bypass the check.
- **`<prefix>/releases/<version> exists but is not version ...` or `looks incomplete`**: remove that directory and reinstall; the installer never overwrites an existing release directory it cannot verify.
- **`must be run as root`**: run with `sudo`.
- **`no terminal is available for the interactive setup wizard`**: expected without `/dev/tty`. The release is installed; run `sudo /opt/remote-coding-mcp/isolated-current/bin/rcm.mjs setup --prefix /opt/remote-coding-mcp`, or re-run the installer with `--non-interactive --port --public-url --repos`.
- **`rcm setup needs root to write ...`**: setup writes system paths and manages systemd; use `sudo`, or point `--prefix/--etc/--var` at a writable directory with `--no-service`.

Inspect a failed install instead of piping it again:

```bash
curl -fsSLo /tmp/install.sh https://raw.githubusercontent.com/shioochicqwq/remote-coding-mcp/main/scripts/install.sh
sudo bash -x /tmp/install.sh
```

For offline or preview builds, pass `--tarball <path> --sha256sums <path>`; pass `--no-setup` to install the release and `/usr/local/bin/rcm` first and run `sudo rcm setup` separately.

`sudo rcm uninstall` removes a partial unit/release; add `--purge --yes` only if you also want to destroy data and credentials. Once the release is installed, `rcm doctor` reports the remaining gaps in its `runtime`, `configuration`, and `permissions` checks.

## Sandbox missing or user namespaces disabled

Typical output: the unit restarts in a loop and the journal ends with `Workspace sandbox launcher failed its startup check.` or `bwrap: ... Permission denied`. The service refuses to start rather than serving unsandboxed tools.

```bash
command -v bwrap && bwrap --version
bwrap --unshare-user --unshare-net --ro-bind / / --dev /dev -- /usr/bin/true && echo sandbox-ok
cat /proc/sys/user/max_user_namespaces 2>/dev/null
cat /proc/sys/kernel/unprivileged_userns_clone 2>/dev/null
cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null
sudo journalctl -u remote-coding-mcp-isolated -n 80 --no-pager
```

`rcm doctor` reports this in the `sandbox` check; in full-access mode it is a `WARN` instead (see below).

- **`bwrap` missing**: `sudo apt-get install -y bubblewrap`.
- **The probe fails with `unprivileged user namespaces are unavailable or blocked`**: enable them. On Ubuntu 24.04 the AppArmor restriction is the usual cause:

  ```bash
  sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
  echo 'kernel.apparmor_restrict_unprivileged_userns=0' | sudo tee /etc/sysctl.d/90-rcm-userns.conf
  ```

  This weakens a host hardening default; enable it only on a host dedicated to this service.
- **`this bubblewrap build rejected the launcher flags`**: upgrade to bubblewrap ≥ 0.12; the launcher passes `--disable-userns`.
- **`the sandbox runtime utilities (/usr/bin/true, /usr/bin/prlimit) are missing`**: install `coreutils` and `util-linux`.
- **Nested container or restricted VPS**: if the host forbids user namespaces entirely, isolated mode cannot run there. Use a host that permits it, or the explicit full-access mode.

## OAuth callback mismatch

Typical output: the client reports `redirect_uri` is not registered, the authorization request is refused, or `/mcp` keeps returning `401` after approval.

```bash
sudo rcm connect --verify
sudo rcm client list
curl -fsS https://mcp.example.com/.well-known/oauth-authorization-server
curl -s -o /dev/null -w '%{http_code}\n' https://mcp.example.com/mcp    # 401 without a token
sudo ls -ld /etc/remote-coding-mcp/clients
sudo ls -l /etc/remote-coding-mcp/clients
sudo rcm doctor --json    # permissions, oauth-registry, oauth-endpoints, public-url
```

- **Callback must match exactly**: scheme, host, port, path, trailing slash. There is no prefix matching. Register the callback shown by Gemini with `sudo rcm connect --redirect-uri '<URI>'`. If already registered, `sudo rcm connect --rotate --redirect-uri '<URI>'` preserves the Client ID and workspace ownership, but requires reauthorization.
- **Allowed shapes**: any exact `https://` URL; `http://` only for `127.0.0.1`, `[::1]`, or `localhost` with an explicit port.
- **Rejected shapes**: user info, fragments, and pre-bound callback parameters such as `code`, `state`, `error`, `error_description`, `error_uri`, or `iss`. Register the bare callback the client shows.
- **Registry permissions**: the directory must reject all access except its owner and the service group. The shipped layout is `root:remote-coding-mcp` mode `2750`; each record must be owned by the same UID as the directory, must not be group-writable, and must grant nothing to others. The server refuses to start when the directory or a record is unsafe, so a bad `chmod` shows up as a startup failure, not a login failure.
- **`rcm client create` refuses the output path**: the secret output directory must be private (`0700`) and owned by you. `/root` is fine for root; a shared directory is not.
- **Revoked client**: revocation invalidates its access and refresh tokens immediately, with no restart. To change a Gemini secret without losing the workspace identity, rotate it instead of revoking the client.
- **No consent page appears**: expected with `OAUTH_CLIENT_REGISTRY` set. The client authenticates with its own ID and secret; there is no owner-approval form and `/oauth/register` returns `404`.
- **Clock skew**: access tokens default to one hour and refresh tokens to 30 days. A large clock difference produces immediate expiry.

## Port conflict

Typical output: the unit restarts and the journal contains `EADDRINUSE`, or `rcm doctor` reports `127.0.0.1:<port> is held by ... another service`.

```bash
ss -Hltn 'sport = :3101'
sudo grep -E '^(HOST|PORT)=' /etc/remote-coding-mcp/isolated.env
sudo systemctl status remote-coding-mcp-isolated --no-pager
sudo rcm doctor --json    # port check
```

- The isolated unit defaults to loopback port `3101`; `3100` is the development and container default. Both being present is expected; two services on the same port is not.
- Change `PORT` in `/etc/remote-coding-mcp/isolated.env`, then update the reverse proxy or tunnel origin and `PUBLIC_BASE_URL` to match, and `sudo rcm restart`.
- `PORT` below 1024 is rejected by `rcm setup`: the service user cannot bind it.
- `HOST` must stay a loopback address. Binding a public interface is rejected at startup by design.

## TLS and tunnel problems

Typical output: the proxy returns `502`/`504`, the client cannot complete discovery, or OAuth redirects point at the wrong origin.

```bash
curl -v https://mcp.example.com/healthz
curl -fsS http://127.0.0.1:3101/healthz
sudo journalctl -u cloudflared -n 80 --no-pager      # tunnel deployments
sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
sudo rcm doctor --json    # public-url check
```

- **`502`**: the backend is down or the proxy points at the wrong port. `http://127.0.0.1:3101/healthz` must answer locally.
- **`403` with no body**: the request carried an `Origin` header that differs from `PUBLIC_BASE_URL`. Do not put a rewriting portal, an auth proxy, or a browser challenge in front of `/mcp`.
- **Wrong issuer or redirect host**: `PUBLIC_BASE_URL` must be the canonical HTTPS origin — no trailing slash, no path. Restart after changing it.
- **Cloudflare Tunnel**: the origin must be `http://127.0.0.1:3101` and `httpHostHeader` must equal the public hostname. Remove Cloudflare Access in front of `/mcp` and the OAuth endpoints; MCP clients are not browsers.
- **Cloudflare `524` after ~100 seconds**: proxied requests are capped at 100 seconds. Do not block one MCP call; use `exec` with a short `sync_wait_ms` and poll `job_status`.
- **Certificate renewal**: `deploy/renew-mcp-certificate.sh <hostname>` renews, validates with `openssl`, installs, reloads Caddy, and health-checks the hostname; it rolls back if any step fails. A tunnel deployment does not need it.

## Full access mode looks isolated but is not

`rcm doctor` does not fail when the sandbox is disabled: it reports `WARN`.

```bash
sudo grep -E '^(EXEC_BACKEND|ALLOW_UNSANDBOXED_EXEC)=' /etc/remote-coding-mcp/isolated.env
sudo rcm status
sudo rcm doctor
curl -fsS http://127.0.0.1:3101/healthz    # full access: exec_backend=local, isolation=none
```

- `EXEC_BACKEND=local` with `ALLOW_UNSANDBOXED_EXEC=1` means every command runs as the service user with the host network. This is the opt-in full-access mode; `doctor` prints `[WARN] bubblewrap sandbox probe: full access: the bubblewrap sandbox is disabled ...` and `[WARN] service configuration: isolation: none (full access) ...`.
- `EXEC_BACKEND=local` **without** `ALLOW_UNSANDBOXED_EXEC=1` is rejected at startup as ambiguous (`FAIL` in `configuration`).
- Restore isolation with `sudo rcm setup --sandboxed`, then confirm `/healthz` reports `exec_backend: sandbox` / `isolation: sandbox` and `doctor` passes the `sandbox` check (this needs a working `bubblewrap`).
- Do not run this mode on a shared or internet-facing host; it removes the kernel boundary, not just a label.

## MCP compatibility

Typical output: the client connects but shows no tools, `initialize` fails, or the client only sends `GET`.

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://mcp.example.com/mcp              # 401
curl -s -o /dev/null -w '%{http_code}\n' https://mcp.example.com/.well-known/oauth-authorization-server   # 200
npm run verify:mcp
sudo rcm doctor --json    # oauth-endpoints, public-url
```

- **`401` without a token is correct.** The response advertises the protected-resource metadata path in `WWW-Authenticate`.
- **`405` on `GET` or `DELETE /mcp` is correct.** This is a stateless Streamable HTTP server and only `POST` is supported. A client that requires `GET` for server-initiated messages is not compatible.
- **Only `POST`**: send `Content-Type: application/json` and advertise both `application/json` and `text/event-stream` in `Accept`. Headerless requests and explicit `/mcp/<provider>` routes remain stateless; `/mcp` also supports server-issued `Mcp-Session-Id` for per-session dynamic harness mounting when `open_workspace(runtime_provider="auto")` is used (see [`RUNTIMES.md`](RUNTIMES.md)).
- **No tools listed**: the grant's scope controls the surface. `mcp:read` exposes only tools with `readOnlyHint: true`; `mcp:write` is needed for `write`, `batch_edit`, `exec`, `push_branch`, and the write-side `github_*` tools. The `preview` profile exposes only `list_workspaces`.
- **OAuth client requirements**: confidential client with `client_secret_basic` or `client_secret_post`, authorization code + PKCE `S256`. Public clients without a secret are not supported.
- **`429` on `/oauth/authorize`**: enrollment is limited to 12 requests per IP per minute. Wait a minute; check that the proxy passes `X-Real-IP` or `CF-Connecting-IP` rather than an address of the proxy itself.
- **`413`**: the request body exceeded 2 MiB (64 KiB in `preview`).
- **Tool results look truncated**: `read`/`grep`/`exec` are paginated by design; follow the cursor fields instead of assuming data was lost.

`npm run verify:mcp` reproduces the protocol expectations locally: `initialize`, `tools/list` with 18 tools, `TextContent`-only responses, static schemas with annotations, and `405` on `GET`.

## Disk, workspaces, and limits

Typical output: `open_workspace` fails with `No space left on device`, an edit is rejected as too large, or a push fails on the object cap.

```bash
df -h /var/lib/remote-coding-mcp-isolated
sudo du -sh /var/lib/remote-coding-mcp-isolated/workspaces/* 2>/dev/null | sort -h | tail
sudo rcm workspace list
sudo rcm workspace clean --yes
sudo rcm doctor --json    # storage
```

- The workspace volume is a fixed-size ext4 image. Each `open_workspace` clones a full repository; clean old workspaces or enlarge the image before it fills.
- `rcm workspace clean` previews, then deletes checkouts. It refuses a dirty tree unless `--force`, refuses workspaces with running jobs even with `--force`, needs `--all` to drop records whose checkout is already gone, and always refuses paths outside `WORKSPACE_DIR`.
- The control-plane lifecycle command (`workspace list|clean|purge|sync|prune-logs`) additionally enforces the retention limits and prunes job logs; destructive subcommands preview unless `--yes` is passed. Use it when you want the "clean, published, no running job" gates. It reads `DATA_DIR`/`WORKSPACE_DIR` from the environment, so run it as the service user:

  ```bash
  sudo -u remote-coding-mcp env \
    DATA_DIR=/var/lib/remote-coding-mcp-isolated/control \
    WORKSPACE_DIR=/var/lib/remote-coding-mcp-isolated/workspaces \
    node /opt/remote-coding-mcp/isolated-current/dist/src/index.js workspace list
  ```

  Running it as root replaces `state/*.json` with root-owned files and the service can no longer write its state.
- `workspace sync <id>` fast-forwards only the assigned branch. It refuses a dirty tree, a different branch, local commits not on the published branch, or an unverifiable remote.
- Retained job logs live under `<DATA_DIR>/logs/jobs/` and are capped at 2 MiB each.
- **`batch_edit` rejected**: at most 32 edits per call, 4 MiB per file. Split the change or use `write`.
- **`read` truncated**: at most 2000 lines and a 32 KiB page per call. Continue with `next_offset_line` / `next_offset_byte`.
- **`grep` truncated**: at most 200 matches per call. Continue with `next_offset_matches`.
- **`exec` cwd rejected**: `cwd` must be an existing relative directory inside the workspace, without `.`/`..`, backslashes, absolute paths, or symlink escapes.
- **Push fails on the pack**: the handoff is capped at 32 MiB and 100,000 objects. Very large repositories need a pre-seeded baseline, which this release does not implement.
- **`Concurrent job limit reached`**: up to 2 jobs run at once. Wait for one with `job_status` or cancel it.
- **`Workspace has an active operation`**: one operation per workspace at a time. Wait for the running job to finish.

## Dependency installation fails

Typical output: `npm install`/`npm ci` exits with `ENETUNREACH`, `EAI_AGAIN`, `403`, or `CONNECT tunnel failed, response 403`.

```bash
sudo rcm doctor
sudo grep -E '^DEPENDENCY_ALLOW_HOSTS=' /etc/remote-coding-mcp/isolated.env
# per-job output is available through job_status; on disk:
sudo ls -l /var/lib/remote-coding-mcp-isolated/control/logs/jobs/
```

- **The sandbox has no network by default.** Install dependencies when building the release or image, or vendor them into the checkout.
- `exec` accepts `network: 'dependencies'` to opt in per call. The sandbox network namespace stays unshared; a private UNIX socket under `<DATA_DIR>/egress/` is mounted read-only and an in-sandbox loopback bridge forwards to a control-plane proxy.
- The default allowlist is `registry.npmjs.org`, `registry.yarnpkg.com`, `pypi.org`, `files.pythonhosted.org`. `DEPENDENCY_ALLOW_HOSTS` replaces it with comma-separated lowercase DNS names; an explicitly empty value disables the mode; invalid entries fail at startup.
- Only `CONNECT host:443` and absolute-URL plain HTTP on port 80 are accepted. GitHub, the general internet, arbitrary hosts, loopback, private ranges, and non-allowlisted subdomains are refused.
- **npm is the tested package manager.** The PyPI hosts are allowlisted, but pip is not validated in this release.
- **`npm: not found` inside `exec`**: the release has no `lib/node_modules/npm` mount. See [`DEPLOYMENT.md`](DEPLOYMENT.md) step 2.
- **`network: 'dependencies' is only available in the isolated deployment profile.`**: the server is running development/preview.
- **`network: 'dependencies' requires the bubblewrap sandbox backend.`**: the host is in full-access mode.
- **`network: 'dependencies' is disabled because DEPENDENCY_ALLOW_HOSTS is empty; the sandbox has no network.`**: re-enable the allowlist if you want the mode.

## Jobs and output

- **`status: interrupted` after a restart** is expected: a job that was running when the service stopped is never reported as `succeeded`.
- **Output paging**: always pass the returned `next_cursor` back as `cursor`. `has_more: false` means the retained window is fully read.
- **`output_capped: true`**: the 2 MiB log cap discarded bytes. The job result is still usable; re-run a narrower command if you need the missing output.
- **`Job "..." not found`**: a job belonging to a workspace owned by a different OAuth client is reported exactly like a missing job. Use the same client that created the workspace.

## Collecting a report

```bash
uname -a
node --version
sudo rcm version --json
sudo rcm status --json
sudo rcm doctor --json
cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || true
sudo journalctl -u remote-coding-mcp-isolated -n 200 --no-pager
```

Redact tokens, client secrets, hostnames, and addresses before sharing. For a suspected vulnerability, use GitHub Security Advisories as described in [`../SECURITY.md`](../SECURITY.md).
