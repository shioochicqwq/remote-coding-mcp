# Security policy

## Reporting a vulnerability

Use GitHub's private vulnerability reporting (Security → Advisories → "Report a vulnerability") on this repository. Please do not open a public issue for an unfixed vulnerability.

Include the affected version or commit, the profile in use (`isolated`, `preview`, or `development`), and the smallest reproduction you can share safely. Never include a live token, private key, or someone else's repository content.

Expect an initial acknowledgement within about a week. This is a personal project without a paid security team; fixes are best-effort.

## Supported versions

Only the current `main` and the latest tagged release receive security fixes.

## Scope

In scope: sandbox escape from the `isolated` profile, credential disclosure across the control-plane/worker boundary, OAuth or authorization bypass, Git publication to an unintended branch or repository, and resource-exhaustion paths reachable by an authenticated client.

Out of scope: the `development` profile being unsandboxed (documented), denial of service from an operator-granted `mcp:write` client consuming its own quota, and issues that require an already-compromised host.

See [`docs/SECURITY.md`](docs/SECURITY.md) for the threat model and residual risks.
