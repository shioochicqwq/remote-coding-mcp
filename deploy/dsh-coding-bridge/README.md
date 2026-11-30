# DSH coding stdio bridge

A dedicated Linux DSH profile for Remote Coding MCP. One stdio connection owns one DSH Agent and mounts a reduced `pareto` preset: the official `read`, `write`, `edit`, and `bash` tools and Pareto's real atomic `batch_edit` tool. No model provider, model credentials, approval, image output, or background-job tools are mounted. MCP tool results are text blocks. The shell runs in the foreground, has a 15-second default/30-second maximum timeout, and is never promoted to a DSH background job.

## Invocation

Use the absolute executable path to `launch` as the DSH runtime install path in RCM. From a checkout directory, the launch contract is:

```sh
DSH_HOME=/absolute/path/to/fresh-private-directory \
DSH_WORKSPACE=/absolute/path/to/checkout \
DSH_CLI_PATH=/absolute/path/to/node_modules/@deepseek-ai/dsh/lib/bin.js \
DSH_PARETO_PATH=/absolute/path/to/pareto-3f5e21d6 \
DSH_NODE_PATH=/usr/local/bin/node \
/absolute/path/to/deploy/dsh-coding-bridge/launch --profile rcm-coding-mcp --preset pareto
```

- Install the complete `@deepseek-ai/dsh@0.2.3-alpha.2` npm runtime and the reviewed Pareto package (`dsh-preset-pareto@0.2.1`, commit `3f5e21d6`), outside the checkout and writable only by the administrator. Node must meet DSH's Node requirement (`^24.22.3 || >=26.13.1`); the default executable is `/usr/local/bin/node`. The bridge uses the MCP Server SDK bundled with official DSH CUA MCP, not CUA itself. A version check is not a substitute for installing the reviewed package from a trusted source.
- The caller owns the lifecycle of `DSH_HOME`: create an empty mode-0700 directory outside the workspace for each connection, then remove it after exit. The launcher provisions only its private profile and links the preinstalled packages; it does not run npm, alter a normal DSH profile, or read the checkout's `.env` at startup.
- `DSH_WORKSPACE` must be the absolute path to an existing checkout; start the launcher with that directory as its current working directory. `--preset pareto` is optional; any other profile or preset is rejected.
- The launcher replaces itself with the pinned DSH CLI (one process to supervise). Connect over MCP stdio, keep stdin open until responses arrive, and close stdin or send SIGTERM to end the connection. Only protocol messages go to stdout; diagnostics go to stderr.

## Security boundary

The dedicated file tools reject paths outside the checkout. This path check and the launcher’s environment allowlist are **not** a sandbox: `bash` is arbitrary local shell execution with the permissions of the bridge user, can reach its network and readable files, and must not share a user with privileged credentials. DSH-managed jobs are absent; that does not prevent shell code from attempting to launch descendants. Use only with trusted callers and an explicitly opted-in local execution backend. Do not install this bundle in a normal interactive, Web, or Desktop profile.
