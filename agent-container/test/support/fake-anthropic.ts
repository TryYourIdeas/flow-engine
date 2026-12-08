import { once } from 'node:events'
import type { IncomingHttpHeaders, ServerResponse } from 'node:http'
import { createServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Block } from '../../src/types.js'

/** `rawJson` on a tool_use sends that text as the (possibly cut off) input. */
export type FakeBlock = Block & { rawJson?: string }
export type Script =
  | { kind: 'raw'; block: unknown; stopReason: string }
  | { kind: 'message'; blocks: FakeBlock[]; stopReason: string; stopDetails?: object; chunkSize?: number; delayMs?: number }
  | { kind: 'error'; status: number; type: string; message?: string }
  | { kind: 'stream_error'; type: string }
  | { kind: 'redirect'; location: string }
  | { kind: 'hang' }
  | { kind: 'cut' }
  | { kind: 'garbage' }

export type FakeRequest = { method: string; path: string; headers: IncomingHttpHeaders; body: any }

/** A message whose events are written as given, for responses the API should never send. */
export const raw = (block: unknown, stopReason = 'end_turn'): Script => ({ kind: 'raw', block, stopReason })

export const say = (text: string, stopReason = 'end_turn'): Script => ({ kind: 'message', blocks: [{ type: 'text', text }], stopReason })

/** What the real API refuses and a sloppy fake would let through. */
function invalid(body: any): string | null {
  const messages: any[] = body?.messages ?? []
  if (!messages.length || messages[0].role !== 'user') return 'the first message must be from the user'
  for (const [index, message] of messages.entries()) {
    if (message.role === messages[index - 1]?.role) return 'roles must alternate'
    if (!Array.isArray(message.content)) continue
    if (!message.content.length) return 'empty content'
    if (message.content.some((block: any) => block.type === 'text' && !block.text.trim())) return 'blank text block'
    if (message.content.some((block: any) => block.type === 'thinking' && !block.signature)) return 'unsigned thinking block'
    if (message.role !== 'assistant') continue
    const results: any[] = messages[index + 1]?.content ?? []
    for (const [position, block] of message.content.filter((b: any) => b.type === 'tool_use').entries()) {
      if (!results.some((result) => result.type === 'tool_result' && result.tool_use_id === block.id)) return 'tool_use without tool_result'
      if (results[position]?.type !== 'tool_result') return 'tool_result must come first'
    }
  }
  return null
}

async function stream(res: ServerResponse, script: Extract<Script, { kind: 'message' }>, model: string) {
  const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
  send('message_start', {
    message: { id: 'msg_1', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 11, output_tokens: 1 } },
  })
  const pieces = (value: string) => {
    const size = script.chunkSize ?? Math.max(value.length, 1)
    return Array.from({ length: Math.ceil(value.length / size) }, (_, i) => value.slice(i * size, (i + 1) * size))
  }
  for (const [index, block] of script.blocks.entries()) {
    const delta = async (value: object) => {
      if (script.delayMs) await sleep(script.delayMs)
      if (!res.destroyed) send('content_block_delta', { index, delta: value })
    }
    if (block.type === 'text') {
      send('content_block_start', { index, content_block: { type: 'text', text: '' } })
      for (const text of pieces(block.text)) await delta({ type: 'text_delta', text })
    } else if (block.type === 'thinking') {
      send('content_block_start', { index, content_block: { type: 'thinking', thinking: '', signature: '' } })
      for (const thinking of pieces(block.thinking)) await delta({ type: 'thinking_delta', thinking })
      if (block.signature) await delta({ type: 'signature_delta', signature: block.signature })
    } else if (block.type === 'tool_use') {
      send('content_block_start', { index, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } })
      await delta({ type: 'input_json_delta', partial_json: block.rawJson ?? JSON.stringify(block.input) })
    } else {
      send('content_block_start', { index, content_block: block })
    }
    send('content_block_stop', { index })
  }
  const delta = { stop_reason: script.stopReason, stop_sequence: null, stop_details: script.stopDetails ?? null }
  send('message_delta', { delta, usage: { output_tokens: 7 } })
  send('message_stop', {})
  res.end()
}

