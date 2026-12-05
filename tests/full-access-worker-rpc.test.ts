import assert from 'node:assert/strict'
import net from 'node:net'
import os from 'node:os'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { decodeWorkerLaunch, encodeWorkerFrame, readWorkerFrames, WorkerFrame, wrapWorkerLaunch } from '../src/runtime/worker-rpc.js'

test('worker launch fixes executable and cwd, keeps launch data off argv, rejects credentials', { skip: process.platform !== 'linux' }, t => {
  const dir = mkdtempSync(path.join(realpathSync(os.tmpdir()), 'rcm-worker-unit-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const workspaceDir = path.join(dir, 'workspaces'), scratchDir = path.join(dir, 'scratch')
  mkdirSync(workspaceDir); mkdirSync(scratchDir)
  const cfg = { socketPath: '/run/example-control/worker.sock', workspaceDir, scratchDir }
  const args = ['-c', 'echo one argument; echo second statement']
  const launch = wrapWorkerLaunch(cfg, '/bin/bash', args, { cwd: scratchDir, env: { PATH: '/usr/bin:/bin' } })
  assert.deepEqual(launch.args.slice(-1), ['shim'])
  assert.ok(!launch.args.some(item => item.includes('second statement')))
  assert.deepEqual(decodeWorkerLaunch(launch.env.RCM_WORKER_LAUNCH!).args, args)
  assert.equal(decodeWorkerLaunch(launch.env.RCM_WORKER_LAUNCH!).lifetime, undefined)
  const managed = wrapWorkerLaunch(cfg, '/bin/bash', args, { cwd: scratchDir, env: {}, lifetime: 'managed' })
  const decoded = decodeWorkerLaunch(managed.env.RCM_WORKER_LAUNCH!)
  assert.equal(decoded.lifetime, 'managed')
  assert.throws(() => decodeWorkerLaunch(JSON.stringify({ ...decoded, lifetime: 'arbitrary' })), /Invalid worker launch/)
  assert.throws(() => wrapWorkerLaunch(cfg, '/bin/bash', args, { cwd: scratchDir, env: { GITHUB_TOKEN: 'synthetic' } }), /environment/)
  assert.throws(() => wrapWorkerLaunch(cfg, '/bin/bash', args, { cwd: dir, env: {} }), /outside/)
  const link = path.join(workspaceDir, 'not-canonical')
  symlinkSync(scratchDir, link, 'dir')
  assert.throws(() => wrapWorkerLaunch(cfg, '/bin/bash', args, { cwd: link, env: {} }), /canonical/)
  assert.throws(() => decodeWorkerLaunch(Buffer.alloc(65537)), /size/)
})

test('worker frames retain their bytes across split writes and reject invalid lengths', async t => {
  const server = net.createServer()
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())))
  const addr = server.address() as net.AddressInfo
  const received = new Promise<Buffer[]>((resolve, reject) => server.once('connection', socket => {
    ;(async () => {
      const data: Buffer[] = []
      for await (const frame of readWorkerFrames(socket)) {
        assert.equal(frame.type, data.length === 0 ? WorkerFrame.Stdin : WorkerFrame.Cancel)
        data.push(frame.payload)
      }
      return data
    })().then(resolve, reject)
  }))
  const socket = net.createConnection({ host: '127.0.0.1', port: addr.port })
  const body = Buffer.from([0, 253, 13, 10, 255, 7])
  const stream = Buffer.concat([encodeWorkerFrame(WorkerFrame.Stdin, body), encodeWorkerFrame(WorkerFrame.Cancel)])
  for (const n of stream) socket.write(Buffer.from([n]))
  socket.end()
  assert.deepEqual(await received, [body, Buffer.alloc(0)])
  assert.throws(() => encodeWorkerFrame(WorkerFrame.Exit, Buffer.from([1, 2])), /size/)
})
