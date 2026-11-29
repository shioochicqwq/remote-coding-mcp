# Deployment runbook

Target: a single Debian/Ubuntu host with an unprivileged service user, `bubblewrap`, and a reverse proxy that already terminates TLS for other sites.

Paths below are conventions, not requirements; keep the layout if you want the shipped units to work unmodified.

## 1. Release

Build on a trusted machine or on the host:

```bash
npm ci --ignore-scripts
npm run build
```

Install into a root-owned, versioned directory:

```
/opt/remote-coding-mcp/releases/<version>/
  bin/node            # verified Node >= 20.19 runtime
  dist/src/           # compiled output
  node_modules/       # production dependencies
  lib/node_modules/npm  # optional, for offline npm inside the sandbox
/opt/remote-coding-mcp/isolated-current -> releases/<version>
```

The service never writes to its release directory.

## 2. Host prerequisites

```bash
sudo useradd --system --no-create-home --shell /usr/sbin/nologin remote-coding-mcp
```

Required packages: `bubblewrap`, `git`, `ripgrep`, `ca-certificates`. Unprivileged user namespaces must be enabled.

The sandbox launcher needs `AF_NETLINK` in the unit's address families (it brings up the private loopback). Kernel-tunable/log masking and `RestrictSUIDSGID` prevent `bubblewrap` from mounting inside the unit, so the shipped unit omits them; do not re-add without re-testing the launcher.

## 3. Bounded workspace volume

Workspace data is attacker-writable, so put it on its own filesystem rather than the host root.

```bash
sudo install -d -m 0755 /var/lib/remote-coding-mcp-isolated
sudo truncate -s 768M /var/lib/remote-coding-mcp-isolated.ext4
sudo mkfs.ext4 -q -F -N 49152 -L rcm-isolated /var/lib/remote-coding-mcp-isolated.ext4

# /etc/systemd/system/var-lib-remote\x2dcoding\x2dmcp\x2disolated.mount
[Unit]
Description=Bounded workspace volume for Remote Coding MCP
[Mount]
What=/var/lib/remote-coding-mcp-isolated.ext4
Where=/var/lib/remote-coding-mcp-isolated
Type=ext4
Options=loop,nosuid,nodev,noatime

sudo systemctl enable --now 'var-lib-remote\x2dcoding\x2dmcp\x2disolated.mount'
sudo install -d -o remote-coding-mcp -g remote-coding-mcp -m 0700 \
  /var/lib/remote-coding-mcp-isolated/control \
  /var/lib/remote-coding-mcp-isolated/workspaces
```

The unit asserts the mount point, so a missing volume stops the service instead of silently using the root filesystem.

## 4. Credentials and configuration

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
ALLOWED_REPOS=owner/repo,other-owner/*
DATA_DIR=/var/lib/remote-coding-mcp-isolated/control
WORKSPACE_DIR=/var/lib/remote-coding-mcp-isolated/workspaces
```

`ALLOWED_REPOS=*` delegates entirely to the GitHub credential's access. Exact names and `owner/*` patterns are narrower and preferred.

The unit loads `github-token` and `oauth-owner-password` as systemd credentials, so they are not inherited through the environment of any tool.

## 5. Service

```bash
sudo install -m 0644 deploy/remote-coding-mcp-isolated.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now remote-coding-mcp-isolated.service
curl -fsS http://127.0.0.1:3101/healthz
```

The health response must report `deployment_profile: isolated` and `exec_backend: sandbox`. Startup fails if the sandbox probe cannot run.

## 6. Ingress

Two supported shapes. Keep the backend loopback-only in both.

### Reverse proxy with your own certificate

Terminate TLS for one hostname and proxy to `127.0.0.1:3101` with flushing enabled. See `deploy/Caddyfile.example`. Overwrite `X-Real-IP` at the proxy, and do not put a browser challenge in front of `/mcp` or the OAuth endpoints.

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
- Do **not** add Cloudflare Access or a browser challenge to `/mcp` or the OAuth endpoints.
- Cloudflare caps proxied requests at 100 seconds. Keep individual MCP calls short and use `exec` + `job_status` for long work.
- No certificate renewal timer is needed with a tunnel; skip section 6's certificate steps and the `remote-coding-mcp-certificate-renew.*` units.

## 7. OAuth client

```bash
sudo node /opt/remote-coding-mcp/isolated-current/dist/src/index.js oauth-client create \
  /etc/remote-coding-mcp/clients "Gemini" "https://client.example.com/callback" \
  /root/gemini-client.json
sudo chmod 600 /root/gemini-client.json
```

Give the ID and secret to the client through a private channel. Revoke with `oauth-client revoke <dir> <client-id>`; no restart is required.

## 8. Acceptance

```bash
curl -fsS https://mcp.example.com/healthz
curl -s -o /dev/null -w '%{http_code}\n' https://mcp.example.com/mcp        # 401
curl -fsS https://mcp.example.com/.well-known/oauth-authorization-server
```

Then approve one connection from the real client and run one read-only tool call before allowing writes.

## 9. Rollback

1. Restore the previous proxy configuration and reload the proxy.
2. Point the release symlink back to the previous version and restart the unit.
3. If the deployment is being withdrawn, remove the DNS record and the proxy route, then stop and disable the unit.
4. Keep the workspace volume and credentials unless you are deliberately destroying state.
