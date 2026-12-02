import crypto from 'node:crypto'
import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { assertWindowsPrivatePaths, assertWindowsPrivatePathsAsync } from '../platform/windows-acl.js'
import { CLIENT_ID, listManualClients } from '../auth/client-registry.js'
import type { WorkspaceRecord } from './store.js'

export const WORKSPACE_ID = /^ws_[a-f0-9]{24}$/
type WorkspaceIdentity = Pick<WorkspaceRecord, 'id' | 'principal'>

// Keep grants out of service-owned state: the manual client registry is maintained
// by the administrator, and read-only to the system service account.
function grantPath(registryDir: string, workspaceId: string, clientId: string): string {
  return path.join(registryDir, `.workspace-grant-${workspaceId}-${clientId}`)
}

function validIds(workspace: WorkspaceIdentity, clientId: string): workspace is WorkspaceIdentity & { principal: string } {
  return WORKSPACE_ID.test(workspace.id) && typeof workspace.principal === 'string' &&
    CLIENT_ID.test(workspace.principal) && CLIENT_ID.test(clientId) && workspace.principal !== clientId
}

async function checkedRegistry(registryDir: string) {
  const stat = await fs.lstat(registryDir)
  if (process.platform === 'win32') await assertWindowsPrivatePathsAsync([registryDir])
  if (!stat.isDirectory() || (process.platform !== 'win32' && (stat.mode & 0o027) !== 0)) throw new Error('Unsafe OAuth client registry permissions.')
  return stat
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
}

export async function hasWorkspaceGrant(registryDir: string, workspace: WorkspaceIdentity, clientId: string): Promise<boolean> {
  if (!validIds(workspace, clientId)) return false
  try {
    const registry = await checkedRegistry(registryDir)
    const target = grantPath(registryDir, workspace.id, clientId)
    if (process.platform === 'win32') {
      await fs.lstat(target)
      await assertWindowsPrivatePathsAsync([target])
    }
    const handle = await fs.open(target, process.platform === 'win32' ? 'r' : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || (process.platform === 'win32' ? stat.nlink !== 1 : stat.uid !== registry.uid || stat.gid !== registry.gid || (stat.mode & 0o027) !== 0) || stat.size > 256) return false
      const raw = await handle.readFile('utf8')
      return raw === `${workspace.principal}\n`
    } finally {
      await handle.close()
    }
  } catch (error) {
    if (isMissing(error)) return false
    throw error
  }
}

export async function setWorkspaceGrant(registryDir: string, workspace: WorkspaceIdentity, clientId: string, grant: boolean): Promise<boolean> {
  if (!validIds(workspace, clientId)) throw new Error('A manual OAuth-owned workspace and a different client ID are required.')
  const registry = await checkedRegistry(registryDir)
  if (process.platform !== 'win32' && registry.uid !== process.getuid?.()) throw new Error('Workspace grants must be managed by the OAuth registry owner.')
  const target = grantPath(registryDir, workspace.id, clientId)
  if (!grant) {
    try {
      await fs.unlink(target)
      return true
    } catch (error) {
      if (isMissing(error)) return false
      throw error
    }
  }
  const clients = await listManualClients(registryDir)
  if (!clients.some((client) => client.clientId === workspace.principal)) throw new Error('The workspace owner is not registered.')
  if (!clients.some((client) => client.clientId === clientId)) throw new Error('The recipient is not a registered OAuth client.')

  const temporary = path.join(registryDir, `.workspace-grant-${crypto.randomBytes(16).toString('hex')}.tmp`)
  const handle = await fs.open(temporary, 'wx', 0o600)
  try {
    await handle.writeFile(`${workspace.principal}\n`)
    const stat = await handle.stat()
    if (process.platform === 'win32') assertWindowsPrivatePaths([temporary])
    else {
      if (stat.gid !== registry.gid) await handle.chown(registry.uid, registry.gid)
      await handle.chmod(0o640)
    }
    try {
      await fs.link(temporary, target)
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'EEXIST' && await hasWorkspaceGrant(registryDir, workspace, clientId)) return false
      throw error
    }
  } finally {
    await handle.close().finally(() => fs.unlink(temporary).catch(() => {}))
  }
}
