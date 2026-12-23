import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { AgentManager } from './manager.js'

const prompt = z.string().min(1).max(32768).describe('Complete coding instruction. Workspace content and instructions may be sent to the configured model; never include credentials.')
const taskId = z.string().regex(/^agent_task_[a-f0-9]{24}$/).describe('RCM task ID from agent_submit or agent_message.')
const sessionId = z.string().regex(/^agent_session_[a-f0-9]{24}$/).describe('RCM conversation ID, not the harness-native session ID.')
const nativeSessionId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/).describe('Native DSH session ID from agent_dev_sessions. Both bare UUIDs and session-<uuid> IDs are accepted.')
const workspaceId = z.string().regex(/^ws_[a-f0-9]{24}$/).describe('RCM workspace ID accessible to this OAuth client.')
const timeout = z.number().int().positive().optional().describe('Execution time budget in milliseconds, excluding queue and workspace lease waits. Omit for no task deadline.')
const requestId = z.string().min(1).max(128).optional().describe('Reuse this request ID for retries of the same submission and arguments.')
export const AGENT_TOOL_NAMES = new Set(['agent_submit', 'agent_status', 'agent_message', 'agent_cancel', 'agent_list', 'agent_capabilities', 'agent_adopt', 'agent_unbind', 'agent_history', 'agent_session_read'])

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
  const managerCapabilities = manager.capabilities(principal)
  const capabilities = { ...managerCapabilities,
    native_session_adoption: canWrite && managerCapabilities.native_session_adoption,
    native_session_unbind: canWrite && managerCapabilities.native_session_unbind }
  register('agent_capabilities', 'Agent Capabilities', 'List the configured coding Agent harness, live allowlisted models, native reasoning efforts, agent presets, session support and limits. Not a model health probe.', z.strictObject({}), true,
    async () => {
      const live = typeof manager.getCapabilities === 'function' ? await manager.getCapabilities(principal) : manager.capabilities(principal)
      return {
        ...live,
        native_session_adoption: canWrite && live.native_session_adoption,
        native_session_unbind: canWrite && live.native_session_unbind,
        resume_after_turn: true, live_message_injection: false, cancel: true, interactive_approval: false,
        approval_policy: 'escalation_denied',
        unavailable_harnesses: ['codex', 'pi'].filter(id => !live.harnesses.some(a => a.id === id)),
      }
    })
  register('agent_submit', 'Submit Agent Task', 'Start a full local Agent turn in an accessible workspace and get a durable task ID. Use agent_status to poll, then independently review changes. The task continues after MCP disconnect.', z.strictObject({
    workspace_id: workspaceId.optional().describe('Required for a new session; optional when resuming by session_id.'), prompt, harness: z.enum(['auto', 'dsh', 'codex', 'pi']).optional(), model: z.string().min(1).max(96).optional(),
    agent_preset: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/).optional().describe('Optional allowlisted DSH agent preset for a new session (rejected when continuing an existing session).'),
    reasoning_effort: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/).optional().describe('Optional native reasoning effort supported by the selected model for a new session (rejected when unsupported or continuing an existing session).'),
    session_id: sessionId.optional(),
    timeout_ms: timeout, client_request_id: requestId,
  }), false, args => manager.submit(principal, { workspaceId: args.workspace_id, prompt: args.prompt, harness: args.harness === 'auto' ? undefined : args.harness,
    model: args.model, agentPreset: args.agent_preset, reasoningEffort: args.reasoning_effort, sessionId: args.session_id, timeoutMs: args.timeout_ms, requestId: args.client_request_id }))
  register('agent_status', 'Agent Task Status', 'Read status, result, and one page of sanitized events. Native sessions report the stable RCM model_label, the model at task start, and cached/live DSH native model state with explicit source/freshness. Continue from next_cursor; a wait limits only this poll, not the task.', z.strictObject({
    task_id: taskId, cursor: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(32).optional(), wait_ms: z.number().int().min(0).max(10000).optional(),
  }), true, (args, signal) => manager.status(principal, args.task_id, { cursor: args.cursor, limit: args.limit, waitMs: args.wait_ms, signal }))
  if (capabilities.native_session_adoption) register('agent_adopt', 'Bind Existing Agent Session',
    'Bind an existing native DSH conversation while preserving its current cwd, AGENTS.md, permissions, model, and history. If another allowlisted dev-session client already owns the binding, this shares the same RCM session with the caller without changing the owner, tasks, or workspace association; the response reports access "owner" or "shared". The response separates the stable RCM model_label, current/last-used native model state, source and freshness; it never changes the model. Available only to the configured dev-session OAuth allowlist with mcp:write. No Git workspace is required by default. Supply workspace_id + migrate_cwd=true only when an explicit RCM checkout migration is intended; that is the only case that changes the native cwd. cwd strings are metadata and never authorization. Then use agent_message to submit the next turn.', z.strictObject({
      native_session_id: nativeSessionId,
      workspace_id: workspaceId.optional().describe('Optional owned RCM workspace association. It does not authorize an arbitrary cwd and does not migrate by itself.'),
      migrate_cwd: z.boolean().optional().describe('Explicitly move the native session to workspace_id checkout. Default false; requires workspace_id.'),
    }), false, args => manager.adopt(principal, { nativeSessionId: args.native_session_id,
      workspaceId: args.workspace_id, migrateCwd: args.migrate_cwd === true }))
  if (capabilities.native_session_unbind) register('agent_unbind', 'Unbind Native Agent Session',
    'Remove the RCM binding for an owned native conversation without deleting its native history, RCM task records, or operator files. Optionally restore the original native cwd only when it is still the RCM-migrated checkout; if the owner already restored or moved it, no cwd change is made.', z.strictObject({
      session_id: sessionId,
      restore_cwd: z.boolean().optional().describe('Restore the original native cwd if and only if the session is still at the RCM checkout recorded at binding. Default false.'),
    }), false, args => manager.unbind(principal, args.session_id, { restoreCwd: args.restore_cwd === true }))
  register('agent_message', 'Continue Agent Session', 'Submit a new turn in the same Agent conversation after the previous turn ends. This harness cannot inject a message into a running turn.', z.strictObject({
    session_id: sessionId, prompt, timeout_ms: timeout, client_request_id: requestId,
  }), false, args => manager.message(principal, args.session_id, args.prompt, { timeoutMs: args.timeout_ms, requestId: args.client_request_id }))
  register('agent_cancel', 'Cancel Agent Task', 'Stop an owned task and its worker without reverting file changes. Poll agent_status until teardown is confirmed.', z.strictObject({ task_id: taskId }), false,
    args => manager.cancel(principal, args.task_id))
  register('agent_list', 'List Agent Tasks and Sessions', 'List recent tasks and their session IDs for this OAuth principal, optionally limited to an accessible workspace. Bindings include accessible native sessions even before a new turn. Native session entries include access "owner" or "shared" and keep the task/model label separate from current/last-used native model state and its source/freshness.', z.strictObject({
    workspace_id: workspaceId.optional(), limit: z.number().int().min(1).max(50).optional(),
  }), true, args => manager.list(principal, args.workspace_id, args.limit))
}
