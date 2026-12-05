import assert from 'node:assert/strict'
import test from 'node:test'
import { AGENT_TOOL_NAMES, registerAgentTools } from '../src/delegation/tools.js'

function capture(capabilities: Record<string, unknown>) {
  const tools = new Map<string, { meta: any; handler: (args: unknown, extra: { signal: AbortSignal }) => Promise<any> }>()
  const server = { registerTool(name: string, meta: any, handler: any) { tools.set(name, { meta, handler }) } }
  const calls: unknown[] = []
  const manager = {
    capabilities: () => capabilities,
    adopt: async (principal: string, input: unknown) => { calls.push({ principal, input }); return { session_id: `agent_session_${'a'.repeat(24)}` } },
  }
  registerAgentTools(server as any, manager as any, 'fixture-client', true)
  return { tools, calls }
}

test('agent_adopt is conditionally exposed with a flat native-session schema', async () => {
  assert.ok(AGENT_TOOL_NAMES.has('agent_adopt'))
  const { tools, calls } = capture({ isolation: 'existing_dev_harness', native_session_adoption: true,
    harnesses: [], limits: {} })
  const tool = tools.get('agent_adopt')
  assert.ok(tool)
  assert.equal(tool.meta.annotations.readOnlyHint, false)
  assert.equal(tool.meta.annotations.destructiveHint, true)
  assert.equal(tool.meta.inputSchema.safeParse({ workspace_id: `ws_${'b'.repeat(24)}`,
    native_session_id: 'f3ef4b7e-862b-4b39-a35f-af348578209f' }).success, true)
  assert.equal(tool.meta.inputSchema.safeParse({ workspace_id: `ws_${'b'.repeat(24)}`,
    native_session_id: 'session-12345678-abcd-abcd-abcd-000000000001' }).success, true)
  const response = await tool.handler({ workspace_id: `ws_${'b'.repeat(24)}`,
    native_session_id: 'f3ef4b7e-862b-4b39-a35f-af348578209f', model: 'deepseek-flash' }, { signal: new AbortController().signal })
  assert.equal(response.content[0].type, 'text')
  assert.match(response.content[0].text, /agent_session_/)
  assert.deepEqual(calls, [{ principal: 'fixture-client', input: { workspaceId: `ws_${'b'.repeat(24)}`,
    nativeSessionId: 'f3ef4b7e-862b-4b39-a35f-af348578209f', model: 'deepseek-flash' } }])
})

test('agent_adopt is omitted when the harness cannot preserve native identity', () => {
  const { tools } = capture({ isolation: 'rcm_linux_bubblewrap', native_session_adoption: false, harnesses: [], limits: {} })
  assert.equal(tools.has('agent_adopt'), false)
})
