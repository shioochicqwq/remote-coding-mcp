import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { assertWindowsPrivatePaths, assertWindowsPrivatePathsAsync } from '../platform/windows-acl.js'

export const CLIENT_ID = /^rcm_[a-f0-9]{24}$/
const CLIENT_HASH = /^[A-Za-z0-9_-]{43}$/
const CLIENT_GENERATION = /^[a-f0-9]{24}$/
const CLIENT_LIMIT = 128
const CALLBACK_FIELDS = new Set(['code', 'state', 'error', 'error_description', 'error_uri', 'iss'])

export type ClientAccess = 'read-only' | 'development'
export type ClientScope = 'mcp:read' | 'mcp:write'

export function scopesForAccess(access: ClientAccess): ClientScope[] {
  if (access === 'read-only') return ['mcp:read']
  if (access === 'development') return ['mcp:read', 'mcp:write']
  throw new Error('Access must be read-only or development.')
}

/** Legacy registrations keep their original scope ceiling. The OAuth grant may be narrower. */
export function clientAccess(client: ManualClient): ClientAccess {
  return client.allowedScopes === undefined || client.allowedScopes.includes('mcp:write')
    ? 'development' : 'read-only'
}

export function intersectClientScope(client: ManualClient, requested: string): string | null {
  const allowed = new Set<ClientScope>(client.allowedScopes ?? scopesForAccess('development'))
  const effective = [...new Set(requested.split(' '))].filter(scope => allowed.has(scope as ClientScope))
  return effective.length ? effective.join(' ') : null
}

export interface ManualClient {
  clientId: string
  clientSecretHash: string
  clientName: string
  redirectUris: string[]
  createdAt: number
  // Missing on legacy registrations; rotated clients have a new generation.
  credentialGeneration?: string
  /** Owner-configured ceiling; omitted in old registrations. */
  allowedScopes?: ClientScope[]
}

