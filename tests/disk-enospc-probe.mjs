// Run from a built checkout: node tests/disk-enospc-probe.mjs
// Refuses to fill anything unless it just mounted a fresh 8 MiB tmpfs in a private namespace.
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { sandboxStartupProbeDir } from '../dist/src/runtime/disk.js'
import { loadConfig } from '../dist/src/config.js'
import { startRemoteCodingServer } from '../dist/src/server.js'

if (process.argv[2] !== '--in-private-namespace') {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-enospc-e2e-'))
  try {
    execFileSync('unshare',['--user','--map-root-user','--mount','--propagation','private',
      process.execPath,fileURLToPath(import.meta.url),'--in-private-namespace',temp],{stdio:'inherit'})
  } finally { await fs.rm(temp,{recursive:true,force:true}) }
} else {
  const temp = process.argv[3]
  assert.ok(temp && process.getuid() === 0 && (await fs.readdir(temp)).length === 0)
  // In-namespace privilege is required for mounting; newly created mountpoint only.
  const root = path.join(temp,'workspaces')
  await fs.mkdir(root)
  execFileSync('mount',['-t','tmpfs','-o','size=8388608,nr_inodes=512,mode=0700','tmpfs',root])
  const volume = await fs.statfs(root)
  assert.equal(volume.type, 0x01021994)
  assert.equal(volume.bsize*volume.blocks, 8388608)
  const app = await startRemoteCodingServer(loadConfig({host:'127.0.0.1',port:0,authMode:'none',
    dataDir:path.join(temp,'control'),workspaceDir:root,allowedRepos:['fixture/disk'],
    deploymentProfile:'development',execBackend:'local'}))
  const id = 'ws_storage_fixture', checkout = path.join(root,id,'checkout')
  try {
    await fs.mkdir(checkout,{recursive:true})
    await fs.writeFile(path.join(checkout,'user-evidence'),'stay')
    await app.store.saveWorkspace({id,repository:'fixture/disk',baseRef:'main',baseCommit:'base',
      branch:'task/test',task:'ENOSPC fixture',checkoutDir:checkout,createdAt:0,updatedAt:0})
    const probe = await sandboxStartupProbeDir(root)
    let full = false
    const filler = await fs.open(path.join(root,'test-filler'),'wx')
    const chunk = Buffer.alloc(65536)
    try {
      for(let i=0;i<160;i++) await filler.write(chunk)
    } catch(e) { if(e.code !== 'ENOSPC') throw e; full=true }
    finally { await filler.close() }
    assert.ok(full)
    assert.equal(await sandboxStartupProbeDir(root),probe)
    async function call(name,args) {
      const res = await fetch(app.baseUrl+'/mcp',{method:'POST',headers:{'Content-Type':'application/json',
        Accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',
        params:{name,arguments:{workspace_id:id,...args}}})})
      assert.equal(res.status,200); return (await res.json()).result
    }
    const report = await call('workspace_status',{storage:'breakdown'})
    assert.ok(!report.isError,report.content[0].text)
    const snapshot = JSON.parse(report.content[0].text)
    assert.equal(snapshot.volumes.find(v=>v.role==='workspace').availableBytes,0)
    assert.ok(snapshot.usage.top.some(v=>v.name==='user-evidence'))
    const denied = await call('exec',{command:'exit 42',expected_disk_bytes:1048576})
    assert.ok(denied.isError && denied.content[0].text.includes('Disk preflight refused'))
    const plain = await call('exec',{command:'echo unbudgeted'})
    assert.ok(plain.isError && plain.content[0].text.includes('Disk preflight refused'))
    assert.equal((await app.store.listJobs(id)).length,0)
    assert.equal(await fs.readFile(path.join(checkout,'user-evidence'),'utf8'),'stay')
    console.log('PASS actual MCP at ENOSPC: workspace available=0; protected file listed/intact; build refused, 0 jobs created')
  } finally { await app.close(); execFileSync('umount',[root]) }
}
