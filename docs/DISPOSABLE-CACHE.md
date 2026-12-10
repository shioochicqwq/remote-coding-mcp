# Opt-in disposable dependency cache (Linux)

Use this when a trusted owner needs a temporary **npm download cache**, to
avoid a forgotten cache consuming checkout space. It is separate from projects,
job state, and sessions. This script is not a global cache, not a cross-workspace
trust boundary, and not a workspace cleanup command.

Provision an empty, dedicated directory outside all checkouts, service state,
session data and credentials. Choose a volume with adequate free capacity and
do not mount unrelated data inside this directory. Use the same non-root owner
UID that will run the job; do not use sudo/root, a directory writable by
a different user, or a root reachable by untrusted jobs sharing the same UID.
For sandboxed workers mount only the cache area for one trust domain, not
another owner/worker's cache volume. The utility does not change RCM sandbox
mounts, auto-purge existing workspace files, or decorate all RCM commands.

    export RCM_DISPOSABLE_CACHE_ROOT=/canonical/private/disposable-npm
    install -d -m 700 "$RCM_DISPOSABLE_CACHE_ROOT"
    (umask 077; set -C; printf 'rcm-cache-root-v1\n' > "$RCM_DISPOSABLE_CACHE_ROOT/.rcm-cache-root")
    bin/rcm-cache-run run -- npm ci

Use an absolute installed path to the helper when running it from a project. The
worker gets unique npm_config_cache and NPM_CONFIG_CACHE paths; the project
still owns its own node_modules and lockfile. The wrapper does not alter PATH,
npm registry settings, network restrictions, pnpm's separate store, or the
running Node/npm versions. A new disposable job intentionally does not reuse a
previous job's cache. For deduplication use a separately curated read-only
runtime or administrator-configured cache under a single trusted owner.

The wrapper uses kernel flock locks on the root and per-run directories, so a
sweep cannot delete a still-active managed cache. Locks require a Linux local
filesystem that implements flock correctly; do not use it on network
filesystems. Run a foreground command and wait for any subprocesses needing
the cache before it returns. Daemons that outlive the command and close their
inherited lock descriptor are unsupported. Commands may fail, but normal
completion or error cleans the cache and preserves the command's exit code.
A forcibly killed wrapper may leave a cache; a live child holding a lease will
still prevent collection. This is not protection against malicious processes
running as the same UID with direct access to the private cache root.

    bin/rcm-cache-run sweep           # reports active and reclaimable managed caches
    bin/rcm-cache-run sweep --yes     # rechecks and removes only unlocked managed caches

Sweep requires no new files or job-state writes. It ignores unknown entries,
symlinks and directories without valid per-run markers, including an interrupted
reservation that never acquired a marker. A marker is not enough on an unsafe or
arbitrarily shared filesystem. Inspect uncertain or unrecognized files manually;
do not try to create a marker on old data to make it deletable.

Tests: node --test tests/disposable-cache.mjs on non-root Linux. Exercises
two concurrent foreground jobs, actual held kernel locks during sweep, SIGKILL
residue, an inherited lock that keeps a surviving job safe, explicit preview
then reclaim, cleanup after normal/failing commands, and protection of an
unknown directory and symlink.

Cleanup also refuses any mountpoint at or below a candidate path, including
a bind mount of the same device. Mount checks use the current Linux mount
namespace and fail safe if its mount table cannot be read or parsed. Do not
change mounts concurrently with the cache tool. The mount parser was tested
against a real same-device nested bind mount under an 1 MiB private tmpfs,
with the mounted sentinel preserved.

An RCM version rollback does not write or remove cache data. When retiring an
opt-in cache root, stop its users, run dry-run sweep, then apply individually
reviewed reclamation and keep unrecognized entries for manual handling. Keep
the helper in the release until that maintenance is complete.
