import { Message, Role } from '@a2a-js/sdk'
import { ContentTypeNotSupportedError, RequestMalformedError } from '@a2a-js/sdk/errors'
import { z } from 'zod'
import type { Block, Entry, TextBlock, ToolResultBlock, ToolUseBlock, Turn } from './types.js'

export type Incoming = { content: TextBlock[]; author?: string; run: { runId?: string; nodeId?: string }; history: Entry[] }

const NOT_RUN = 'This tool call did not run.'

const textBlock = z.object({ type: z.literal('text'), text: z.string() })
const agentBlock = z.discriminatedUnion('type', [
  textBlock,
  z.object({ type: z.literal('thinking'), thinking: z.string(), signature: z.string() }),
  z.object({ type: z.literal('redacted_thinking'), data: z.string() }),
  z.object({ type: z.literal('tool_use'), id: z.string().min(1), name: z.string().min(1), input: z.record(z.string(), z.unknown()).default({}) }),
])
const userBlock = z.discriminatedUnion('type', [
  textBlock,
  z.object({
    type: z.literal('tool_result'),
    tool_use_id: z.string().min(1),
    content: z.union([z.string(), z.array(textBlock)]),
    is_error: z.boolean().optional(),
  }),
])
// A name goes inside an attribute of the wrapper, so it cannot hold anything that would end it.
const authorName = z.string().min(1).max(64).regex(/^[^<>"\u0000-\u001f\u007f]+$/)
const historySchema = z.array(
  z.discriminatedUnion('role', [
    z.object({ role: z.literal('user'), name: authorName.optional(), content: z.array(userBlock) }),
    z.object({ role: z.literal('agent'), name: authorName.optional(), content: z.array(agentBlock) }),
  ]),
)

const isBlankText = (block: Block) => block.type === 'text' && !block.text.trim()

// Messages never quote what was sent.
const malformed = (reason: string) => new RequestMalformedError(reason)

function parseHistory(value: unknown): Entry[] {
  if (value === undefined) return []
  const parsed = historySchema.safeParse(value)
  if (!parsed.success) throw malformed('history is not in the expected form')
  const history = parsed.data as Entry[]
  if (history[0] && history[0].role !== 'user') throw malformed('history must start with a user entry')

  let calls = new Set<string>()
  for (const entry of history) {
    if (entry.role === 'agent') {
      calls = new Set(entry.content.flatMap((block) => (block.type === 'tool_use' ? [block.id] : [])))
      continue
    }
    if (!entry.content.some((block) => !isBlankText(block))) throw malformed('history has a user entry with no content')
    for (const block of entry.content) {
      // Deleting makes a second result for the same call fail too.
      if (block.type === 'tool_result' && !calls.delete(block.tool_use_id)) throw malformed('history has a tool result that answers no call')
    }
  }
  return history
}

/** Checks the A2A message and its metadata. Throws an A2A error, so it can run before a task exists. */
export function parseIncoming(message: Message, maxBytes: number): Incoming {
  if (message.role !== Role.ROLE_USER) throw malformed('the message role must be ROLE_USER')
  if (Buffer.byteLength(JSON.stringify(Message.toJSON(message))) > maxBytes) throw malformed('the message is too large')

  const content: TextBlock[] = []
  for (const part of message.parts) {
    switch (part.content?.$case) {
      case 'text':
        if (part.content.value.trim()) content.push({ type: 'text', text: part.content.value })
        break
      case 'data': {
        // "<" is escaped so that the value cannot close the wrapper. The JSON still reads the same.
        const json = JSON.stringify(part.content.value ?? null).replace(/</g, '\\u003c')
        content.push({ type: 'text', text: `<data>\n${json}\n</data>` })
        break
      }
      case 'raw':
      case 'url':
        throw new ContentTypeNotSupportedError('only text and data parts are supported')
      default:
        throw malformed('a part has no content')
    }
  }
  if (!content.length) throw malformed('the message has no content')

  const metadata = message.metadata ?? {}
  const author = authorName.optional().safeParse(metadata['tryyourideas.com/author'])
  if (!author.success) throw malformed('the author name is not valid')
  const run = (metadata['tryyourideas.com/run'] ?? {}) as { runId?: unknown; nodeId?: unknown }

  return {
    content,
    author: author.data,
    run: {
      runId: typeof run.runId === 'string' ? run.runId : undefined,
      nodeId: typeof run.nodeId === 'string' ? run.nodeId : undefined,
    },
    history: parseHistory(metadata['tryyourideas.com/history']),
  }
}

function label(block: Block, name: string | undefined): Block {
  if (!name || block.type !== 'text') return block
  const text = block.text.replace(/<(\/?from)/gi, '&lt;$1')
  return { type: 'text', text: `<from name="${name}">\n${text}\n</from>` }
}

/** Gives every tool call a result at the start of the following user turn, adding that turn if needed. */
function answerToolCalls(turns: Turn[]): void {
  for (let index = 0; index < turns.length; index++) {
    const turn = turns[index]!
    if (turn.role !== 'assistant') continue
    const calls = turn.content.filter((block): block is ToolUseBlock => block.type === 'tool_use')
    if (!calls.length) continue
    if (turns[index + 1]?.role !== 'user') turns.splice(index + 1, 0, { role: 'user', content: [] })

    const next = turns[index + 1]!
    const results = next.content.filter((block): block is ToolResultBlock => block.type === 'tool_result')
    let text = next.content.filter((block): block is TextBlock => block.type === 'text')
    for (const call of calls) {
      if (results.some((result) => result.tool_use_id === call.id)) continue
      if (call.name === 'request_input' && text.length) {
        results.push({ type: 'tool_result', tool_use_id: call.id, content: text })
        text = []
      } else {
        results.push({ type: 'tool_result', tool_use_id: call.id, content: NOT_RUN, is_error: true })
      }
    }
    next.content = [...results, ...text]
  }
}

export const isThinking = (block: Block) => block.type === 'thinking' || block.type === 'redacted_thinking'

function addTurn(turns: Turn[], role: Turn['role'], content: Block[]): void {
  if (!content.length) return
  const previous = turns.at(-1)
  if (previous?.role === role) previous.content.push(...content)
  else turns.push({ role, content: [...content] })
}

/**
 * Whether the endpoint accepts an assistant turn ending in thinking is not documented. In history that thinking may be
 * left out, so it is.
 */
export const beforeTrailingThinking = (content: Block[]) => content.slice(0, content.findLastIndex((block) => !isThinking(block)) + 1)

function withoutTrailingThinking(turns: Turn[]): Turn[] {
  const result: Turn[] = []
  for (const turn of turns) {
    addTurn(result, turn.role, turn.role === 'assistant' ? beforeTrailingThinking(turn.content) : turn.content)
  }
  return result
}

export function buildTurns(incoming: Incoming, options: { replayThinking: boolean }): Turn[] {
  const entries: Entry[] = [...incoming.history, { role: 'user', name: incoming.author, content: incoming.content }]
  const turns: Turn[] = []

  for (const entry of entries) {
    const content = entry.content
      .filter((block) => {
        if (block.type === 'thinking') return options.replayThinking && block.signature !== ''
        if (block.type === 'redacted_thinking') return options.replayThinking
        return !isBlankText(block)
      })
      .map((block) => (entry.role === 'user' ? label(block, entry.name) : block))
    addTurn(turns, entry.role === 'agent' ? 'assistant' : 'user', content)
  }

  const valid = withoutTrailingThinking(turns)
  answerToolCalls(valid)
  return valid
}
