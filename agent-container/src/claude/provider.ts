import Anthropic from '@anthropic-ai/sdk'
import { z } from 'zod'
import type { Config } from '../config.js'
import type { Logger } from '../log.js'
import { DECLINE_REQUEST, REQUEST_INPUT } from '../tools.js'
import type { Block, ModelProvider, Outcome, StepResult, ToolUseBlock, Turn } from '../types.js'
import { beforeTrailingThinking, isThinking } from '../conversation.js'
import { errorFacts, loggableRefusalCategory, loggableRequestId, loggableStopReason, probeModel } from './client.js'
import { causeCode, errorCode } from './errors.js'

const NOT_RUN = 'This tool call did not run.'
const CONTINUE = 'Continue exactly where you stopped.'
// After only thinking, CONTINUE reads as asking for the reasoning to be written out, which the API refuses.
const CONTINUE_AFTER_THINKING = 'Your reply was cut off by the output limit. Carry on with the task and give the rest of your answer.'
const MIN_BUDGET = 1024

const question = z.string().trim().min(1)
const fields = z
  .array(
    z.object({
      key: z.string().min(1),
      label: z.string().min(1),
      type: z.enum(['string', 'number', 'boolean']),
      required: z.boolean(),
      helpText: z.string().optional(),
    }),
  )
  .min(1)

/** False for a block of a known type whose fields are not what the API defines. */
function wellFormed(block: any): boolean {
  switch (block?.type) {
    case 'text':
      return typeof block.text === 'string'
    case 'thinking':
      return typeof block.thinking === 'string' && ['string', 'undefined'].includes(typeof block.signature)
    case 'redacted_thinking':
      return typeof block.data === 'string'
    case 'tool_use':
      return typeof block.id === 'string' && block.id !== '' && typeof block.name === 'string' && block.name !== ''
    default:
      return typeof block?.type === 'string'
  }
}

/** The parts of a response worth keeping, without the SDK's extra properties. */
function toBlocks(content: readonly any[]): Block[] {
  return content.filter(wellFormed).flatMap((block): Block[] => {
    switch (block.type) {
      case 'text':
        return [{ type: 'text', text: block.text }]
      case 'thinking':
        return [{ type: 'thinking', thinking: block.thinking, signature: block.signature ?? '' }]
      case 'redacted_thinking':
        return [{ type: 'redacted_thinking', data: block.data }]
      case 'tool_use':
        return [{ type: 'tool_use', id: block.id, name: block.name, input: typeof block.input === 'object' && block.input ? block.input : {} }]
      default:
        return []
    }
  })
}

/** What the API will accept back: no blank text, no thinking cut off before its signature. */
const sendable = (block: Block) =>
  !(block.type === 'text' && !block.text.trim()) && !(block.type === 'thinking' && !block.signature)

/** What a finished response means. Truncation is handled by the caller. */
function outcomeOf(stopReason: string | null, blocks: Block[], saidSomething: boolean): Outcome {
  const invalid: Outcome = { kind: 'failed', code: 'MODEL_RESPONSE_INVALID' }
  switch (stopReason) {
    case 'refusal':
      return { kind: 'declined', reason: 'The model declined this request.' }
    case 'model_context_window_exceeded':
      return { kind: 'failed', code: 'OUTPUT_TRUNCATED' }
    case 'end_turn':
    case 'stop_sequence':
      return saidSomething ? { kind: 'completed' } : invalid
    case 'tool_use': {
      const calls = blocks.filter((block): block is ToolUseBlock => block.type === 'tool_use')
      if (!calls.length || calls.some((call) => call.name !== REQUEST_INPUT && call.name !== DECLINE_REQUEST)) return invalid
      const decline = calls.find((call) => call.name === DECLINE_REQUEST)
      if (decline) {
        const reason = question.safeParse((decline.input as { reason?: unknown }).reason)
        return { kind: 'declined', reason: reason.success ? reason.data : 'The agent declined this request.' }
      }
      const input = calls[0]!.input as { question?: unknown; fields?: unknown }
      const asked = question.safeParse(input.question)
      if (!asked.success) return invalid
      const form = fields.safeParse(input.fields)
      return { kind: 'needs_input', question: asked.data, ...(form.success ? { fields: form.data } : {}) }
    }
    default:
      return invalid
  }
}

