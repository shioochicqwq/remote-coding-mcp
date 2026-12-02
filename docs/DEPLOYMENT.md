# Deployment runbook

Target: a single Debian/Ubuntu host with an unprivileged service user, `bubblewrap`, and a way to terminate TLS for one hostname.

`rcm setup` automates most of this document. The manual procedure is below for hosts where the installer cannot run, for a different layout, and for auditing what the installer does. Paths are conventions: keep them and the shipped units work unmodified.

## 0. Before you start

| Requirement | Why |
|---|---|
| Linux (`x86_64` or `arm64`, Debian/Ubuntu recommended) with `systemd` | Official release tarballs and the `bubblewrap` sandbox launcher require Linux namespaces and `systemd`. For macOS, Windows/WSL2, or Docker Compose, see [Other platforms and local development](#other-platforms-and-local-development). |
| Root or `sudo` | Creates a service user, a mount unit, and a systemd unit. |
| `bubblewrap` ≥ 0.12 | The sandbox launcher. |
| `git` ≥ 2.40, `ripgrep`, `ca-certificates` | Workspace Git, `grep`, and HTTPS to GitHub. |
| Unprivileged user namespaces enabled | `bwrap` needs `clone(CLONE_NEWUSER)`. |
| Node.js ≥ 20.19 | Runtime (used unless the release archive was built with `--with-node`). |
| `curl`, `tar`, `sha256sum` | The installer downloads and verifies the release archive. |
| A GitHub credential scoped to the repositories you will expose | The server holds it in the control plane. |
| A hostname you control, or a Cloudflare Tunnel | MCP clients require HTTPS. |

Python is not required, and pip is not validated inside the sandbox.

## Quick Connect (experimental)

Install Git, ripgrep, Node.js, bubblewrap (Linux), and your chosen tunnel CLI
from its official distribution. Run as a regular user, never sudo:

```bash
rcm quick
# temporary automatic fallback (CF -> Tunnl.gg -> localhost.run)
rcm quick --provider auto --repos owner/repo
# stable SSH URL; link a dedicated SSH key to your Tunnl.gg account first
rcm quick --provider tunnl-stable --ssh-key "$HOME/.ssh/rcm_tunnl"
# ngrok automatically uses the account's dev domain; prompts for its agent token
rcm quick --provider ngrok
# signed-in Tailscale device; Funnel must be enabled
rcm quick --provider tailscale
# Termux and macOS require explicitly accepting full access
rcm quick --full-access
# Windows native (experimental; non-elevated user)
rcm quick --experimental-windows --full-access
# Other client presets and read-only provider detection
rcm quick --client chatgpt --provider ngrok
rcm quick --list-providers --json
```

The wizard defaults to Automatic (temporary) and lists providers supported on the current OS. Windows currently offers Cloudflare Quick/Named, ngrok and custom HTTPS; its Automatic mode uses Cloudflare Quick only. macOS also offers SSH providers; managed Tailscale Funnel is gated until desktop lifecycle validation. Use a custom HTTPS endpoint for other tunnels. All native desktop Quick Connect paths are experimental. Windows checks private native ACLs before using any credentials or starting OAuth. macOS Quick Connect's explicit full-access consent is the public HTTPS opt-in. Linux retains its sandbox default.
Missing executables get provider-specific official installation guidance; RCM
does not download or execute unverified binaries or elevate privileges.
SSH providers use strict host-key verification. Before using them, verify and
trust the provider host key following its documentation. For Tunnl.gg Stable,
run `ssh -t -i KEY -o IdentitiesOnly=yes link@proxy.tunnl.gg` and follow the
one-time account-linking instructions. An encrypted key may be used via an
already-unlocked local SSH agent. For ngrok, provide a private
`--ngrok-token-file` or `NGROK_AUTHTOKEN` instead of the hidden prompt when
automating restarts. Ngrok inspection is disabled. Tailscale requires a signed-in
device with Funnel enabled and no existing Serve/Funnel configuration; RCM
will not overwrite or reset other routes.

For a locally managed Cloudflare Named Tunnel, authorize and provision it once:

```bash
cloudflared tunnel login
cloudflared tunnel create rcm
cloudflared tunnel route dns rcm mcp.example.com
rcm quick --provider cloudflare-named --origin https://mcp.example.com --credentials-file "$HOME/.cloudflared/TUNNEL_UUID.json"
```

The command generates its own temporary ingress configuration; it does not
overwrite DNS records or other tunnel configs. Account login, DNS creation,
and the tunnel credential are operator-managed for now. With an existing
reverse proxy, use `rcm quick --provider custom --origin https://mcp.example.com
--port 3101` and forward to that loopback gate. All providers are experimental
and require live end-to-end verification.

Use `gh auth login`, an explicit `--github-token-file`, or enter the token
through the hidden prompt. Quick Connect does not save the GitHub token.
Its private state lives under `~/.local/share/remote-coding-mcp/quick` on Linux/Termux, `~/Library/Application Support/remote-coding-mcp/quick` on macOS, and `%LOCALAPPDATA%/remote-coding-mcp/quick` on Windows. Each explicitly selected provider has its own profile (auto and CF Quick share one); non-Gemini client presets have their own profiles as well. Changing a preset/provider does not migrate existing workspaces. Workspaces persist within that profile. Temporary profiles
rotate OAuth credentials every launch. Stable profiles retain their
client ID, secret and issuer when origin and callback are unchanged.
If the stable origin or callback changes, use `--rebind` explicitly to
rotate the credentials and then reconnect the MCP client. Never silently
change an active OAuth issuer. Stable managed providers retry process exits
at the same origin; a changed hostname or exhausted retries ends the session.
Auto fallback is used only during initial tunnel allocation, before binding
OAuth, and only among temporary providers. It does not silently migrate an
existing binding or workspaces to a different provider.

The public gate forwards only MCP, OAuth discovery/exchange and health routes.
A per-session response marker verifies the public endpoint routes to the
actual local instance. Ctrl+C stops the foreground server and managed tunnel.
If a crash leaves active.lock, verify the previous process stopped before
removing it. Cloudflare Quick Tunnels have no uptime guarantee, cap in-flight
requests at 200 and do not support SSE. Other free providers also have
limits; a stable URL does not guarantee uptime. Native macOS and Windows require live tunnel and logged-in desktop validation.

Provider documentation: [Cloudflare](https://developers.cloudflare.com/tunnel/),
[Tunnl.gg](https://tunnl.gg/docs), [localhost.run](https://localhost.run/docs/),
[ngrok](https://ngrok.com/docs/start), [Tailscale Funnel](https://tailscale.com/docs/reference/tailscale-cli/funnel).

## Native Termux (experimental)

Use the current Termux packages and a checkout under the app's private HOME, not
shared Android storage. Linux release tarballs bundle a different platform runtime
and are not supported. This path does not need root or systemd.

```bash
pkg install git bash
git clone https://github.com/shioochicqwq/remote-coding-mcp.git
cd remote-coding-mcp
bash scripts/install-termux.sh
rcm setup --full-access
rcm serve
```

The source installer installs missing Node.js, npm and ripgrep packages with
`pkg`, builds the checkout and writes a managed launcher in `$PREFIX/bin`.
Keep the checkout in place. To update, stop the foreground server, review and
pull the desired source revision, then rerun the installer. Linux release
`rcm update`, systemd service commands and automatic proxy provisioning are not
supported for this platform.

Setup keeps config, OAuth credentials and workspaces under
`~/.local/share/remote-coding-mcp`, supports the usual GitHub token/gh flow
(`pkg install gh` if desired), and asks for an endpoint and OAuth callback.
For a remote client, configure an HTTPS reverse proxy or tunnel yourself to
`127.0.0.1:3101` (or the selected port). Run `rcm doctor` after starting the
server, and `rcm connect --verify` to check the client connection details.
Do not expose the HTTP listener directly.

**Security:** native Android does not provide the supported bubblewrap
isolation. Jobs can read or modify Termux files, credentials and registry
and use the host network, even when their environment is scrubbed. Only use
trusted clients and repositories with a minimally scoped GitHub credential.
PRoot is not a security sandbox. The `network=dependencies` mode and model
broker service provisioning are not supported here. Android may suspend or
kill the foreground process; this installer does not configure boot or
background service management. The Native runtime is the initial target;
Pi, Codex and DSH integrations require separate on-device validation.

## 1. Automated install

```bash
# Install the latest stable GitHub release and run its setup command
curl -fsSL https://raw.githubusercontent.com/shioochicqwq/remote-coding-mcp/main/scripts/install.sh | sudo bash
```

The script verifies the arch, root, and prerequisites (offering distro-appropriate installs for missing `git`, `ripgrep`, `bubblewrap`, or Node.js ≥ 20.19), downloads `remote-coding-mcp-<version>-linux-<arch>.tar.gz` and `SHA256SUMS` from the GitHub release, verifies the checksum, extracts into `<prefix>/releases/<version>`, and points `<prefix>/isolated-current` at it. It then runs `bin/rcm.mjs setup`:

- From a terminal, the script runs the setup CLI shipped in the selected archive; it reattaches `/dev/tty` when stdin is piped from `curl`. A release containing the 6-step wizard covers environment & dependency check → GitHub authentication & `ALLOWED_REPOS` → coding runtimes & isolation → HTTPS endpoint & live verification → Gemini OAuth client & systemd service → live Gemini connection confirmation (pass `--no-wait` to skip the Step 6 wait). Older stable archives do not gain the wizard or `rcm connect` just by using the installer from `main`.
- Without a terminal, it stops after installing and prints the release path plus the `rcm setup` command to run.
- With `--no-setup`, it installs the release without running `rcm setup`. Use the exact follow-up command it prints: the PATH launcher needs a supported `node` on PATH, while the printed command can use the verified bundled Node.
- With `--non-interactive`, `rcm setup` never prompts and requires `--port`, `--public-url`, and `--repos`.

Offline / local tarball install (e.g., preview builds built from source):

```bash
npm ci && npm run build
npm run build:release -- --version 0.5.1 --with-node
sudo bash scripts/install.sh \
  --tarball release-artifacts/remote-coding-mcp-0.5.1-linux-x64.tar.gz \
  --sha256sums release-artifacts/SHA256SUMS
```

Unattended example:

```bash
curl -fsSL https://raw.githubusercontent.com/shioochicqwq/remote-coding-mcp/main/scripts/install.sh \
  | sudo bash -s -- --non-interactive \
      --port 3101 --public-url https://mcp.example.com --repos 'owner/repo' \
      --github-token-file /root/github-token
```

A non-interactive run installs the service, so a GitHub credential must resolve: `--github-token-file`, an existing `<etc>/github-token`, `GITHUB_TOKEN`, or `gh auth token`. Set up the token file as `0600` root before running.

`install.sh` flags: `--version V`, `--tarball PATH`, `--sha256sums PATH`, `--prefix DIR`, `--non-interactive`, `--no-setup`, `--yes`, `--full-access`, `--sandboxed`, `--no-wait`, `--help`. It forwards `--etc`, `--var`, `--data`, `--port`, `--public-url`, `--repos`, `--github-token-file`, `--client-name`, `--client-redirect`, `--client-out`, `--no-service`, `--no-wait`, `--unit-dir`, and `--unit-name` to `rcm setup`. Unknown flags are rejected.

On a systemd host, change a single setting with `sudo rcm config [github|repos|endpoint|runtime|gemini|advanced]`. On macOS, rerun `rcm setup` as the logged-in user to regenerate the LaunchAgent and its credential files.

### Other platforms and local development

Native macOS / Windows CI builds a portable tar.gz / ZIP using `npm run build:desktop`, with production dependencies only, launchers and SHA-256 sidecar. These archives require a locally installed Node.js >=20.19, Git and ripgrep; there is no Electron, browser bundle or administrator install. Extract to a stable directory, run `./rcm version`, then use the platform-specific setup below. The artifacts are CI previews until native verification succeeds.

- **macOS (`launchd`, experimental, trusted single-operator host)**: install `git`, `ripgrep`, and `node` with Homebrew, build from source, and run setup under your login user (without `sudo`):
  ```bash
  brew install git ripgrep node
  git clone https://github.com/shioochicqwq/remote-coding-mcp.git && cd remote-coding-mcp
  npm ci && npm run build
  node bin/rcm.mjs setup --non-interactive --port 3101 --public-url http://127.0.0.1:3101 --repos owner/repo --full-access --yes
  ```
  Manage the background agent with `node bin/rcm.mjs start|stop|restart|status|logs`.
  For cloud-hosted MCP clients, opt in to an externally managed fixed HTTPS origin:
  ```bash
  node bin/rcm.mjs setup --full-access --allow-public-macos --public-url https://mcp.example.com
  ```
  Use a trusted TLS reverse proxy or named tunnel to the selected loopback port;
  do not publish the raw listener. Keep the same origin for OAuth. This is
  explicit remote access to an unsandboxed login account, not Linux isolation.
  Use a dedicated account/host and a narrowly scoped GitHub token. Re-pass the
  flag when regenerating the LaunchAgent for a public endpoint.

- **Windows / WSL2**: for isolated production mode, run inside **WSL2** (Debian/Ubuntu) using the Linux installer above. For native Windows, use Git Bash, install Node.js >=20.19, Git and ripgrep, then build from source or extract the experimental desktop ZIP to a stable local folder. From the package use `./rcm` (Git Bash) or `rcm.cmd` (cmd); from source use `node bin/rcm.mjs`:

  ```bash
  node bin/rcm.mjs setup --experimental-windows --full-access
  node bin/rcm.mjs serve
  ```

  Run as a non-elevated user. Setup uses owner/SYSTEM-only native ACLs, rejects reparse points and unsafe existing directories, registers Gemini OAuth, and starts no Windows service. Connect via an existing fixed HTTPS proxy/tunnel targeting the loopback port. Reuse the configured origin across launches. There is no command sandbox, and native OAuth support is experimental pending non-elevated native validation; WSL2 remains the recommended isolated deployment. For local development use `node bin/rcm.mjs dev --init` then `node bin/rcm.mjs dev`. The management CLI defaults to `%LOCALAPPDATA%\remote-coding-mcp`; source dev mode can keep its separate checkout-local state. Native desktop CI covers Windows and macOS file/Git/shell/MCP smoke checks; it does not replace an actual logged-in desktop and tunnel test.
- **Docker Compose (local development)**: create `.env` with `MCP_BEARER_TOKEN` (e.g. `openssl rand -hex 32`), `GITHUB_TOKEN`, and `ALLOWED_REPOS`, then run:
  ```bash
  docker compose -f deploy/compose.yaml up -d --build
  curl -fsS http://127.0.0.1:3101/healthz
  ```
- **Local source development**: run `npm ci && npm run build`, `node bin/rcm.mjs dev --init`, and `node bin/rcm.mjs dev` (defaults to `127.0.0.1:3101`).

`rcm setup` writes and secures:

| Path | Mode / owner | Contents |
|---|---|---|
| `<prefix>` (`/opt/remote-coding-mcp`) | `0755 root` | release root |
| `<prefix>/releases/<version>` | `0755 root` | extracted, verified release |
| `<etc>` (`/etc/remote-coding-mcp`) | `0700 root` | configuration |
| `<etc>/isolated.env` | `0600 root` | service configuration |
| `<etc>/github-token` | `0600 root` | GitHub credential |
| `<etc>/isolated-owner-password` | `0600 root` | legacy OAuth owner password |
| `<etc>/clients` | `2750 root:remote-coding-mcp` | OAuth client registry |
| `<etc>/client-secrets` | `0700 root` | one-time client secret output |
| `<var>` (`/var/lib/remote-coding-mcp-isolated`) | `0700 remote-coding-mcp` | state root |
| `<var>/control` | `0700 remote-coding-mcp` | `DATA_DIR` |
| `<var>/workspaces` | `0700 remote-coding-mcp` | `WORKSPACE_DIR` |
| `/usr/local/bin/rcm` (service installs only) | symlink | `<prefix>/isolated-current/bin/rcm.mjs` |

It also installs and starts `remote-coding-mcp-isolated.service`, waits for `/healthz`, and finishes by running the full `rcm doctor` check list (see [`TROUBLESHOOTING.md`](TROUBLESHOOTING.md)). `--no-service` prepares files only: no service user, no unit, no `rcm` symlink.

## 2. Release layout (manual)

Build on a trusted machine or on the host:

```bash
npm ci --ignore-scripts
npm run build
scripts/build-release.sh --version 0.5.1   # optional: verified tarball + SHA256SUMS
```

Install into a root-owned, versioned directory. The service never writes to it:

```
/opt/remote-coding-mcp/releases/<version>/
  bin/node              # verified Node >= 20.19 runtime
  bin/rcm.mjs           # management CLI entry point
  dist/src/             # compiled output
  deploy/               # unit template used by rcm setup
  node_modules/         # production dependencies
  lib/node_modules/npm  # optional, for offline npm inside the sandbox
/opt/remote-coding-mcp/isolated-current -> releases/<version>
```

The release must contain `bin/rcm.mjs`, `dist/src/index.js`, and `package.json`; `rcm update` and `install.sh` both refuse an archive missing them. `lib/node_modules/npm` is optional: with it the launcher exposes read-only `/runtime/bin/npm` and `/runtime/bin/npx`; without it `exec` still works but `npm` is not on `PATH`.

## 3. Host prerequisites

```bash
sudo apt-get install -y --no-install-recommends bubblewrap git ripgrep ca-certificates
sudo useradd --system --no-create-home --shell /usr/sbin/nologin remote-coding-mcp
```

Check that user namespaces are available:

```bash
bwrap --unshare-user --unshare-net --ro-bind / / --dev /dev -- /usr/bin/true && echo ok
```

If that fails, the host restricts unprivileged user namespaces (a common AppArmor default on Ubuntu 24.04). Enable them and re-test before continuing; `rcm doctor` runs the same probe as the service user.

## 4. Bounded workspace volume

Workspace data is attacker-writable, so put it on its own filesystem rather than the host root.

```bash
sudo install -d -m 0755 /var/lib/remote-coding-mcp-isolated
sudo truncate -s 768M /var/lib/remote-coding-mcp-isolated.ext4
sudo mkfs.ext4 -q -F -N 49152 -L rcm-isolated /var/lib/remote-coding-mcp-isolated.ext4

# /etc/systemd/system/var-lib-remote-coding\x2dcoding\x2dmcp\x2disolated.mount
[Unit]
Description=Bounded workspace volume for Remote Coding MCP
[Mount]
What=/var/lib/remote-coding-mcp-isolated.ext4
Where=/var/lib/remote-coding-mcp-isolated
Type=ext4
Options=loop,nosuid,nodev,noatime

sudo systemctl enable --now 'var-lib-remote-coding\x2dcoding\x2dmcp\x2disolated.mount'
sudo install -d -o remote-coding-mcp -g remote-coding-mcp -m 0700 \
  /var/lib/remote-coding-mcp-isolated/control \
  /var/lib/remote-coding-mcp-isolated/workspaces
```

Size the volume for the checkouts you intend to keep: every `open_workspace` clones a full repository. The shipped unit has `AssertPathIsMountPoint=`; `rcm setup` writes that assertion only when the state root is already a mount point. A missing volume then stops the service instead of silently using the root filesystem.

## 5. Credentials and configuration

```bash
sudo install -d -m 0700 /etc/remote-coding-mcp
sudo openssl rand -hex 32 | sudo tee /etc/remote-coding-mcp/isolated-owner-password >/dev/null
sudo install -m 0600 /dev/null /etc/remote-coding-mcp/github-token
# write a credential scoped to the repositories you intend to expose
sudo install -m 0600 /dev/null /etc/remote-coding-mcp/isolated.env
sudo install -d -o root -g remote-coding-mcp -m 2750 /etc/remote-coding-mcp/clients
```

`/etc/remote-coding-mcp/isolated.env`:

```ini
DEPLOYMENT_PROFILE=isolated
EXEC_BACKEND=sandbox
AUTH_MODE=oauth21
HOST=127.0.0.1
PORT=3101
PUBLIC_BASE_URL=https://mcp.example.com
OAUTH_CLIENT_REGISTRY=/etc/remote-coding-mcp/clients
ALLOWED_REPOS=owner/repo
DATA_DIR=/var/lib/remote-coding-mcp-isolated/control
WORKSPACE_DIR=/var/lib/remote-coding-mcp-isolated/workspaces
# DEPENDENCY_ALLOW_HOSTS=registry.npmjs.org,registry.yarnpkg.com,pypi.org,files.pythonhosted.org
```

Important constraints, enforced at startup:

- `HOST` must be loopback and `PUBLIC_BASE_URL` must be a canonical HTTPS origin (HTTP is accepted only for loopback).
- `DATA_DIR` and `WORKSPACE_DIR` must differ, and neither may be `/`.
- `ALLOWED_REPOS` must be non-empty: exact `owner/repo` entries, or the single wildcard `*`. `owner/*` patterns are rejected by the isolated startup check even though the repository matcher supports them.
- `ALLOW_PROTECTED_BRANCH_PUSH` must stay `false`.
- A GitHub token is required.
- `OAUTH_CLIENT_REGISTRY` is the production shape; the legacy owner-password mode needs a password of at least 32 characters.

`EXEC_BACKEND=sandbox` is the default. `EXEC_BACKEND=local` alone is rejected as ambiguous; it is accepted only together with `ALLOW_UNSANDBOXED_EXEC=1`, which is the opt-in full-access mode described in section 8.

`DEPENDENCY_ALLOW_HOSTS` controls the optional package-registry egress used by `exec` with `network: 'dependencies'`. Unset keeps the four default registry hosts; an explicitly empty value disables the feature; invalid entries fail at startup. The sandbox itself still has no network and no route to the host.

Under full access (`EXEC_BACKEND=local`) the same allowlist and proxy are offered to a job through `HTTP(S)_PROXY`, `ALL_PROXY` and the `npm_config_proxy`/`npm_config_https_proxy` variables, so `npm install` works while ordinary registry-only traffic stays on the allowlist. Because host networking remains available, this is advisory in that mode: a command can bypass the proxy. Use it for trusted development workspaces, not as a security boundary.

The unit loads `github-token` and `oauth-owner-password` as systemd credentials, so they are not inherited through the environment of any tool. If the credential files are missing, the service starts but the corresponding feature fails closed; keep them in place.

## 6. Service

```bash
sudo install -m 0644 deploy/remote-coding-mcp-isolated.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now remote-coding-mcp-isolated.service
curl -fsS http://127.0.0.1:3101/healthz
```

The health response must report `deployment_profile: isolated`, `exec_backend: sandbox`, and `isolation: sandbox`. Startup fails if the sandbox probe cannot run, so a healthy `/healthz` proves the launcher works before any client connects.

```bash
sudo journalctl -u remote-coding-mcp-isolated -f
sudo rcm status
```

## 7. Ingress

Two supported shapes. Keep the backend on loopback in both.

### Reverse proxy with your own certificate

Terminate TLS for one hostname and proxy to `127.0.0.1:3101` with flushing enabled. See `deploy/Caddyfile.example`. Overwrite `X-Real-IP` at the proxy, and do not put a browser challenge (PoW, JS challenge, Cloudflare Access) in front of `/mcp` or the OAuth endpoints — MCP clients are not browsers.

Certificate renewal: `deploy/renew-mcp-certificate.sh` takes the hostname as its first argument or `RCM_DOMAIN`, renews with the DNS-01 hook, validates the new certificate, reloads the proxy, and restores the previous certificate if the reload or health check fails.

### Cloudflare Tunnel (no public IP or inbound port)

`cloudflared` connects outbound to Cloudflare, so a host behind NAT works without port forwarding and TLS terminates at the edge.

```bash
cloudflared tunnel login
cloudflared tunnel create remote-coding-mcp
cloudflared tunnel route dns remote-coding-mcp mcp.example.com
sudo install -d -m 0700 /etc/cloudflared
sudo install -m 0600 ~/.cloudflared/<tunnel-id>.json /etc/cloudflared/<tunnel-id>.json
sudo install -m 0600 deploy/cloudflared.example.yml /etc/cloudflared/config.yml
# edit tunnel id, hostname and the 127.0.0.1:3101 origin
sudo cloudflared service install
```

Notes:

- `PUBLIC_BASE_URL` stays the public HTTPS origin; `Host` is passed through by `httpHostHeader`.
- Cloudflare sets `CF-Connecting-IP`; the service trusts it (and `X-Real-IP`) only when the peer is loopback. No local proxy is needed.
- Cloudflare caps proxied requests at 100 seconds. Keep individual MCP calls short and use `exec` + `job_status` for long work.
- No certificate renewal timer is needed with a tunnel.

## 8. Full access mode (opt-in, dangerous)

This mode exists for a trusted, single-operator machine where the sandbox cannot run. It is never the default. `bubblewrap` is not required while it is active; the sandbox probe is skipped and the sandbox check becomes a `WARN`, but you need `bubblewrap` again to restore sandboxed mode.

```bash
sudo rcm setup --full-access
# restore isolation later
sudo rcm setup --sandboxed
```

- Before restoring the sandbox, switch the default to Native and explicitly disable enabled external runtimes. Setup refuses an incompatible configuration rather than dropping existing harness settings or workspace bindings.
- It writes `EXEC_BACKEND=local` and `ALLOW_UNSANDBOXED_EXEC=1` into `isolated.env`. OAuth, per-client workspace ownership, the OAuth client registry, and the trusted Git broker all remain in force.
- Commands, file tools, and the broker's worker-side Git run as the `remote-coding-mcp` service user with the host network and no namespace isolation. The broker-side object validation and the single-ref push are unchanged. A compromised client can reach anything that user can reach; the workspace volume is no longer a kernel boundary.
- Enabling it requires explicit confirmation. In non-interactive runs you must also pass `--yes`, otherwise setup refuses with `Enabling --full-access requires explicit confirmation.`
- `rcm doctor` reports the sandbox check as `WARN` (`full access: the bubblewrap sandbox is disabled ...`) and the configuration check as `WARN`. Doctor exit status stays zero when nothing else fails, so **a green doctor does not mean the host is sandboxed**.
- `rcm status` prints `isolation: none (full access)  (WARNING: no bubblewrap sandbox)`, and `/healthz` reports `exec_backend: local` with `isolation: none`.
- Re-running `rcm setup` without either flag preserves the recorded mode. `rcm update` never rewrites `isolated.env`, and it fails and rolls back if the restarted service reports a different `exec_backend`.

Do not enable this on a shared or internet-facing host. It is not a supported substitute for the sandbox.

## 9. OAuth client (Gemini App & lower-level management)

For Gemini App, use `rcm connect` (idempotent; registers or reuses the Gemini OAuth client and prints the MCP URL, Client ID, Redirect URI, and `0600` secret file path):

```bash
sudo rcm connect                                   # default /mcp endpoint
sudo rcm connect --verify                          # also verify public HTTPS /healthz, OAuth & /mcp 401
sudo rcm connect --runtime pi                      # target a specific enabled runtime endpoint
sudo rcm connect --redirect-uri '<URI>'            # first registration with exact callback
sudo rcm connect --rotate --redirect-uri '<URI>'   # update existing callback and rotate its secret in place
```

Rotation requires confirmation (`--rotate --yes` for automation), commits only after writing the new `0600` credential file, and immediately invalidates old grants on a rotation-aware server. Reauthorize Gemini with the new secret. The Client ID, and thus ownership of existing workspaces, does not change. If there are multiple matching registrations, select one explicitly with `--client-id`. Do not roll a rotated registry and live OAuth grant store back to a server that predates rotation support: older versions do not enforce the credential generation.

For lower-level client management or custom redirect URIs:

```bash
sudo rcm client create "Gemini" --preset gemini --out /root/gemini-client.json
sudo rcm client list
sudo rcm client revoke <client-id>
```

Or invoke the server CLI directly:

```bash
sudo node /opt/remote-coding-mcp/isolated-current/dist/src/index.js oauth-client create \
  /etc/remote-coding-mcp/clients "Gemini" "https://client.example.com/callback" \
  /root/gemini-client.json
```

The callback must be the exact redirect URI the client will use. The command writes the client ID and secret once to the private output file; the registry stores only a hash. Revocation (`rcm client revoke <client-id>`) is immediate and needs no restart.

## 10. Acceptance

```bash
curl -fsS https://mcp.example.com/healthz
curl -s -o /dev/null -w '%{http_code}\n' https://mcp.example.com/mcp        # 401 without a token
curl -fsS https://mcp.example.com/.well-known/oauth-authorization-server
sudo rcm doctor
```

Then connect one real client, approve it, and run one read-only tool call (`list_workspaces`) before allowing any write. Protocol-level compatibility is covered by `npm run verify:mcp`; a live Gemini app session is not part of this release's automated tests.

## 11. Upgrade

Automated:

```bash
sudo rcm update --version 0.2.0
# unattended (no TTY):
sudo rcm update --version 0.2.0 --yes
```

It downloads the release, verifies `SHA256SUMS`, extracts into `<prefix>/releases/<version>`, swaps `isolated-current`, restarts the unit, verifies `/healthz` reports the new version, and rolls back the symlink and restart if any step fails. It never rewrites `isolated.env`.

Manual:

1. Build the new release into `/opt/remote-coding-mcp/releases/<new-version>` and verify `dist/src/index.js` starts against a copy of the config.
2. Stop the unit: `sudo systemctl stop remote-coding-mcp-isolated`.
3. Repoint `isolated-current` to the new release.
4. Start the unit and check `/healthz` reports the new `version`.
5. Keep the previous release directory until the new one has served a real session.

State under `DATA_DIR` and the workspace volume are not touched by an upgrade. Running jobs are marked `interrupted` on restart.

## 12. Rollback

1. Restore the previous proxy or tunnel configuration and reload it.
2. Repoint `isolated-current` to the previous release and restart the unit (or let `rcm update` roll back automatically on a failed health check).
3. If the deployment is being withdrawn, remove the DNS record and the proxy route, then stop and disable the unit.
4. Keep the workspace volume and credentials unless you are deliberately destroying state.

## 13. Uninstall

```bash
sudo rcm uninstall            # unit, releases and /usr/local/bin/rcm; keeps data and credentials
sudo rcm uninstall --purge --yes   # also deletes <var> and the credential files
```

`rcm uninstall` removes the `rcm` symlink only when it resolves inside `<prefix>`. Without `--purge` it keeps `<var>` and `<etc>` and prints how to delete them.

Manual equivalent:

```bash
sudo systemctl disable --now remote-coding-mcp-isolated.service
sudo rm /etc/systemd/system/remote-coding-mcp-isolated.service
sudo systemctl daemon-reload
# keep or archive /etc/remote-coding-mcp and the workspace volume before removing them
```

Remove the mount unit and the ext4 image only after you have decided not to keep the workspaces.

## 14. Workspace maintenance

- `sudo rcm workspace list` lists the control-plane workspaces and their checkouts.
- `WORKSPACE_SHARING` controls cross-client access. The default `all` lets every registered client (for example Gemini and ChatGPT) list and use every workspace; ownership, job-log visibility, and the single-writer lease are unchanged. Set `WORKSPACE_SHARING=explicit` in `isolated.env` to require per-workspace grants instead, then find the workspace ID with `sudo rcm workspace list` and the recipient's ID with `sudo rcm client list` and run `sudo rcm workspace share <workspace-id> <oauth-client-id>`; use `sudo rcm workspace unshare <workspace-id> <oauth-client-id>` to revoke access. These commands use the manual OAuth registry configured for the isolated service. The registry administrator confirms each change, or passes `--yes` explicitly. No service restart, new client token, or workspace copy is needed.
- The recipient finds the original workspace with `list_workspaces` and should use its bound runtime's MCP endpoint if it differs from their current endpoint. `mcp:write` is still required for writes. An active job holds the checkout's exclusive write lease; competing operations may return “active operation” and should be retried after it finishes. Job output and controls remain private to their initiator. Revocation blocks further access but does not cancel a call or job already running; finish or cancel the job before revoking if it must stop immediately.
- Only share with clients you trust to edit the checkout, run code from it, and publish its assigned branch. A write lease prevents overlapping RCM operations, not conflicting edits from stale reads, direct filesystem writes by a host process, or unsandboxed commands that keep running outside their managed job lifetime.
- `sudo rcm workspace clean --yes` previews, then deletes checkouts; `--force` allows a dirty tree, `--all` also drops records whose checkout is already gone. Workspaces with running jobs are refused.
- The control-plane lifecycle command is `workspace list|clean|purge|sync|prune-logs`. It excludes running jobs and unpublished or dirty trees from cleanup, prunes old job logs, and can fast-forward a workspace to its published assigned branch. Destructive subcommands preview unless `--yes` is passed. It reads `DATA_DIR` and `WORKSPACE_DIR` from the process environment (not from `isolated.env`), so run it as the service user with those two paths; running it as root would rewrite `state/*.json` as root and break the service's own writes:

  ```bash
  sudo -u remote-coding-mcp env \
    DATA_DIR=/var/lib/remote-coding-mcp-isolated/control \
    WORKSPACE_DIR=/var/lib/remote-coding-mcp-isolated/workspaces \
    node /opt/remote-coding-mcp/isolated-current/dist/src/index.js workspace list
  ```
- Retention knobs for that path live in the environment (`WORKSPACE_MAX_AGE_DAYS`, `WORKSPACE_MAX_COUNT`, `WORKSPACE_TOTAL_LIMIT_BYTES`, `JOB_LOG_MAX_AGE_DAYS`, `JOB_LOG_MAX_TOTAL_BYTES`), not in `isolated.env`.

## 15. Troubleshooting

See [`TROUBLESHOOTING.md`](TROUBLESHOOTING.md). `rcm doctor` checks the same conditions the service checks at startup.
