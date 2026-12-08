export type RpcOptions = { secret?: string; version?: string | null; signal?: AbortSignal; authorization?: string; raw?: string }

export function rpc(base: string, method: string, params: unknown, options: RpcOptions = {}): Promise<Response> {
  const { secret, version = '1.0', signal, raw } = options
  const authorization = options.authorization ?? (secret === undefined ? undefined : `Bearer ${secret}`)
  return fetch(`${base}/a2a`, {
    method: 'POST',
    signal,
    headers: {
      'content-type': 'application/json',
      ...(authorization === undefined ? {} : { authorization }),
      ...(version === null ? {} : { 'A2A-Version': version }),
    },
    body: raw ?? JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
}

/** The `result` of each server-sent event, as it arrives. */
export async function* sseEvents(response: Response): AsyncGenerator<any> {
  const decoder = new TextDecoder()
  let buffer = ''
  for await (const chunk of response.body!) {
    buffer += decoder.decode(chunk, { stream: true })
    let end: number
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const data = buffer.slice(0, end).split('\n').filter((line) => line.startsWith('data:'))
      buffer = buffer.slice(end + 2)
      if (data.length) yield JSON.parse(data.map((line) => line.slice(5)).join('\n')).result
    }
  }
}

export async function collect(response: Response): Promise<any[]> {
  const events = []
  for await (const event of sseEvents(response)) events.push(event)
  return events
}

export const textMessage = (text: string, extra: Record<string, unknown> = {}) => ({
  message: { role: 'ROLE_USER', messageId: `m-${Math.random()}`, parts: [{ text }], ...extra },
})

export const artifactText = (task: any, id = 'result'): string =>
  (task.artifacts?.find((artifact: any) => artifact.artifactId === id)?.parts ?? []).map((part: any) => part.text ?? '').join('')
