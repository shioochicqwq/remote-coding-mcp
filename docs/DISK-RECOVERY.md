# Recovering an RCM volume that is full

RCM checkouts, control-plane data, and the filesystem backing a checkout loop
image may have independent capacity limits. Check bytes **and** inodes before
an install/build. On Linux use:

    findmnt -T "$WORKSPACE_DIR"
    findmnt -T "$DATA_DIR"
    df -h "$WORKSPACE_DIR" "$DATA_DIR" /
    df -i "$WORKSPACE_DIR" "$DATA_DIR" /

If checkouts live on a loop device, the host administrator can identify its
backing file with losetup. Deleting guest files typically frees space inside
the guest filesystem, **not** on the host filesystem holding the backing image.
Do not shrink, discard, or remove the live image from disk. Recover the host
volume separately if it is also full.

## Prepare while there is room

The Linux-only recovery script is shipped under bin/ in the release and needs util-linux flock. Run it
from the installed release with its installed Node binary; neither the script
nor Node should depend on the checkout partition being writable. Pass the
effective, canonical directory explicitly in WORKSPACE_DIR or DATA_DIR.
Do not source deployment secrets just to run disk recovery.

    WORKSPACE_DIR=/canonical/workspaces node bin/rcm-disk-recovery.mjs status --volume workspaces
    WORKSPACE_DIR=/canonical/workspaces node bin/rcm-disk-recovery.mjs provision --volume workspaces

Run this as the same local operator account for provisioning, status, and
release. The mount directory must be owned by root or the operator, not
group/world-writable, and under trusted ancestors. Do not point the command
at an untrusted checkout. The helper locks the existing directory inode without creating a lockfile. If another operator has the lock, retry after their command finishes. TLS credentials and MCP job state are not used.
The command will allocate 32 MiB under a fixed, private name only when at
least 128 MiB and a free inode are available. Do not provision twice on the
same filesystem: if DATA_DIR and WORKSPACE_DIR are different mounts, check
and provision separately using --volume data and DATA_DIR where needed.

## Recovery without workspace/control-plane writes

    WORKSPACE_DIR=/canonical/workspaces node bin/rcm-disk-recovery.mjs release --volume workspaces --yes

This does not start the service, launch a job, write a log, edit a checkout,
or rewrite state. It verifies the one named reserve and unlinks it. If no
reserve was previously provisioned, there is nothing to release. The result
reports allocation size rather than promising that exact gain in logical
capacity (snapshots, quotas and backing files may change actual reclamation).
Status works with neither free blocks nor free inodes, provided the existing
mount and command remain readable; no reserve does not affect status.

Use the headroom to stop the writes that exhausted capacity and recover
more space. Inspect candidate usage with workspace list, and preview
workspace clean or workspace purge without --yes first. Use the
existing operator confirmation flow for stale workspaces and offline
maintenance when you cannot guarantee there is no active job or delegated
session. Never interpret directory names (especially under .git) as proof
they are disposable. Preserve source, dirty files, evidence, job logs and
session data unless individually reviewed. Do not use --force as a default
recovery response. Once stable, prepare a new reserve and document what was
reclaimed. An interrupted provision may leave a partial recognizable
reserve; status reports its actual allocation and confirmed release can
remove it.

The reserve is intentionally small and one-shot. It is not a quota, generic
recursive deletion tool, cache classifier, or substitute for monitoring the
workspace and backing filesystem separately.

## Test evidence

    node --test tests/disk-recovery.mjs

Linux tests allocate a real nonsparse reserve in a temporary directory,
verify the exact released allocation and preserve unrelated evidence.
They inject ENOSPC / zero available blocks and inodes to verify no writes
or writable opens are needed for status and release, and that provisioning
failure does not leak the partial reserve. They reject a symlink, hardlink,
unknown file, unconfirmed release, and unsafe directory. The injected test
does not fill a host or production workspace volume.

A live low-space probe was also run in an 8 MiB tmpfs created in a private
user/mount namespace (not the host /tmp). A 1 MiB marked partial reserve
was used to fit the tiny test volume; a filler write received ENOSPC.
The command reported zero available bytes, then released 1,052,672 allocated
bytes and reported that much available. A new write succeeded and the
existing evidence file was intact. Reproduce only in a private namespace
with a size-checked tmpfs (never fill a shared volume):

    export NODE="$(command -v node)"
    unshare --user --map-root-user --mount sh -ec '
      mount -t tmpfs -o size=8388608,nr_inodes=32,mode=0700 tmpfs /tmp
      [ "$(stat -f -c "%T:%b" /tmp)" = "tmpfs:2048" ]
      export WORKSPACE_DIR=/tmp
      printf "RCM emergency disk reserve v1\n" > /tmp/.rcm-emergency-reserve-v1
      chmod 600 /tmp/.rcm-emergency-reserve-v1
      dd if=/dev/zero bs=1M count=1 >> /tmp/.rcm-emergency-reserve-v1
      printf evidence > /tmp/sentinel
      if dd if=/dev/zero of=/tmp/filler bs=256K count=64; then exit 2; fi
      "$NODE" bin/rcm-disk-recovery.mjs status --volume workspaces
      "$NODE" bin/rcm-disk-recovery.mjs release --volume workspaces --yes
      test "$(cat /tmp/sentinel)" = evidence
      printf recovered > /tmp/new-write
    '

## Deployment and rollback preparation

- Verify the installed release contains both bin/rcm-disk-recovery.mjs and,
  if using opt-in disposable job cache sweeps, bin/rcm-cache-run. Verify the
  installed Node and host flock are accessible even when the workspace mount
  is read-only or full. Use the actual service mount paths, not a worker view.
- As the designated recovery operator, record workspace and control-plane
  mount IDs/device names, backing image (if any), available blocks and inodes,
  and the command path. Verify status for both mounts, then provision on
  each distinct filesystem only after capacity and operator ownership are
  reviewed. Provisioning deliberately spends 32 MiB and one inode.
- Do not auto-release the reserve on startup or upgrades. Keep it across an
  RCM code rollback; these standalone commands require no database migration.
  To stop using the feature, preview status and release the operator-owned
  reserve explicitly while the helper is still installed.
- For an initial smoke check, use a private throwaway filesystem only. Do not
  intentionally fill either production mount, or use a production emergency
  reserve as a test artifact. If the process cannot mount a test filesystem,
  run the injected ENOSPC suite and label the result accordingly.
