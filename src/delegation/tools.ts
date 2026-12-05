import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { AgentManager } from './manager.js'

const prompt = z.string().min(1).max(32768).describe('Complete coding instruction. Workspace content and instructions may be sent to the configured model; never include credentials.')
const taskId = z.string().regex(/^agent_task_[a-f0-9]{24}$/).describe('RCM task ID from agent_submit or agent_message.')
const sessionId = z.string().regex(/^agent_session_[a-f0-9]{24}$/).describe('RCM conversation ID, not the harness-native session ID.')
const workspaceId = z.string().regex(/^ws_[a-f0-9]{24}$/).describe('RCM workspace ID owned by this OAuth client.')
const timeout = z.number().int().min(1000).max(3600000).optional().describe('Total time budget in milliseconds, including queue time. See agent_capabilities for this host’s limit.')
const requestId = z.string().min(1).max(128).optional().describe('Reuse this request ID for retries of the same submission and arguments.')
export const AGENT_TOOL_NAMES = new Set(['agent_submit', 'agent_status', 'agent_message', 'agent_cancel', 'agent_list', 'agent_capabilities', 'agent_sessions', 'agent_adopt'])

export function registerAgentTools(server: McpServer, manager: AgentManager, principal: string, canWrite: boolean): void {
  const register = (name: string, title: string, description: string, schema: z.ZodObject, read: boolean, run: (args: any, signal: AbortSignal) => unknown) => {
    if (!read && !canWrite) return
    ;(server.registerTool as Function)(name, { title, description, inputSchema: schema,
      annotations: { readOnlyHint: read, destructiveHint: !read, idempotentHint: read || name === 'agent_cancel', openWorldHint: name === 'agent_submit' || name === 'agent_message' } },
    async (args: unknown, extra: { signal: AbortSignal }) => {
      try { return { content: [{ type: 'text', text: JSON.stringify(await run(args, extra.signal)) }] } }
      catch (error) { return { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : 'Agent request failed.' }] } }
    })
  }
  register('agent_capabilities', 'Agent Capabilities', 'List the configured coding Agent harness, allowed models, session support and limits. Not a model health probe.', z.strictObject({}), true,
    () => ({ ...manager.capabilities(), resume_after_turn: true, live_message_injection: false, cancel: true, interactive_approval: false,
      approval_policy: 'escalation_denied', isolation: 'rcm_linux_bubblewrap', unavailable_harnesses: ['codex', 'pi', 'antigravity'] }))
  register('agent_sessions', 'List Importable Agent Sessions', 'List local DSH sessions that can be imported into a workspace. Sub-sessions, blank sessions and temporary /tmp sessions are excluded. Read-only.', z.strictObject({
    limit: z.number().int().min(1).max(100).optional(),
  }), true, args => manager.importable(args.limit))
  register('agent_adopt', 'Adopt Agent Session', 'Copy an existing local DSH session into a NEW RCM session whose working directory is the given owned workspace, then run the supplied instruction. The source session is only read; the new session ID is returned.', z.strictObject({
    workspace_id: workspaceId, native_session_id: z.string().regex(/^session-[A-Za-z0-9-]{8,}$/).describe('Native DSH session ID from agent_sessions.'),
    prompt: prompt, consent_adopt: z.literal(true).describe('Explicit confirmation that the old session log is copied and re-pointed at this workspace.'),
    model: z.string().min(1).max(96).optional(), timeout_ms: timeout, client_request_id: requestId,
  }), false, args => manager.adopt(principal, { workspaceId: args.workspace_id, nativeSessionId: args.native_session_id,
    prompt: args.prompt, model: args.model, timeoutMs: args.timeout_ms, requestId: args.client_request_id }))
  register('agent_submit', 'Submit Agent Task', 'Start a full local Agent turn in an owned workspace and get a durable task ID. Use agent_status to poll, then independently review changes. The task continues after MCP disconnect.', z.strictObject({
    workspace_id: workspaceId, prompt, harness: z.enum(['auto', 'dsh', 'codex', 'pi']).optional(), model: z.string().min(1).max(96).optional(), session_id: sessionId.optional(),
    timeout_ms: timeout, client_request_id: requestId,
  }), false, args => manager.submit(principal, { workspaceId: args.workspace_id, prompt: args.prompt, harness: args.harness === 'auto' ? undefined : args.harness,
    model: args.model, sessionId: args.session_id, timeoutMs: args.timeout_ms, requestId: args.client_request_id }))
  register('agent_status', 'Agent Task Status', 'Read status, result, and one page of sanitized events. Continue from next_cursor; a wait limits only this poll, not the task.', z.strictObject({
    task_id: taskId, cursor: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(32).optional(), wait_ms: z.number().int().min(0).max(10000).optional(),
  }), true, (args, signal) => manager.status(principal, args.task_id, { cursor: args.cursor, limit: args.limit, waitMs: args.wait_ms, signal }))
  register('agent_message', 'Continue Agent Session', 'Submit a new turn in the same Agent conversation after the previous turn ends. This harness cannot inject a message into a running turn.', z.strictObject({
    session_id: sessionId, prompt, timeout_ms: timeout, client_request_id: requestId,
  }), false, args => manager.message(principal, args.session_id, args.prompt, { timeoutMs: args.timeout_ms, requestId: args.client_request_id }))
  register('agent_cancel', 'Cancel Agent Task', 'Stop an owned task and its worker without reverting file changes. Poll agent_status until teardown is confirmed.', z.strictObject({ task_id: taskId }), false,
    args => manager.cancel(principal, args.task_id))
  register('agent_list', 'List Agent Tasks and Sessions', 'List recent tasks and their session IDs for this OAuth principal, optionally limited to an owned workspace.', z.strictObject({
    workspace_id: workspaceId.optional(), limit: z.number().int().min(1).max(50).optional(),
  }), true, args => manager.list(principal, args.workspace_id, args.limit))
}
