import path from 'node:path'
import { createManualClient, listManualClients, revokeManualClient } from './client-registry.js'

const usage = 'Usage: oauth-client create <registry-dir> <name> <redirect-url> <private-output.json> | list <registry-dir> | revoke <registry-dir> <client-id>'

export async function runClientCommand(args: string[]): Promise<void> {
  const [command, dir, first, second, third] = args
  if (!dir || !path.isAbsolute(dir)) throw new Error(usage)
  if (command === 'create' && first !== undefined && second !== undefined && third !== undefined && args.length === 5) {
    const id = await createManualClient(dir, first, second, third)
    console.log(`Created OAuth client ${id}. Credentials written to the private output file.`)
  } else if (command === 'list' && args.length === 2) {
    const clients = (await listManualClients(dir)).map(({ clientId, clientName, redirectUris }) => ({ client_id: clientId, name: clientName, redirect_uri: redirectUris[0] }))
    console.log(JSON.stringify(clients, null, 2))
  } else if (command === 'revoke' && first !== undefined && args.length === 3) {
    await revokeManualClient(dir, first)
    console.log(`Revoked OAuth client ${first}.`)
  } else {
    throw new Error(usage)
  }
}