export async function startFake(certs: { cert: string; key: string }, options: { host?: string } = {}) {
  const requests: FakeRequest[] = []
  const scripts: Script[] = []
  let model: { status: number; maxTokens?: number | null; delayMs?: number } = { status: 200, maxTokens: null }
  // Not documented either way for the real API, so each test says which behaviour it wants.
  let strict = false
  let requestId: string | undefined

  const server = createServer({ cert: certs.cert, key: certs.key }, async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = raw ? JSON.parse(raw) : undefined
    requests.push({ method: req.method!, path: req.url!, headers: req.headers, body })
    res.setHeader('request-id', requestId ?? `req_${requests.length}`)
    const json = (status: number, value: object) => {
      res.writeHead(status, { 'content-type': 'application/json', 'retry-after-ms': '1' })
      res.end(JSON.stringify(value))
    }
    const error = (status: number, type: string, message = 'fake error') => json(status, { type: 'error', error: { type, message } })

    if (req.method === 'GET' && req.url!.includes('/v1/models/')) {
      const { status, maxTokens, delayMs } = model
      if (delayMs) await sleep(delayMs, undefined, { ref: false })
      if (res.destroyed) return
      if (status !== 200) return error(status, 'api_error')
      return json(200, { type: 'model', id: 'm', display_name: 'm', created_at: '2026-01-01T00:00:00Z', max_tokens: maxTokens ?? null, max_input_tokens: null })
    }

    const script = scripts.shift() ?? say('ok')
    if (script.kind === 'hang') return
    if (script.kind === 'redirect') {
      res.writeHead(307, { location: script.location })
      return res.end()
    }
    if (script.kind === 'error') return error(script.status, script.type, script.message)
    const endsInThinking = body.messages.some((m: any) => m.role === 'assistant' && Array.isArray(m.content) && /thinking$/.test(m.content.at(-1)?.type))
    const problem = invalid(body) ?? (strict && endsInThinking ? 'an assistant turn ends in thinking' : null)
    if (problem) return error(400, 'invalid_request_error', problem)

    res.writeHead(200, { 'content-type': 'text/event-stream' })
    if (script.kind === 'raw') {
      const message = { id: 'm', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }
      const events: [string, object][] = [
        ['message_start', { message }],
        ['content_block_start', { index: 0, content_block: script.block }],
        ['content_block_stop', { index: 0 }],
        ['message_delta', { delta: { stop_reason: script.stopReason }, usage: { output_tokens: 1 } }],
        ['message_stop', {}],
      ]
      return res.end(events.map(([type, data]) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`).join(''))
    }
    if (script.kind === 'garbage') return res.end('event: message_start\ndata: {not json\n\n')
    if (script.kind === 'stream_error') {
      return res.end(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: script.type, message: 'fake error' } })}\n\n`)
    }
    if (script.kind === 'cut') {
      res.write('event: ping\ndata: {"type":"ping"}\n\n')
      return setTimeout(() => res.socket?.destroy(), 20)
    }
    await stream(res, script, body.model)
  })

  const host = options.host ?? '127.0.0.1'
  server.listen(0, host)
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo

  return {
    port,
    url: `https://127.0.0.1:${port}`,
    requests,
    /** Only the model calls, not the readiness probes. */
    calls: () => requests.filter((request) => request.method === 'POST'),
    script: (...next: Script[]) => void scripts.push(...next),
    model: (reply: typeof model) => void (model = reply),
    refuseTrailingThinking: () => void (strict = true),
    sendRequestId: (value: string) => void (requestId = value),
    /** Forgets requests and any replies a test queued and did not use. */
    reset: () => {
      requests.length = 0
      scripts.length = 0
      strict = false
      requestId = undefined
    },
    close: async () => {
      server.closeAllConnections()
      server.close()
      await once(server, 'close')
    },
  }
}
export type Fake = Awaited<ReturnType<typeof startFake>>
