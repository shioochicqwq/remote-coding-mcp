# Existing Project Reuse Decision (Phase 0 — Section 15.4)

Evaluation date: **2026-11-29** (based on direct source inspection of pinned commits, not README claims).

## 1. Inspected Repositories

| Project | Pinned Commit | License | Runtime / Stack | Decision |
| --- | --- | --- | --- | --- |
| [`shioochicqwq/dsh-preset-pareto`](https://github.com/shioochicqwq/dsh-preset-pareto) | `3f5e21d6` (`v0.2.1`) | MIT | Node >=18 ESM | **Direct code reuse** of the verified atomic ordered `batch_edit` engine (`applyAtomicEdits`, `splitBom`, `countLiteralOccurrences`, `withFileMutationQueue`, `atomicWriteText`) and lean tool surface (no observation tax) in `src/runtime/pareto-edit.ts`. |
| [`bestagentkits/cloud-harness-mcp`](https://github.com/bestagentkits/cloud-harness-mcp) | `c8a503966f98` (`v2.4.0`) | MIT | TypeScript, 8-workspace monorepo, Node >=24 | **Pattern adoption only** (not forked). Its monorepo bundles an internal `agent-runtime-durable`, `model-gateway`, `dashboard`, and TTL-based runner, which conflicts with v0.1 non-goals (Section 13) and Node >=18 portability. We adopted its control-plane vs execution-plane credential separation and container hardening (`read_only: true`, `cap_drop: [ALL]`, `no-new-privileges:true`). |
| [`Manimaran-tech/bridge`](https://github.com/Manimaran-tech/bridge) | `60e7bd75828d` (`v1.2.1`) | MIT | Node >=18 CommonJS | **Not reused**. Targets a single user-selected local directory with interactive terminal attach and URL-token auth (explicitly disqualified for long-term production in Section 15.1). |
| [`doc-shashank/easy-mcp`](https://github.com/doc-shashank/easy-mcp) | `2104ea552c9d` (`v2.4.3`) | MIT | Node >=18 JS | **Not reused**. Single-folder local MCP with a web dashboard; lacks multi-workspace GitHub control plane and credential-isolated Git transport. |

## 2. Official Specifications Anchored

- **MCP TypeScript SDK**: `@modelcontextprotocol/sdk@1.32.2` (`StreamableHTTPServerTransport` in stateless JSON mode + `McpServer.registerTool`).
- **Google Connected Apps MCP Standards** (`https://developers.google.com/connected-apps/mcp/server-optimization`): MCP up to `2025-11-25`, single Streamable HTTP `POST` endpoint (`GET` returns `405`), `TextContent`-only responses (`structuredContent` unsupported), static flat schemas, explicit `annotations`.
- **Google OAuth 2.1 Guide** (`https://developers.google.com/connected-apps/mcp/oauth`): `/.well-known/oauth-authorization-server` + `/.well-known/oauth-protected-resource`, RFC 7591 DCR `/oauth/register`, PKCE `S256`, Google redirect allowlist, Persistent Linking (non-rotating `refresh_token`), `/oauth/revoke`.
