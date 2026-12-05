import assert from 'node:assert/strict'
import test from 'node:test'
import { AGENT_TOOL_NAMES, registerAgentTools } from '../src/delegation/tools.js'

const ordinaryTools = ['agent_submit', 'agent_status', 'agent_message', 'agent_cancel', 'agent_list', 'agent_capabilities']

function capture(capabilities: Record<string, unknown>, canWrite = true) {
  const tools = new Map<string, { meta: any; handler: (args: unknown, extra: { signal: AbortSignal }) => Promise<any> }>()
  const server = { registerTool(name: string, meta: any, handler: any) { tools.set(name, { meta, handler }) } }
  const calls: unknown[] = []
  const manager = {
    capabilities: () => capabilities,
    adopt: async (principal: string, input: unknown) => { calls.push({ principal, input }); return { session_id: `agent_session_${'a'.repeat(24)}` } },
  }
  registerAgentTools(server as any, manager as any, 'fixture-client', canWrite)
  return { tools, calls }
}

async function capability(tools: Map<string, any>) {
  const tool = tools.get('agent_capabilities')!
  const response = await tool.handler({}, { signal: new AbortController().signal })
  return JSON.parse(response.content[0].text)
}

test('agent_adopt requires allowlisted write access and never exposes a model-switch argument', async () => {
  assert.ok(AGENT_TOOL_NAMES.has('agent_adopt'))
  const { tools, calls } = capture({ isolation: 'existing_dev_harness', native_session_adoption: true,
    harnesses: [], limits: {} })
  for (const name of ordinaryTools) assert.ok(tools.has(name), `missing ordinary tool ${name}`)
  const tool = tools.get('agent_adopt')
  assert.ok(tool)
  assert.equal(tool.meta.annotations.readOnlyHint, false)
  assert.equal(tool.meta.annotations.destructiveHint, true)
  assert.equal(tool.meta.inputSchema.safeParse({ workspace_id: `ws_${'b'.repeat(24)}`,
    native_session_id: 'f3ef4b7e-862b-4b39-a35f-af348578209f' }).success, true)
  assert.equal(tool.meta.inputSchema.safeParse({ workspace_id: `ws_${'b'.repeat(24)}`,
    native_session_id: 'session-12345678-abcd-abcd-abcd-000000000001' }).success, true)
  assert.equal(tool.meta.inputSchema.safeParse({ workspace_id: `ws_${'b'.repeat(24)}`,
    native_session_id: 'f3ef4b7e-862b-4b39-a35f-af348578209f', model: 'deepseek-flash' }).success, false)
  const response = await tool.handler({ workspace_id: `ws_${'b'.repeat(24)}`,
    native_session_id: 'f3ef4b7e-862b-4b39-a35f-af348578209f' }, { signal: new AbortController().signal })
  assert.equal(response.content[0].type, 'text')
  assert.match(response.content[0].text, /agent_session_/)
  assert.deepEqual(calls, [{ principal: 'fixture-client', input: { workspaceId: `ws_${'b'.repeat(24)}`,
    nativeSessionId: 'f3ef4b7e-862b-4b39-a35f-af348578209f' } }])
  assert.equal((await capability(tools)).native_session_adoption, true)
})

test('agent_adopt is absent for an unallowlisted write client while ordinary tools remain', async () => {
  const { tools } = capture({ isolation: 'existing_dev_harness', native_session_adoption: false, harnesses: [], limits: {} })
  for (const name of ordinaryTools) assert.ok(tools.has(name), `missing ordinary tool ${name}`)
  assert.equal(tools.has('agent_adopt'), false)
  assert.equal((await capability(tools)).native_session_adoption, false)
})

test('agent_adopt is absent for an allowlisted read-only client', async () => {
  const { tools } = capture({ isolation: 'existing_dev_harness', native_session_adoption: true, harnesses: [], limits: {} }, false)
  for (const name of ordinaryTools.filter(name => name !== 'agent_submit' && name !== 'agent_message' && name !== 'agent_cancel')) {
    assert.ok(tools.has(name), `missing ordinary read tool ${name}`)
  }
  assert.equal(tools.has('agent_adopt'), false)
  assert.equal((await capability(tools)).native_session_adoption, false)
})
