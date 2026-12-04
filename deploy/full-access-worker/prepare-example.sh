#!/bin/bash
# Install generated units only when run by an operator. Does not start services,
# change RCM configuration, copy credentials or edit release pointers.
set -euo pipefail
[[ $EUID = 0 && $# = 6 ]] || { echo 'Usage: prepare-example.sh UNIT_PREFIX RELEASE WORKSPACE SCRATCH CONTROL_USER WORKER_USER' >&2; exit 64; }
name=$1; release=$2; workspace=$3; scratch=$4; control=$5; worker=$6
[[ "$name" =~ ^rcm-[a-z0-9-]+$ && "$control" =~ ^[a-z0-9-]+$ && "$worker" =~ ^[a-z0-9-]+$ && "$worker" != "$control" ]] || exit 64
for p in "$release" "$workspace" "$scratch"; do
  [[ "$p" =~ ^/[a-zA-Z0-9/._-]+$ && "$p" != / && "$(realpath -e -- "$p")" = "$p" ]] || exit 64
done
[[ -x "$release/bin/node" && -x "$release/deploy/full-access-worker/mount-views.sh" && -r "$release/dist/src/runtime/worker-entry.js" ]] || exit 64
cu=$(id -u "$control"); wu=$(id -u "$worker"); cg=$(id -g "$control"); wg=$(id -g "$worker")
[[ "$cu" != 0 && "$wu" != 0 && "$cu" != "$wu" && "$cg" != "$wg" ]] || exit 64
socket_dir="/run/$name-control"
views="/run/$name-views"
units=/etc/systemd/system
for target in "$units/$name.service" "$units/$name.socket" "$units/$name-views.service"; do
  [[ ! -e "$target" && ! -L "$target" ]] || { echo 'Unit already exists; refusing overwrite.' >&2; exit 65; }
done
cat > "$units/$name-views.service" <<UNIT
[Unit]
Description=Create private filesystem views for RCM full-access workers
RequiresMountsFor=$workspace $scratch
Before=$name.socket $name.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStartPre=/usr/bin/install -d -o root -g $cg -m 0710 $socket_dir
ExecStartPre=/usr/bin/install -d -o root -g root -m 0700 $views $views/workspaces $views/scratch
ExecStart=$release/deploy/full-access-worker/mount-views.sh up $workspace $scratch $views $cu $wu $cg $wg
ExecStop=$release/deploy/full-access-worker/mount-views.sh down $workspace $scratch $views $cu $wu $cg $wg
UNIT
cat > "$units/$name.socket" <<UNIT
[Unit]
Description=Private control-to-worker channel (RCM)
Requires=$name-views.service
After=$name-views.service

[Socket]
ListenStream=$socket_dir/worker.sock
SocketUser=$control
SocketGroup=$cg
SocketMode=0600
FileDescriptorName=rcm-worker
RemoveOnStop=yes

[Install]
WantedBy=sockets.target
UNIT
cat > "$units/$name.service" <<UNIT
[Unit]
Description=RCM ordinary full-access worker (separate identity)
Requires=$name-views.service
After=$name-views.service

[Service]
User=$worker
Group=$wg
UMask=0077
WorkingDirectory=/
Environment=PATH=/usr/local/bin:/usr/bin:/bin
ExecStart=$release/bin/node $release/dist/src/runtime/worker-entry.js serve --private-pids --workspace-root $workspace --scratch-root $scratch
NoNewPrivileges=yes
PrivateTmp=yes
PrivateDevices=yes
PrivatePIDs=yes
ProtectHome=yes
ProtectSystem=strict
ProtectProc=invisible
ProtectKernelModules=yes
ProtectControlGroups=yes
ProtectKernelTunables=yes
RestrictSUIDSGID=yes
InaccessiblePaths=-/run/credentials -/run/remote-coding-mcp-models.sock $socket_dir
BindPaths=$views/workspaces:$workspace $views/scratch:$scratch
ReadWritePaths=$workspace $scratch
CapabilityBoundingSet=
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
TasksMax=128
MemoryMax=800M
MemorySwapMax=128M
CPUQuota=140%
LimitCORE=0
LimitNOFILE=1024
KillMode=control-group
TimeoutStopSec=10
UNIT
printf 'Prepared units for %s; socket path: %s/worker.sock\n' "$name" "$socket_dir"
