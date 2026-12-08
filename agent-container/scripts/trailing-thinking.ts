import Anthropic from '@anthropic-ai/sdk'

export type TrailingThinking = { verdict: 'ACCEPTED' | 'REJECTED' | 'INCONCLUSIVE'; detail: string }

const QUESTION = 'Think step by step: is 3599 a prime number? Then answer in one sentence.'

/** Takes a real signed thought and sends it back as the last block of an assistant turn. Two paid requests. */
export async function checkTrailingThinking(
  client: Anthropic,
  model: string,
  thinking: Anthropic.ThinkingConfigParam,
): Promise<TrailingThinking> {
  const request = { model, max_tokens: 4000, thinking }
  const user: Anthropic.MessageParam = { role: 'user', content: [{ type: 'text', text: QUESTION }] }
  try {
    const first = await client.messages.stream({ ...request, messages: [user] }).finalMessage()
    const end = first.content.findIndex((block) => block.type !== 'thinking' && block.type !== 'redacted_thinking')
    const thought = first.content.slice(0, end < 0 ? first.content.length : end)
    if (!thought.length) return { verdict: 'INCONCLUSIVE', detail: 'the model returned no thinking' }
    const turns: Anthropic.MessageParam[] = [
      user,
      { role: 'assistant', content: thought.map(asParam) },
      { role: 'user', content: [{ type: 'text', text: 'Continue.' }] },
    ]
    await client.messages.stream({ ...request, messages: turns }).finalMessage()
    return { verdict: 'ACCEPTED', detail: `sent back: ${thought.map((block) => block.type).join(', ')}` }
  } catch (error) {
    if (!(error instanceof Anthropic.APIError)) throw error
    // Printed for the person running the check; the agent itself never logs endpoint messages.
    return { verdict: error.status === 400 ? 'REJECTED' : 'INCONCLUSIVE', detail: error.message }
  }
}

function asParam(block: Anthropic.ContentBlock): Anthropic.ContentBlockParam {
  if (block.type === 'thinking') return { type: 'thinking', thinking: block.thinking, signature: block.signature }
  return { type: 'redacted_thinking', data: (block as Anthropic.RedactedThinkingBlock).data }
}
