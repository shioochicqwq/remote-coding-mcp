# Disk pressure: what this branch changes

**Dec 10 follow-up:** [Native Linux validation and deployment gates](DISK-ROLLOUT-DEC10.md).
The standalone disk branch must not replace the deployed dev-sg release directly.

## Daily operations

Use the existing `workspace_status` with `{workspace_id, storage:"capacity"}` first.
It authorizes the request against the workspace, then reads the filesystem counters
for the workspace, the control plane, and the host root. These are separate views,
**not additive**: a device ID appearing twice is the same volume. No Git, job record,
log, checkout write or scan is needed. Omit `storage` for the unchanged Git status.
Use `storage:"breakdown"` for the top 12 checkout entries by allocated bytes:
no file contents, symlink traversal, or cross-device traversal. Hardlinked inodes
are counted once; a capped walk (60,000 entries or 1.75s) reports a lower bound.
Isolated deployments use the existing read-only worker; a busy or unavailable
worker can still be diagnosed with capacity mode. Neither apparent sizes nor
the breakdown grant permission to delete a single file.

All native `exec` jobs check the available bytes and inodes before allocating a log.
Under the floor, use capacity mode and the independent host recovery/cleanup path.
For installation via `network:"dependencies"`, admission checks a
default workspace estimate of 128 MiB plus a 64 MiB free-space floor. Specify
`expected_disk_bytes` for large offline builds/unpacks, including tools that use
their own caches. The check runs before job/log creation. A single service process
reserves overlapping declared allocations for the lifetime of a job, releasing
on errors and exit; it never reserves the same physical volume twice for a
single request. `RCM_INSTALL_ESTIMATE_BYTES` and `RCM_DISK_FLOOR_BYTES` are
operator-configured byte counts. This is admission control, **not a quota**:
external processes, undeclared growth, concurrent service instances, and the
backing file of a sparse image can still exhaust space. Separate the control
plane and checkouts, and monitor both the host and the loop device.

* [Version-pinned runtime and package archives](SHARED-RUNTIMES.md): one operator-managed
  copy of each runtime, no shared writable node_modules or private credentials.
* [Disposable caches](DISPOSABLE-CACHE.md): separate per-job caches with active leases;
  cleanup preview and explicit stale-cache sweep. No deletion based on a name in an arbitrary checkout.
* [Emergency reserve](DISK-RECOVERY.md): operator-only, shipped in the release, works
  when no broker can start; provision a small reserve before the incident.
* Whole-workspace purges are **not** cache cleanup. Drain/stop new jobs first,
  inspect `workspace list` plus old sessions, unpublished files, ignored files,
  and evidence inside Git metadata, then select individual workspaces and explicitly confirm.
  Do not run a forced purge to make room for an install. Never treat
  `.git/alpha3-final-acceptance`, `node_modules` or any similarly named directory
  as sufficient evidence of disposability.

A successful isolated startup now leaves one empty, service-owned mode-0700
`.rcm-sandbox-probe-v1` directory under WORKSPACE_DIR. Subsequent starts reuse it
read-only rather than allocating and unlinking a fresh inode for every probe.
On first upgrade with zero headroom, release a reserve (or free verified disposable
data) before startup. Failed sandbox checks still refuse startup.

There are no migrations, new OAuth permissions, protocol catalog entries, services
or automatically scheduled cleanup jobs. Old workspace/job records and IDs are
read unchanged. New pins are opt-in; a service restart is needed for configuration
changes. No production deployment, package publication, image trim, or live
cache cleanup was part of development.

## Measurements on dev-sg (2026-12-09 UTC)