export function createClaudeProvider(config: Config, client: Anthropic, log: Logger): ModelProvider {
  let maxTokens = config.maxTokens
  let budget = config.thinkingBudget
  let probing: Promise<'ready' | 'auth_failed'> | undefined

  const probe = () =>
    (probing ??= probeModel(client, config.model, log).then(({ state, maxOutputTokens }) => {
      if (maxOutputTokens !== null) maxTokens = Math.min(config.maxTokens, maxOutputTokens)
      if (budget !== null && budget >= maxTokens) {
        const lowered = Math.max(MIN_BUDGET, maxTokens - MIN_BUDGET)
        if (lowered < maxTokens) {
          log.warn('thinking budget lowered to fit the model limit', { configured: budget, used: lowered, maxTokens })
          budget = lowered
        }
      }
      return state
    }))

  const thinking = (): Anthropic.ThinkingConfigParam | undefined => {
    switch (config.thinking) {
      case null:
        return undefined
      case 'adaptive':
        // Without a summary, current models return empty thinking text.
        return { type: 'adaptive', display: 'summarized' }
      case 'enabled':
        return { type: 'enabled', budget_tokens: budget! }
      default:
        return { type: config.thinking }
    }
  }

  const run: ModelProvider['run'] = async ({ system, turns, tools, signal, onText }) => {
    const result: StepResult = {
      outcome: { kind: 'failed', code: 'INTERNAL' },
      messages: [],
      calls: [],
      tools: tools.map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.inputSchema })),
    }
    const end = (outcome: Outcome) => ({ ...result, outcome })

    try {
      await probe()
      if (signal.aborted) return end({ kind: 'aborted' })
      if (budget !== null && budget >= maxTokens) {
        log.error('the thinking budget does not fit the model limit', { code: 'MODEL_REQUEST_INVALID', budget, maxTokens })
        return end({ kind: 'failed', code: 'MODEL_REQUEST_INVALID' })
      }

      const messages: Turn[] = [...turns]
      let saidSomething = false

      // The index of the last continued response that ends in thinking, until it has been retried without it.
      let trailing: number | null = null
      const logId = (id: string | null | undefined) => loggableRequestId(id, config.apiKey)

      for (let continuations = 0; ; continuations++) {
        const started = Date.now()
        const thinkingParam = thinking()
        const stream = client.messages.stream(
          {
            model: config.model,
            max_tokens: maxTokens,
            system,
            messages: messages as Anthropic.MessageParam[],
            tools: result.tools as Anthropic.Tool[],
            ...(thinkingParam ? { thinking: thinkingParam } : {}),
            ...(config.effort ? { output_config: { effort: config.effort } } : {}),
          },
          { signal },
        )
        let partial: Anthropic.Message | undefined
        stream.on('streamEvent', (_event, snapshot) => (partial = snapshot))
        stream.on('text', onText)
        const record = (stopReason: string | null, usage: unknown, requestId = stream.request_id) =>
          result.calls.push({ requestId: requestId ?? null, stopReason, usage, durationMs: Date.now() - started })

        let response: Anthropic.Message
        try {
          response = await stream.finalMessage()
        } catch (error) {
          const received = toBlocks(partial?.content ?? [])
          if (received.length) result.messages.push({ role: 'agent', content: received })
          // The stream has no request id when the request itself was refused; the error does.
          const facts = errorFacts(error, config.apiKey)
          record(null, partial?.usage ?? null, (error instanceof Anthropic.APIError ? error.requestID : null) ?? stream.request_id)
          if (signal.aborted) return end({ kind: 'aborted' })
          const requestId = facts.requestId ?? logId(stream.request_id)
          if (trailing !== null && facts.status === 400) {
            log.warn('retrying without the trailing thinking', { model: config.model, requestId })
            const content = beforeTrailingThinking(messages[trailing]!.content)
            if (content.length) {
              messages[trailing] = { role: 'assistant', content }
            } else {
              // Nothing else was said, so the request goes back to what it was before that response.
              messages.splice(trailing, 2)
              result.messages.splice(result.messages.findLastIndex((entry) => entry.role === 'user'), 1)
            }
            trailing = null
            // This attempt is not a continuation.
            continuations--
            continue
          }
          const code = errorCode(error)
          log.error('model call failed', {
            code,
            model: config.model,
            causeCode: causeCode(error),
            ...facts,
            requestId,
          })
          return end({ kind: 'failed', code })
        }

        trailing = null
        const blocks = toBlocks(response.content)
        result.messages.push({ role: 'agent', content: blocks })
        record(response.stop_reason, response.usage)
        saidSomething ||= blocks.some((block) => block.type === 'text' && block.text.trim() !== '')
        const facts = { stopReason: loggableStopReason(response.stop_reason), requestId: logId(stream.request_id) }
        log.debug('model call finished', facts)
        if (!response.content.every(wellFormed)) {
          log.error('unusable model response', { code: 'MODEL_RESPONSE_INVALID', reason: 'malformed block', ...facts })
          return end({ kind: 'failed', code: 'MODEL_RESPONSE_INVALID' })
        }

        if (response.stop_reason !== 'max_tokens') {
          const outcome = outcomeOf(response.stop_reason, blocks, saidSomething)
          if (outcome.kind === 'failed') {
            log.error('unusable model response', { code: outcome.code, ...facts })
          }
          if (response.stop_reason === 'refusal') {
            // The category only: the explanation is free text from the endpoint.
            const category = loggableRefusalCategory(response.stop_details?.category)
            log.warn('the model refused', { model: config.model, category, continuations, ...facts })
          }
          return end(outcome)
        }

        if (continuations >= config.maxContinuations) {
          log.error('output still truncated', { code: 'OUTPUT_TRUNCATED', continuations, maxTokens, requestId: facts.requestId })
          return end({ kind: 'failed', code: 'OUTPUT_TRUNCATED' })
        }
        const kept = blocks.filter(sendable)
        if (!kept.length) continue
        const reply: Block[] = [
          ...kept
            .filter((block): block is ToolUseBlock => block.type === 'tool_use')
            .map((call): Block => ({ type: 'tool_result', tool_use_id: call.id, content: NOT_RUN, is_error: true })),
          { type: 'text', text: kept.every(isThinking) ? CONTINUE_AFTER_THINKING : CONTINUE },
        ]
        if (beforeTrailingThinking(kept).length < kept.length) trailing = messages.length
        messages.push({ role: 'assistant', content: kept }, { role: 'user', content: reply })
        result.messages.push({ role: 'user', content: reply })
      }
    } catch (error) {
      log.error('the model step failed unexpectedly', { code: 'INTERNAL', ...errorFacts(error, config.apiKey) })
      return end({ kind: 'failed', code: 'INTERNAL' })
    }
  }

  return {
    settings: () => ({
      provider: 'anthropic',
      model: config.model,
      thinking: config.thinking,
      thinkingBudget: budget,
      effort: config.effort,
      maxTokens,
    }),
    probe,
    run,
  }
}
