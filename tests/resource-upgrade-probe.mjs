// Usage: node tests/resource-upgrade-probe.mjs /path/to/existing-RCM-release [--require-rich-session]
// Loads code only from the named release. All state/ports/OAuth inputs are disposable fixtures.
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadConfig as nextConfig } from '../dist/src/config.js'
import { startRemoteCodingServer as startNext } from '../dist/src/server.js'
import { DelegationStore as NextSessions } from '../dist/src/delegation/store.js'

assert.ok(process.argv.length === 3 || (process.argv.length === 4 && process.argv[3] === '--require-rich-session'),
  'Pass one existing release root and optional --require-rich-session.')
// Never load inherited deployment credentials/plugins when testing disposable state.
for (const key of Object.keys(process.env)) {
  if (/^(?:AGENT_|RCM_SHARED_|CREDENTIALS_DIRECTORY$|OAUTH_|GITHUB_|GH_TOKEN$|MCP_BEARER_TOKEN$)/.test(key)) delete process.env[key]
}
const installed = await fs.realpath(process.argv[2])
const fromOld = (file) => import(pathToFileURL(path.join(installed,'dist','src',file)).href)
const [{loadConfig: oldConfig}, {startRemoteCodingServer: startOld}, {DelegationStore: OldSessions}] = await Promise.all([
  fromOld('config.js'), fromOld('server.js'), fromOld('delegation/store.js'),
])
const scratch = await fs.mkdtemp(path.join(os.tmpdir(),'rcm-upgrade-'))
const dataDir = path.join(scratch,'control'), workspaceDir = path.join(scratch,'workspaces')
const id = 'ws_' + 'a'.repeat(24), checkoutDir = path.join(workspaceDir,id,'checkout')
const options = {host:'127.0.0.1', port:0, publicBaseUrl:'http://127.0.0.1', dataDir, workspaceDir,
  allowedRepos:['fixture/upgrade'], authMode:'none', deploymentProfile:'development',
  execBackend:'local', enabledRuntimeProviders:['native'],runtimeProvider:'native',
  githubToken:'', bearerToken:'', oauthAdminPassword:'', agentDevBridge:undefined,
  agentDsh:undefined, agentAgyRemote:undefined, workerIdentity:undefined}
const binding = {id:'agent_session_'+'a'.repeat(24),principal:'owner-fixture',binding:'native',cwd:checkoutDir,
  harness:'dsh', model:'test-model',isolation:'existing_dev_harness',nativeId:'previous_session_1',
  createdAt:1,updatedAt:2}
async function call(app, name,args) {
  const res = await fetch(app.baseUrl+'/mcp',{method:'POST',headers:{'Content-Type':'application/json',
    Accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',
    params:{name,arguments:args}})})
  assert.equal(res.status,200)
  const result = (await res.json()).result
  assert.equal(result.isError,undefined,result.content[0].text)
  return result.content[0].text
}
let app
try {
  app = await startOld(oldConfig(options))
  await fs.mkdir(checkoutDir,{recursive:true})
  await fs.writeFile(path.join(checkoutDir,'artifact.txt'),'old-checkout\n')
  await app.store.saveWorkspace({id,repository:'fixture/upgrade',baseRef:'main',baseCommit:'fixture-base',
    branch:'task/previous',task:'upgrade fixture',checkoutDir,createdAt:1,updatedAt:2})
  const initial = await call(app,'exec',{workspace_id:id,command:'echo old-job-completed'})
  assert.match(initial,/status: succeeded/)
  const job_id = /job_id: (job_\w+)/.exec(initial)[1]
  const oldSessions = new OldSessions(dataDir)
  await oldSessions.init(16)
  const enriched = {...binding,id:'agent_session_'+'b'.repeat(24),nativeId:'previous_session_2',
    agentPreset:'standard', reasoningEffort:'high', nativeAgentPreset:'standard',
    nativeModel:{provider:'fixture-provider',model:'test-model',reasoningEffort:'high'}}
  await oldSessions.saveAgentSessions([binding,enriched])
  const oldBindings = await oldSessions.loadAgentSessions(16)
  await app.close()
  app = await startNext(nextConfig(options))
  assert.match(await call(app,'list_workspaces',{}),new RegExp(id))
  assert.match(await call(app,'read',{workspace_id:id,file_path:'artifact.txt'}),/old-checkout/)
  assert.match(await call(app,'job_status',{job_id}),/old-job-completed/)
  assert.ok(JSON.parse(await call(app,'workspace_status',{workspace_id:id,storage:'capacity'})).volumes.length===3)
  const nextSessions = new NextSessions(dataDir)
  await nextSessions.init(16)
  const nextBindings = await nextSessions.loadAgentSessions(16)
  assert.deepEqual(nextBindings.find(x=>x.id===binding.id),binding)
  const oldRich = oldBindings.find(x=>x.id===enriched.id)
  const nextRich = nextBindings.find(x=>x.id===enriched.id)
  const fields = ['agentPreset','reasoningEffort','nativeAgentPreset','nativeModel']
    .filter(key=>JSON.stringify(oldRich?.[key])!==JSON.stringify(nextRich?.[key]))
  console.log('Rich session metadata comparison: '+(fields.length?'not retained by candidate: '+fields.join(', '):'no differences'))
  if (process.argv.includes('--require-rich-session')) assert.deepEqual(fields,[],'Do not use this candidate for this deployment')
  const pkg = JSON.parse(await fs.readFile(path.join(installed,'package.json'),'utf8'))
  console.log('PASS installed '+pkg.version+' state -> candidate: workspace, existing MCP read/log verbs, disk status, persisted native session mapping; no model invoked')
} finally {
  await app?.close()
  await fs.rm(scratch,{recursive:true,force:true})
}