Read-only host inspection: root `/dev/sda1` 41,876,460 KiB total,
2,315,816 KiB available (95% used). `/dev/loop0` workspace filesystem:
4,109,024 KiB total, 2,216,672 KiB available (43% used). Backing file
4,294,967,296 B logical / 4,284,999,552 B allocated (99.77%). The workspace,
scratch and idmapped views use the same loop. Workspace tree sample was 720 MiB;
the host DSH alpha.3 runtime was about 1000 MiB; npm/pnpm caches sampled on
the host were 7.6/19 MiB. Separate pre-existing alpha.2 runtime about 1.5 GiB.
The old 1.2 GiB dsh-purge acceptance host/cache had already been cleared, so it
is **not** a new saving. These figures are samples, not deletion candidates.
Deleting a checkout file frees blocks *inside* ext4; it does not imply equivalent
host space recovery. Discard or sparse-image conversion was not attempted.

**Controlled before/after**, not projected production savings: in a private
64 MiB Linux tmpfs with two fresh workspace mountpoints, copying the *same real*
npm 11.19.1 distribution into both used 33,336 KiB of additional volume blocks.
Replacing both copies with read-only bind mounts of the same existing version
used **0 KiB extra workspace blocks**. npm reported 11.19.1 in both workspaces
both times. The shared host artifact still occupies disk. This comparison
does not assume every dependency or DSH state can be shared.

**Recovery under actual ENOSPC**: `node tests/disk-enospc-probe.mjs` after building
starts an isolated local test server with control data outside a private 8 MiB
tmpfs, fills *only that mount*, and calls actual HTTP MCP tools. At zero free
bytes disk status listed the existing evidence; a build was refused before any
job record was created. The independent recovery test released 1,052,672 allocated
bytes from a marked partial reserve on an 8 MiB private tmpfs and verified a
new write plus unchanged evidence. This is not a claim that a deployed AS or
proxy will stay online after an unrelated full host root; use the offline utility
when the server or auth layer cannot start.

## Test matrix and release gate

- Build: pinned dependency lock `npm ci --ignore-scripts`, TypeScript + web bundle.
- MCP compatibility verifier: PASS, 18 tools, negotiated 2025-11-25; existing default
  TextContent, optional images, piped stdin, and GET behavior unchanged.
- Actual MCP HTTP + full tmpfs: PASS (see above). Offline recovery and confirmed cache
  sweeps are independent of the job subsystem.
- Full repository tests, same RCM worker and identical lockfile: baseline `ca8904b`
  **210 pass / 25 fail / 21 skip**; this branch before final defensive guard tests
  **221 pass / 25 fail / 21 skip**. The sorted list of 25 failing test names matched
  exactly. Failures included CLI root/layout permissions, idmapped chmod, and long
  scratch paths for UNIX domain sockets (EINVAL). This is **not a green suite**.
- Final targeted regression (actual npm CLI, runtime admission, recovery, disposable caches,
  MCP lifecycle and workspace lifecycle): **24 pass / 0 fail / 1 opt-in sandbox skip**.
- Existing persistence/restart and controlled push MCP tests pass. Old IDs and state
  file schemas do not change. This did not live-upgrade RCM or resume a real dev
  session across that upgrade. Roll out a service restart only after draining jobs.
- The optional full bubblewrap MCP run `RCM_TEST_BWRAP=1` failed the sandbox startup
  self-test inside this worker. Mount argument tests plus independent Linux
  read-only bind and private tmpfs tests passed, but they do not replace an
  end-to-end production-like bubblewrap run. Re-run the full suite and sandbox
  acceptance on normal native Linux CI before merging/deploying.
- The offline npm integration is reproducible by setting `RCM_TEST_NPM_CLI` to a
  pinned npm CLI and running `node --test dist/tests/runtime-artifacts.test.js`.
  The small-mount probe is explicit, not a default portable test; Linux user/mount
  namespaces are required.

Do not silently change live worker pins or delete workspace trees to realize the
example savings. Rollout proposal: audit the branch, take a read-only snapshot,
provision one emergency reserve per distinct filesystem, trial managed caches and
shared read-only runtime paths on one non-production workspace, then compare disk
usage and real task success before wider adoption.
