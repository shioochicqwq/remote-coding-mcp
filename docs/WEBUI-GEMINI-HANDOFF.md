# Gemini implementation prompt — RCM WebUI

Resume the existing RCM workspace, not a new clone:
- Repository: shioochicqwq/remote-coding-mcp
- Workspace: ws_694e9ef1b1f09e639474a059
- Branch: task/ws_694e9ef1b1f09e639474a059/webui-prototype
- Read docs/WEBUI-DESIGN.md in full first, then AGENTS.md, PROJECT.md, DECISIONS.md, package.json and relevant CLI/HTTP/authorization code.

Implement a visually polished, lightweight connection-first WebUI prototype for RCM. This is a real local developer tool, not a generic SaaS template. The main UX problem is the growing set of connection options; make choosing a tunnel, understanding prerequisites, and pairing Gemini intuitive. Preserve the CLI and all current security boundaries.

Use your own visual judgment to design the frontend. Avoid generic AI-dashboard aesthetics, excessive cards, invented metrics, green-tinted decoration, gradients, and generic marketing copy. A small restrained accent, high information clarity, compact developer-tool typography and well-considered interaction states matter more than decoration. Support mobile and desktop, light and dark. Follow the design spec's screen hierarchy, but you are free to improve layout, colors, typography and details.

Implement in order:
1. A real local-only rcm ui entry and safe management controller with authentication and explicit typed capabilities/status/diagnostic adapters, or a clearly isolated fixture preview if a safe controller cannot yet be implemented. Do not expose it through the MCP server or tunnel. Security gates in the design doc are mandatory.
2. Connection landing page and guided wizard with the full provider grouping and honest feature gates; differentiate quick/temporary vs stable/persistent address, show real diagnostic states, consent, errors, and pairing instructions. Only call audited live adapters for actions that actually exist. If PR #23 is not merged, use an explicit adapter contract with fixtures for the pending operations; do not duplicate its tunnel lifecycle or merge somebody else's branch on your own. Existing CLI read-only features should use real data when possible.
3. Minimal Workspaces / Runtimes / Clients / Logs navigation and read-only views only where real data is available; keep advanced/destructive controls out of the first pass.
4. Build, test, and inspect the UI in the available environment. Include mobile layout, accessible keyboard states, loading/errors, and backend security tests. No external asset requests. If using Vite/Preact, include lockfile and static release assets integration; avoid Electron or a second production web server.

Dependencies: PR #23 head 316be2d adds multi-provider Quick Connect but was still open when this handoff was written. PR #19 and #20 are independent connection/desktop workstreams; verify current status before using their APIs. Base checkout is main v0.5.0. Do not claim native Windows/macOS or any real tunnel service is validated unless you actually test it.

Work with the existing workspace lock. Commit your own changes, describe what is real vs fixture/unavailable and tests run, and provide screenshots or a concrete visual review. Do not deploy or merge. If a PR is appropriate, create one from this branch only and link it for review. If dependencies prevent a full live connection prototype, deliver the safe UI/adapter prototype rather than blocking on pending PRs.

Read the design spec before coding. The primary deliverable is a usable first iteration of the Connection UI, not an exhaustive admin dashboard.
