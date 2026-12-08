import { readFileSync } from 'node:fs'
import { Agent, fetch as undiciFetch } from 'undici'

/** `fetch` that trusts the test CA. Spawned processes use NODE_EXTRA_CA_CERTS instead. */
export function trustingFetch(caPath: string): typeof fetch {
  const dispatcher = new Agent({ connect: { ca: readFileSync(caPath, 'utf-8') } })
  return ((input: any, init: any) => undiciFetch(input, { ...init, dispatcher })) as unknown as typeof fetch
}
