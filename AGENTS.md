# AGENTS.md — Remote Coding MCP

- Runtime: Node.js >=18.18 ESM + TypeScript (`npm run build`, `npm test`, `npm run verify:mcp`).
- Never expose `GITHUB_TOKEN`, `OAUTH_ADMIN_PASSWORD`, or host credentials inside `exec` child environments, `.git/config`, or MCP tool responses.
- Keep all MCP tool responses in `TextContent` (`content: [{ type: 'text', text }]`); do not rely on `EmbeddedResource` or `structuredContent`.
- Keep tool schemas flat, static, and paired with accurate MCP `annotations`.
- Never push directly to protected branches (`main`/`master`) or force-push unless explicitly enabled via `ALLOW_PROTECTED_BRANCH_PUSH=true`.
- Keep the service decoupled from any active Gemini session; deploy updates via a separate host/CI script so an active MCP session does not cut its own connection.
