# Contributing

## Setup

```bash
npm ci
npm run build
```

Node.js >= 20.19. The service and the CLI use only Node.js builtins plus the two runtime dependencies in `package.json`.

## Checks

```bash
npm test                          # build + unit and integration tests
RCM_TEST_BWRAP=1 npm test         # adds the live bubblewrap and dependency-network tests (Linux only)
npm run verify:mcp                # HTTP and MCP protocol compatibility
node scripts/measure-tools.mjs    # tools/list size and per-tool schema bytes (offline, read-only)
```

All of the first three must pass before a pull request. If a check cannot run on your platform, say so in the pull request instead of skipping silently. `npm test` prints skips for tests that need `git`, `systemctl`, or `RCM_TEST_BWRAP=1`.

`node scripts/measure-tools.mjs` compares the tool surface against `scripts/tool-cost-baseline.json`; use `--update-baseline` only when a schema change is intended, and explain the size change in the pull request.

## The `rcm` dev workflow

`bin/rcm.mjs` is a thin entry point over `dist/src/cli/`; there is no separate build step.

```bash
node bin/rcm.mjs --help
node bin/rcm.mjs version --json
node bin/rcm.mjs doctor --json            # read-only, non-zero on FAIL
```

Run a real `setup` against throwaway directories so you never touch `/opt`, `/etc`, `/var` or systemd:

```bash
node bin/rcm.mjs setup --non-interactive --no-service \
  --prefix /tmp/rcm-dev/opt --etc /tmp/rcm-dev/etc --var /tmp/rcm-dev/var \
  --port 3101 --public-url http://127.0.0.1:3101 --repos demo/repo
```

Every management command accepts the same `--prefix/--etc/--var/--data/--unit-name` flags, or `RCM_PREFIX`, `RCM_ETC`, `RCM_VAR`, `RCM_DATA`, `RCM_WORKSPACE_DIR`, `RCM_CLI_ROOT`, `RCM_UNIT_DIR`, `RCM_UNIT` and `RCM_BIN_DIR` from the environment. Point them at the same throwaway layout when exercising `status`, `client`, `workspace` or `uninstall`.

- `setup --no-service` writes configuration and directories but creates no service user, unit or running process. Use it for every local experiment, and delete the throwaway `<etc>` directory afterwards: if a GitHub credential is available (file, `GITHUB_TOKEN`, or `gh auth token`), setup copies it into `<etc>/github-token` with mode `0600`.
- `--non-interactive` requires `--port`, `--public-url` and `--repos`; interactive mode requires a TTY.
- `client create` refuses to overwrite an existing credential file; use a fresh `--out` or delete the old file yourself.
- `workspace clean` previews first and deletes only with `--yes`. `node dist/src/index.js workspace clean` is the lifecycle command with stricter checks (running jobs, published branch); see [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).
- `uninstall --purge` is destructive and requires `--yes`.

When changing the CLI, keep the fail-closed rules: never add an unsandboxed fallback, never weaken the registry checks, and keep destructive commands previewing by default.

## Release artifacts

```bash
scripts/build-release.sh --version 0.2.0 --arch x64
```

The script requires `package.json`, `src/config.ts` (`SERVICE_VERSION`) and `--version` to agree, runs a clean build, prunes dev dependencies, refuses to package secrets or `.env` files, and emits the tarball, `SHA256SUMS` and a manifest. Tag the release and upload all three; `install.sh` and `rcm update` verify the checksum before extracting.

## Ground rules

- Keep the public tool surface stable. Adding optional parameters is fine; renaming or removing a tool is a breaking change and needs a version bump.
- Keep every tool response as MCP `TextContent` with static, flat schemas and accurate `annotations`.
- Never commit secrets, tokens, hostnames, IP addresses, or personal infrastructure details. Use `example.com` in documentation and tests.
- Do not weaken the isolation boundary to make a test pass. `development` is the only unsandboxed profile, and it stays local.
- Do not push to `main` on a fork's upstream repository, and never force-push.
- Conventional commits are preferred (`feat:`, `fix:`, `docs:`, `chore:`).

## Tests for behavior changes

A bug fix should come with a regression test that fails before the change. Bounds, cursors, and error codes are part of the contract: test the boundary, not only the happy path.

New in this release:

- `tests/cli.test.ts` — `setup --non-interactive` validation and idempotence, `doctor --json` shape, client create/list/revoke, workspace clean refusal, uninstall retention/purge, status.
- `tests/workspace-lifecycle.test.ts` — usage accounting, cleanup preview exclusions, byte/count budgets, job-log pruning.
- `tests/dependency-network.test.ts` — allowlist normalization and label-boundary matching, egress address blocking, proxy environment, socket permissions, `cwd` validation, live registry install, socket teardown.

Run the live ones with `RCM_TEST_BWRAP=1 npm test` on Linux before merging changes to `src/net/**`, `src/runtime/sandbox.ts`, or the Git broker.
