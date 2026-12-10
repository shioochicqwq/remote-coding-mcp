# Reusing pinned runtimes across workspaces

The release Node is already shared by bubblewrap command jobs. Local command jobs now prepend its directory to their scrubbed PATH so RCM can use its Node even when the public worker PATH lacks one. Podman remains image-controlled.

Service-side opt-ins only (not project or MCP input):

| Setting | Artifact | Bubblewrap | Local |
| --- | --- | --- | --- |
| `RCM_SHARED_NODE` | Pinned Node executable | `node` on PATH | Node directory on PATH |
| `RCM_SHARED_NPM_DIR` | Matching npm package dir | `npm` and `npx` on PATH | `node "$RCM_NPM_CLI"` |
| `RCM_SHARED_DSH_DIR` | Clean public DSH installed distribution | `$RCM_DSH_ARTIFACTS` | `$RCM_DSH_ARTIFACTS` |
| `RCM_SHARED_PACKAGE_ARCHIVES` | Audited public package tarballs | `$RCM_PACKAGE_ARCHIVES` | `$RCM_PACKAGE_ARCHIVES` |

A standard npm package directory next to the selected Node is detected automatically in bubblewrap. These settings do not share DSH sessions, select a provider, or inject credentials. Invoke DSH's package entry with the matching Node, and use a private writable DSH home for isolated testing.

Choose canonical version-specific paths, never a mutable `current` link. The operator controls the artifact tree and must keep it nonwritable by workers. Do not expose homes, secrets, session trees, npm config, untrusted installer output, or nested mounts. Bubblewrap binds these artifacts read-only; the local backend relies on host filesystem permissions. Install updates side-by-side, change the service pin and restart during maintenance. Keep the prior artifact version until old jobs have finished. RCM never deletes shared versions.

## Dependency caches

Do not mount a writable npm cacache, pnpm store, or shared node_modules across trust domains. One safe way to reuse data for an offline test is a versioned, administrator-owned set of immutable tarballs: `npm install --offline --ignore-scripts "$RCM_PACKAGE_ARCHIVES/tiny-fixture-1.0.0.tgz"`. Verify the tarball against a trusted checksum or lockfile where integrity matters. A tarball set is not a registry mirror or a drop-in cache for an arbitrary lockfile.

For normal projects use the existing registry-only dependency route and a lockfile. Use the private default or an explicit project-local disposable npm `--cache` or pnpm `--store-dir`. For CI, use immutable verified restores scoped by trust domain, platform, package-manager version and lockfile digest. Never delete sources, session state, evidence or cache data used by an active job.

## Staged alpha.3 migration (operator runbook, not applied)

1. **Inventory and pin.** Locate the existing complete official DSH 0.2.3-alpha.3 installation and read its package metadata to verify the exact version and CLI entry. Record the canonical entry and an exact Node distribution path. Use the existing RCM release Node where compatible; verify `node --version` and `node -e 'require("node:sqlite")'` with that exact executable. Do not use a `current` alias, the old alpha.2 wrapper, or a DSH home with models/credentials/session data as the artifact. A leftover Node distribution in an alpha.2 directory is not itself a DSH alpha.2 installation.
2. **Check before mounting.** Confirm the candidate directory contains only the intended public runtime, is not writable by command workers, and has no subordinate mounts (`findmnt` on Linux, including same-device binds). Use one canonical artifact dir per version. Compare `df -h /` and `df -h "$WORKSPACE_DIR"`; the loop filesystem and its backing storage are separate capacity checks. Reuse a complete runtime in place only if it meets these requirements. If not, measure disk headroom before staging a clean copy; never repurpose an active app's runtime or session tree in place.
3. **Canary.** On a staged service using a separate control state and the already-provisioned runtime, set only `RCM_SHARED_DSH_DIR` at first. Set `RCM_SHARED_NODE` and optionally `RCM_SHARED_NPM_DIR` only if the default release Node/npm are unsuitable. This does not change the DSH delegation provider configuration. Restart the staging service, then from two disposable workspaces check Node version and SQLite, the expected DSH version using its pinned CLI entry, identical runtime provenance, separate session homes and dependencies, and offline fixture install plus independent cache eviction/rebuild. In bubblewrap, verify that creating a new marker under `$RCM_DSH_ARTIFACTS` fails (use a disposable staged artifact, never a live installation); mount-argument tests alone don't prove sandbox behavior. Check idle and in-flight jobs before and after.
4. **Rollout and rollback.** After staging acceptance and a separate deployment approval, wait for jobs to finish, retain the previous config and runtime paths, and roll out the service pin first. To roll back, restore the previous service config/release and restart when idle. Leave both app state and workspaces untouched. Review any legacy runtime or wrapper for live consumers, open files and service references separately; do not delete alpha.2 or a bundled Node as part of this rollout.

Validation at service startup detects obvious path aliases/overlaps, invalid npm entry points, and nested mounts in the configured Linux directories. It is not a content scanner, filesystem sandbox for the local backend, or guarantee about a later administrator-initiated mount/change. Keep the artifact publication path immutable for the duration of all jobs and never include secrets.

## Dev-sg evidence and limits

`du -sh` found on Dec 9 that the then-present alpha.2 DSH distribution occupied 1.5 GiB (1.3 GiB app; 204 MiB Node distribution), and two RCM release Node binaries are 122 and 121 MiB. Sharing the chosen artifact creates no duplicate runtime copy per checkout. Project dependencies and state still consume workspace disk. These are rounded observed baseline sizes, not claimed production savings: the branch was not deployed, and alpha.2 does not replace the project's alpha.3 pin. On Dec 10, the alpha.2 app was no longer present; we did not remove or repurpose the remaining Node tree. No alpha.3 artifact path is verified for dev-sg yet; use the inventory gate above rather than substituting a guessed path.

`tests/runtime-artifacts.test.ts` covers read-only mount arguments and path validation. With `RCM_TEST_NPM_CLI` pointing to the trusted npm CLI, it also runs two actual concurrent offline npm installs using one shared fixture archive and one Node binary, checks separate dependencies and cacaches, then deletes one fixture's regenerable files and rebuilds it.
