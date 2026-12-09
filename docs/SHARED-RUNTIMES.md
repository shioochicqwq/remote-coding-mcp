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

## Dev-sg evidence and limits

`du -sh` found an existing alpha.2 DSH runtime occupies 1.5 GiB (1.3 GiB app; 204 MiB Node distribution), and two RCM release Node binaries are 122 and 121 MiB. Sharing the chosen artifact creates no duplicate runtime copy per checkout. Project dependencies and state still consume workspace disk. These are rounded observed baseline sizes, not claimed production savings: the branch was not deployed, and alpha.2 does not replace the project's alpha.3 pin.

`tests/runtime-artifacts.test.ts` covers read-only mount arguments and path validation. With `RCM_TEST_NPM_CLI` pointing to the trusted npm CLI, it also runs two actual concurrent offline npm installs using one shared fixture archive and one Node binary, checks separate dependencies and cacaches, then deletes one fixture's regenerable files and rebuilds it.
