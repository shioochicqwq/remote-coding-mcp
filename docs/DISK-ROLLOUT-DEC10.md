## Dec 10 audit and rollout

### Deployment configuration

The sample below is for an isolated staging service with its own state and
workspace directory. Keep the existing live service untouched until the staged
checks succeed. Runtime pins are operator-owned paths, not MCP client inputs.

```dotenv
RCM_DISK_FLOOR_BYTES=67108864
RCM_INSTALL_ESTIMATE_BYTES=134217728
# Optional; do not guess these paths. Use the existing host installation.
# RCM_SHARED_NODE=/absolute/versioned/runtime/bin/node
# RCM_SHARED_NPM_DIR=/absolute/versioned/runtime/lib/node_modules/npm
# RCM_SHARED_DSH_DIR=/absolute/versioned/dsh-0.2.3-alpha.3/public-distribution
# RCM_SHARED_PACKAGE_ARCHIVES=/absolute/versioned/verified-tarballs
```

Back up workspace metadata, active session mappings, OAuth metadata, job state,
the service configuration and all non-reproducible checkout contents. The config
and state backups may contain secrets; keep them private. Use a separate test
volume, loopback endpoint, synthetic OAuth credentials and a checkout fixture for
the staging smoke. Keep node/npm entries under a fixed version with matching
ABI and inspect mount nesting, permissions and provenance as described in
[shared runtimes](SHARED-RUNTIMES.md). Do not expose an entire DSH home, local
plugins/configuration, or another worker's writable npm/pnpm store.

Budget for workspace and control/root independently. Check free blocks/inodes, then
provision at most one emergency reserve per filesystem where permitted. Test
`workspace_status` with and without its new storage option; run a short job, a
declared large-build refusal, and simultaneous dependency jobs in independent
workspaces; run a sweep preview while one disposable-cache lease is active;
verify that stale-only recovery is explicit and that non-reproducible evidence
survives. Stop onboarding new jobs before migration; drain ongoing builds and
sessions, record old service version and env, and adopt only a reviewed integrated version
without reusing or mutating a live process. Node, npm, DSH and archive paths
should be enabled one at a time; none are necessary to start with the default
behavior. Roll back the service/pins, not workspace metadata, if pointers were
unchanged. Verify old workspace, log, OAuth and legacy-client access after restart.
**Do not deploy the current standalone feature branch to dev-sg.** See the deployed-source gate below. See [cache leases](DISPOSABLE-CACHE.md) and [emergency recovery](DISK-RECOVERY.md)
for exact commands.

The alpha.3 runtime was independently measured on dev-sg in the prior round.
On this round RCM does not expose the host's private application installation;
the existing host helper returned HTTP 402. The real host alpha.3 path and
version launch through the command worker remain rollout checks, not an
assumption that the old alpha.2 wrapper or a duplicate install is needed.
`RCM_SHARED_DSH_DIR` makes an approved public runtime available to command jobs;
it does not automatically switch provider or its session storage.

### Evidence

- RCM with its hardened nested worker cannot launch the sandbox on this host
  (`bwrap: Can't open source /usr/bin: Function not implemented`); an independent
  Dot Cloud check also could not create the sandbox's loopback netlink socket.
  Neither result is accepted as a native sandbox pass.
- Dec 9's 25 full-suite failures have matching names on the original base and
  candidate in the original worker config. Re-running with an executable
  short `TMPDIR=/tmp` and fixture-friendly `umask 022` removes 13 failures
  associated with test fixture conditions (socket path lengths, file modes,
  executable or terminal fixtures). The 12 remaining failures were CLI
  setup/ownership cases and also failed in the matching baseline; the latter
  had one extra DSH bridge fixture failure.
- Linux mount and concurrency evidence: a private 8 MiB tmpfs exhausted both
  blocks and inodes; the offline CLI released 1,052,672 allocated bytes and one
  inode without a lockfile, preserved a sentinel and allowed a new write.
  The MCP HTTP ENOSPC probe with separate control storage passed independently.
- Native Linux branch acceptance uses `bash scripts/verify-resource-linux.sh --full`
  on the disposable Ubuntu runner, with bubblewrap, the pinned npm dependency
  graph and no model credentials. See the [actual runner logs](https://github.com/shioochicqwq/remote-coding-mcp/actions/runs/48449671145).
  Source `ca8904b` [passed its own normal Linux CI](https://github.com/shioochicqwq/remote-coding-mcp/actions/runs/47882749647).

### Deployed-source gate

The installed dev-sg isolated release manifest reports **0.5.9-agent.1** at
`384a84d1dc4e3472a923fa65510902cc255ec540`. The requested resource-development
base declares **0.5.8-agent.1**. That deployed source SHA is neither in the
workspace clone nor resolvable by the repository's GitHub API. No version bump
or reconstructed release was made.

Read-only comparison of compiled JS found additional behavior divergence,
not merely version branding. The shipped 0.5.9 agent path supports live DSH
models/presets and `agent_preset`/`reasoning_effort`; the requested feature
base does not carry those APIs. The installed persisted agent-session index
keys native IDs by (harness, ID), while this base keys by ID alone. The
candidate contains an AGY Remote adapter not in that shipped bundle.
Resolve provider/adapter policy and preserve the deployed DSH client contract
instead of assuming either adapter behavior should replace the other.

With an already installed release, run:

```bash
node tests/resource-upgrade-probe.mjs /path/to/installed-release
node tests/resource-upgrade-probe.mjs /path/to/installed-release --require-rich-session
```

The probe starts old and candidate code serially on private loopback ports
with disposable control files, not the installed service's live state.
On dev-sg the basic probe retained a workspace, MCP read/old job log, disk
diagnostics and the simple native session binding. It explicitly reported
that the standalone candidate **does not retain** the installed release's
preset and reasoning metadata on parsing. That is a real blocker to direct
upgrade, not a model or auth outage. No model was called for the test.

Before deployment: recover or publish the authoritative `384a84d1` source
(or its approved successor) to a development ref; reapply the isolated disk
commits to it preserving the installed agent session and MCP contract;
inspect conflicts particularly in `src/config.ts`, protocol registration and
runtime manager; version the resulting release; rerun the strict state
fixture, native Linux QA and non-production active client checks. Do not
point an older build at real existing state to try the migration.
