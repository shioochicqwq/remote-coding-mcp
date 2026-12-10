import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import test from 'node:test'
import { diskVolumes, DiskAdmission, topWorkspaceUsage, sandboxStartupProbeDir, type Volume } from '../src/runtime/disk.js'

test('startup probe reuses only an empty private directory', {skip:process.platform === 'win32'},async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'rcm-probe-')))
  t.after(()=>fs.rm(root,{recursive:true,force:true}))
  const dir = await sandboxStartupProbeDir(root)
  assert.equal(await sandboxStartupProbeDir(root),dir)
  await fs.writeFile(path.join(dir,'not-ours'),'keep')
  await assert.rejects(sandboxStartupProbeDir(root),/Invalid private/)
  assert.equal(await fs.readFile(path.join(dir,'not-ours'),'utf8'),'keep')
})
const vol = (role: Volume['role'], device: string, availableBytes = 120): Volume =>
  ({ role, device, availableBytes, capacityBytes: 200, availableInodes: 42 })
test('admission reserves once per filesystem; refuses low blocks or inodes, releases idempotently', () => {
  const volumes = [vol('workspace','loop'), vol('control','root'), vol('host','root')]
  const guard = new DiskAdmission()
  const first = guard.acquire(volumes, 60, 40)
  assert.throws(() => guard.acquire(volumes, 30, 40), /workspace/)
  assert.throws(() => guard.acquire([volumes[0],vol('host','root',0)], 1, 1), /host/)
  assert.throws(() => guard.acquire([{...volumes[0],availableInodes:0}], 0, 0), /inodes=0/)
  first(); first()
  const same = [vol('workspace','a'),vol('control','a'),vol('host','a')]
  const done = guard.acquire(same, 80, 40); done()
  assert.throws(() => guard.acquire(same, -1), /nonnegative/)
})
test('bounded top groups report allocation, skip symlinks and count hard-linked inodes once', async t => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rcm-top-'))
  t.after(()=>fs.rm(base, {recursive:true,force:true}))
  const root = path.join(base, 'checkout')
  await fs.mkdir(root)
  await fs.writeFile(path.join(base,'host-evidence'), 'secret')
  await fs.writeFile(path.join(root,'one'), Buffer.alloc(16384))
  await fs.link(path.join(root,'one'),path.join(root,'two'))
  if (process.platform !== 'win32') await fs.symlink(base,path.join(root,'outside'))
  const report = await topWorkspaceUsage(root)
  assert.equal(report.truncated,false)
  const bytes = (await fs.stat(path.join(root,'one'))).blocks * 512
  assert.equal(report.allocatedBytes,bytes + (process.platform === 'win32' ? 0 : (await fs.lstat(path.join(root,'outside'))).blocks * 512))
  assert.equal((await topWorkspaceUsage(root, 1)).truncated,true)
  assert.equal(report.top.some(x=>x.name === 'host-evidence'),false)
  assert.deepEqual((await diskVolumes(root,base)).map(v=>v.role),['workspace','control','host'])
})