export function validManualRedirect(uri: string): boolean {
  if (uri.length > 2048 || /[\u0000-\u0020\u007f\\#]/u.test(uri)) return false
  const authority = /^https?:\/\/([A-Za-z0-9.-]+|\[[a-fA-F0-9:]+\])(?::[0-9]+)?(?=[/?]|$)/.exec(uri)?.[1]
  if (!authority) return false
  try {
    const url = new URL(uri)
    if (url.hostname !== authority.toLowerCase() || url.username || url.password ||
        [...url.searchParams.keys()].some(key => CALLBACK_FIELDS.has(key))) return false
    const loopback = url.hostname === '127.0.0.1' || url.hostname === '[::1]' || url.hostname === 'localhost'
    return url.protocol === 'https:' || (url.protocol === 'http:' && loopback && Boolean(url.port))
  } catch {
    return false
  }
}

function validName(name: string): boolean {
  return name.length > 0 && name.length <= 128 && !/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(name)
}

const fileFor = (dir: string, id: string) => path.join(dir, `${id}.json`)

export async function listManualClients(dir: string): Promise<ManualClient[]> {
  const windows = process.platform === 'win32'
  if (windows) await assertWindowsPrivatePathsAsync([dir])
  const directory = await fs.lstat(dir)
  if (!directory.isDirectory() || (!windows && (directory.mode & 0o027) !== 0)) {
    throw new Error('Unsafe OAuth client registry permissions')
  }
  const entries = (await fs.readdir(dir)).filter(name => CLIENT_ID.test(name.slice(0, -5)) && name.endsWith('.json'))
  if (entries.length > CLIENT_LIMIT) throw new Error('OAuth client registry is full')
  if (windows && entries.length) await assertWindowsPrivatePathsAsync(entries.map(name => path.join(dir, name)))
  const results: ManualClient[] = []
  for (const name of entries.sort()) {
    const filename = path.join(dir, name)
    try {
      const stat = await fs.lstat(filename)
      if (!stat.isFile() || (!windows && (stat.uid !== directory.uid || (stat.mode & 0o027) !== 0)) || (windows && stat.nlink !== 1) || stat.size > 16_384) {
        throw new Error('Unsafe OAuth client registry file')
      }
      const data = JSON.parse(await fs.readFile(filename, 'utf8')) as ManualClient
      if (data.clientId !== name.slice(0, -5) || !CLIENT_HASH.test(data.clientSecretHash) ||
          typeof data.clientName !== 'string' || !validName(data.clientName) || !Array.isArray(data.redirectUris) ||
          data.redirectUris.length !== 1 || typeof data.redirectUris[0] !== 'string' || !validManualRedirect(data.redirectUris[0]) ||
          !Number.isSafeInteger(data.createdAt) || (data.credentialGeneration !== undefined &&
            (typeof data.credentialGeneration !== 'string' || !CLIENT_GENERATION.test(data.credentialGeneration))) ||
          (data.allowedScopes !== undefined && (!Array.isArray(data.allowedScopes) ||
            !data.allowedScopes.includes('mcp:read') || data.allowedScopes.length > 2 ||
            new Set(data.allowedScopes).size !== data.allowedScopes.length ||
            data.allowedScopes.some(scope => scope !== 'mcp:read' && scope !== 'mcp:write')))) {
        throw new Error('Invalid OAuth client registry record')
      }
      results.push(data)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
  }
  return results
}

export async function createManualClient(dir: string, name: string, uri: string, output: string, access: ClientAccess = 'development'): Promise<string> {
  const allowedScopes = scopesForAccess(access)
  const clientName = name.trim()
  if (!validName(clientName)) throw new Error('Client name must contain 1–128 visible characters')
  if (!validManualRedirect(uri)) throw new Error('Use an exact HTTPS callback or an explicit-port HTTP loopback callback, without user info or fragment')
  if (!path.isAbsolute(output)) throw new Error('The credential output must be an absolute path')
  const location = await fs.realpath(path.dirname(output))
  const registry = await fs.realpath(dir)
  if (location === registry || location.startsWith(`${registry}${path.sep}`)) throw new Error('Never store the secret inside the client registry')
  const outputDir = await fs.stat(location)
  if (process.platform === 'win32') assertWindowsPrivatePaths([location])
  else if (outputDir.uid !== process.getuid?.() || (outputDir.mode & 0o077) !== 0) {
    throw new Error('Use a private credential output directory owned by the operator')
  }
  if ((await listManualClients(registry)).length >= CLIENT_LIMIT) throw new Error('OAuth client registry is full')
  const clientId = `rcm_${crypto.randomBytes(12).toString('hex')}`
  const secret = crypto.randomBytes(24).toString('base64url')
  const record: ManualClient = {
    clientId, clientSecretHash: crypto.createHash('sha256').update(secret).digest('base64url'),
    clientName, redirectUris: [uri], createdAt: Date.now(), allowedScopes,
  }
  await fs.writeFile(output, JSON.stringify({ name: clientName, redirect_uri: uri, client_id: clientId, client_secret: secret }, null, 2) + '\n',
    { mode: 0o600, flag: 'wx' })
  const temp = path.join(registry, `.${clientId}.tmp`)
  try {
    await fs.writeFile(temp, JSON.stringify(record) + '\n', { mode: 0o640, flag: 'wx' })
    if (process.platform === 'win32') assertWindowsPrivatePaths([temp, output])
    else await fs.chmod(temp, 0o640)
    await fs.link(temp, fileFor(registry, clientId))
  } catch (err) {
    await fs.unlink(output).catch(() => {})
    throw err
  } finally {
    await fs.unlink(temp).catch(() => {})
  }
  return clientId
}

async function withClientLock<T>(dir: string, id: string, action: () => Promise<T>): Promise<T> {
  if (!CLIENT_ID.test(id)) throw new Error('Invalid OAuth client ID')
  await listManualClients(dir)
  const lock = path.join(dir, `.${id}.lock`)
  try {
    await fs.mkdir(lock, { mode: 0o700 })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    throw new Error(`OAuth client is locked at ${lock}; retry after the other operation. If the operator process exited, remove the empty lock directory before retrying.`)
  }
  try {
    return await action()
  } finally {
    // A cleanup problem must not turn a successful credential switch into a failed one.
    await fs.rmdir(lock).catch(() => {})
  }
}

/** Rotate without changing the workspace principal. Publish the registry record last. */
export async function rotateManualClient(dir: string, id: string, uri: string, output: string): Promise<void> {
  if (!validManualRedirect(uri)) throw new Error('Use an exact HTTPS or explicit-port loopback callback')
  if (!path.isAbsolute(output)) throw new Error('The credential output must be an absolute path')
  await withClientLock(dir, id, async () => {
    const prior = (await listManualClients(dir)).find(client => client.clientId === id)
    if (!prior) throw new Error('OAuth client is no longer registered')
    const location = await fs.realpath(path.dirname(output))
    const registry = await fs.realpath(dir)
    if (location === registry || location.startsWith(`${registry}${path.sep}`)) {
      throw new Error('Never store the secret inside the client registry')
    }
    const outputDir = await fs.lstat(location)
    if (process.platform === 'win32') assertWindowsPrivatePaths([location])
    if (!outputDir.isDirectory() || (process.platform !== 'win32' && (outputDir.uid !== process.getuid?.() || (outputDir.mode & 0o077) !== 0))) {
      throw new Error('Use a private credential output directory owned by the operator')
    }
    const destination = path.join(location, path.basename(output))
    const registryFile = fileFor(registry, id)
    const registryFileStat = await fs.lstat(registryFile)
    const secret = crypto.randomBytes(24).toString('base64url')
    const record: ManualClient = {
      ...prior, redirectUris: [uri],
      clientSecretHash: crypto.createHash('sha256').update(secret).digest('base64url'),
      credentialGeneration: crypto.randomBytes(12).toString('hex'),
    }
    const temp = path.join(registry, `.${id}.${record.credentialGeneration}.tmp`)
    let ownsOutput = false
    let ownsStage = false
    try {
      const credentials = await fs.open(destination, 'wx', 0o600)
      ownsOutput = true
      try {
        if (process.platform !== 'win32') await credentials.chmod(0o600)
        await credentials.writeFile(JSON.stringify({ name: prior.clientName, redirect_uri: uri, client_id: id, client_secret: secret }, null, 2) + '\n')
        await credentials.sync()
      } finally {
        await credentials.close()
      }
      const stage = await fs.open(temp, 'wx', 0o640)
      ownsStage = true
      try {
        const stat = await stage.stat()
        if (process.platform !== 'win32' && (stat.uid !== registryFileStat.uid || stat.gid !== registryFileStat.gid)) {
          await stage.chown(registryFileStat.uid, registryFileStat.gid)
        }
        if (process.platform !== 'win32') await stage.chmod(registryFileStat.mode & 0o777)
        await stage.writeFile(JSON.stringify(record) + '\n')
        await stage.sync()
      } finally {
        await stage.close()
      }
      if (process.platform === 'win32') assertWindowsPrivatePaths([temp, destination])
      await fs.rename(temp, registryFile)
    } catch (err) {
      if (ownsOutput) await fs.unlink(destination).catch(() => {})
      throw err
    } finally {
      if (ownsStage) await fs.unlink(temp).catch(() => {})
    }
  })
}

export async function setManualClientAccess(dir: string, id: string, access: ClientAccess): Promise<void> {
  const allowedScopes = scopesForAccess(access)
  await withClientLock(dir, id, async () => {
    const prior = (await listManualClients(dir)).find(client => client.clientId === id)
    if (!prior) throw new Error('OAuth client is no longer registered')
    const destination = fileFor(dir, id)
    const previous = await fs.lstat(destination)
    const stagePath = path.join(dir, `.${id}.${crypto.randomBytes(12).toString('hex')}.tmp`)
    let created = false
    try {
      const stage = await fs.open(stagePath, 'wx', 0o640)
      created = true
      try {
        if (process.platform !== 'win32') {
          const stat = await stage.stat()
          if (stat.uid !== previous.uid || stat.gid !== previous.gid) await stage.chown(previous.uid, previous.gid)
          await stage.chmod(previous.mode & 0o777)
        }
        await stage.writeFile(JSON.stringify({ ...prior, allowedScopes }) + '\n')
        await stage.sync()
      } finally { await stage.close() }
      if (process.platform === 'win32') assertWindowsPrivatePaths([stagePath])
      await fs.rename(stagePath, destination)
      created = false
    } finally {
      if (created) await fs.unlink(stagePath).catch(() => {})
    }
  })
}

export async function revokeManualClient(dir: string, id: string): Promise<void> {
  await withClientLock(dir, id, () => fs.unlink(fileFor(dir, id)))
}
