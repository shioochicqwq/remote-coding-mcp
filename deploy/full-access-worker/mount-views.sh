#!/bin/bash
# Run only as a privileged systemd oneshot with root-owned configuration.
# Linux util-linux 2.39+ and an ID-map capable filesystem are required.
set -euo pipefail
[[ $# = 8 && $EUID = 0 ]] || exit 64
mode=$1; workspace=$2; scratch=$3; views=$4; control_uid=$5; worker_uid=$6; control_gid=$7; worker_gid=$8
for id in "$control_uid" "$worker_uid" "$control_gid" "$worker_gid"; do
  [[ "$id" =~ ^[1-9][0-9]{0,9}$ ]] || exit 64
done
[[ "$control_uid" != "$worker_uid" && "$control_gid" != "$worker_gid" ]] || exit 64
for d in "$workspace" "$scratch" "$views"; do
  [[ "$d" = /* && "$d" != / && "$(realpath -e -- "$d")" = "$d" && -d "$d" ]] || exit 64
done
[[ "$(stat -c '%u:%a' -- "$views")" = '0:700' ]] || exit 64
for v in workspaces scratch; do
  [[ -d "$views/$v" && ! -L "$views/$v" ]] || exit 64
done
case "$mode" in
  up)
    for source in "$workspace" "$scratch"; do
      [[ "$(stat -c '%u:%g:%a' -- "$source")" = "$control_uid:$control_gid:700" ]] || exit 64
    done
    ! mountpoint -q "$views/workspaces" && ! mountpoint -q "$views/scratch" || exit 64
    mount --bind --map-users "$control_uid:$worker_uid:1" --map-groups "$control_gid:$worker_gid:1" -- "$workspace" "$views/workspaces"
    if ! mount --bind --map-users "$control_uid:$worker_uid:1" --map-groups "$control_gid:$worker_gid:1" -- "$scratch" "$views/scratch"; then
      umount -- "$views/workspaces"
      exit 1
    fi
    ;;
  down)
    for v in scratch workspaces; do
      if mountpoint -q "$views/$v"; then umount -- "$views/$v"; fi
    done
    ;;
  *) exit 64 ;;
esac
