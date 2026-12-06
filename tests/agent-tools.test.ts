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
    adopt: async (principal: string, input: unknown) => { calls.push({ principal, operation: 'adopt', input }); return { session_id: `agent_session_${'a'.repeat(24)}` } },
    unbind: async (principal: string, sessionId: string, options: unknown) => {
      calls.push({ principal, operation: 'unbind', sessionId, options })
      return { session_id: sessionId, native_history_preserved: true, tasks_preserved: true }
    },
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
    native_session_unbind: true, harnesses: [], limits: {} })
  for (const name of ordinaryTools) assert.ok(tools.has(name), `missing ordinary tool ${name}`)
  const tool = tools.get('agent_adopt')
  assert.ok(tool)
  assert.equal(tool.meta.annotations.readOnlyHint, false)
  assert.equal(tool.meta.annotations.destructiveHint, true)
  assert.equal(tool.meta.inputSchema.safeParse({ native_session_id: 'f3ef4b7e-862b-4b39-a35f-af348578209f' }).success, true)
  assert.equal(tool.meta.inputSchema.safeParse({ native_session_id: 'f3ef4b7e-862b-4b39-a35f-af348578209f',
    workspace_id: `ws_${'b'.repeat(24)}`, migrate_cwd: true }).success, true)
  assert.equal(tool.meta.inputSchema.safeParse({ native_session_id: 'f3ef4b7e-862b-4b39-a35f-af348578209f',
    workspace_id: `ws_${'b'.repeat(24)}`, model: 'deepseek-flash' }).success, false)
  const unbind = tools.get('agent_unbind')
  assert.ok(unbind)
  assert.equal(unbind.meta.inputSchema.safeParse({ session_id: `agent_session_${'c'.repeat(24)}`,
    restore_cwd: true }).success, true)
  const response = await tool.handler({ native_session_id: 'f3ef4b7e-862b-4b39-a35f-af348578209f' },
    { signal: new AbortController().signal })
  assert.equal(response.content[0].type, 'text')
  assert.match(response.content[0].text, /agent_session_/)
  const unbound = await unbind.handler({ session_id: `agent_session_${'c'.repeat(24)}`, restore_cwd: true },
    { signal: new AbortController().signal })
  assert.match(unbound.content[0].text, /native_history_preserved/)
  assert.deepEqual(calls, [
    { principal: 'fixture-client', operation: 'adopt', input: { workspaceId: undefined,
      nativeSessionId: 'f3ef4b7e-862b-4b39-a35f-af348578209f', migrateCwd: false } },
    { principal: 'fixture-client', operation: 'unbind', sessionId: `agent_session_${'c'.repeat(24)}`,
      options: { restoreCwd: true } },
  ])
  assert.equal((await capability(tools)).native_session_adoption, true)
  assert.equal((await capability(tools)).native_session_unbind, true)
})

test('agent_adopt is absent for an unallowlisted write client while ordinary tools remain', async () => {
  const { tools } = capture({ isolation: 'existing_dev_harness', native_session_adoption: false,
    native_session_unbind: false, harnesses: [], limits: {} })
  for (const name of ordinaryTools) assert.ok(tools.has(name), `missing ordinary tool ${name}`)
  assert.equal(tools.has('agent_adopt'), false)
  assert.equal(tools.has('agent_unbind'), false)
  assert.equal((await capability(tools)).native_session_adoption, false)
  assert.equal((await capability(tools)).native_session_unbind, false)
})

test('agent_adopt is absent for an allowlisted read-only client', async () => {
  const { tools } = capture({ isolation: 'existing_dev_harness', native_session_adoption: true,
    native_session_unbind: true, harnesses: [], limits: {} }, false)
  for (const name of ordinaryTools.filter(name => name !== 'agent_submit' && name !== 'agent_message' && name !== 'agent_cancel')) {
    assert.ok(tools.has(name), `missing ordinary read tool ${name}`)
  }
  assert.equal(tools.has('agent_adopt'), false)
  assert.equal(tools.has('agent_unbind'), false)
  assert.equal((await capability(tools)).native_session_adoption, false)
  assert.equal((await capability(tools)).native_session_unbind, false)
})
