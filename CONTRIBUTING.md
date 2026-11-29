# Contributing

## Setup

```bash
npm ci
npm run build
```

## Checks

```bash
npm test                          # unit + integration tests
RCM_TEST_BWRAP=1 npm test         # adds live bubblewrap tests (Linux only)
npm run verify:mcp                # HTTP and MCP protocol compatibility
```

All three must pass before a pull request. If a check cannot run on your platform, say so in the pull request instead of skipping silently.

## Ground rules

- Keep the public tool surface stable. Adding optional parameters is fine; renaming or removing a tool is a breaking change and needs a version bump.
- Keep every tool response as MCP `TextContent` with static, flat schemas and accurate `annotations`.
- Never commit secrets, tokens, hostnames, IP addresses, or personal infrastructure details. Use `example.com` in documentation and tests.
- Do not weaken the isolation boundary to make a test pass. `development` is the only unsandboxed profile, and it stays local.
- Do not push to `main` on a fork's upstream repository, and never force-push.
- Conventional commits are preferred (`feat:`, `fix:`, `docs:`, `chore:`).

## Tests for behavior changes

A bug fix should come with a regression test that fails before the change. Bounds, cursors, and error codes are part of the contract: test the boundary, not only the happy path.
