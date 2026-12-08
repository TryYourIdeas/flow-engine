import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createClient } from '../src/claude/client.js'
import { createClaudeProvider } from '../src/claude/provider.js'
import type { Config } from '../src/config.js'
import { createLogger } from '../src/log.js'
import { controlTools, noTokens } from '../src/tools.js'
import type { Turn } from '../src/types.js'
import { makeTestCerts } from './support/certs.js'
import { raw, say, startFake, type Fake, type FakeBlock, type Script } from './support/fake-anthropic.js'
import { trustingFetch } from './support/fetch.js'

const certs = makeTestCerts()
let fake: Fake
let other: Fake
beforeAll(async () => {
  fake = await startFake(certs)
  other = await startFake(certs)
})
afterAll(async () => {
  await fake.close()
  await other.close()
})
let lines: string[] = []
beforeEach(() => {
  fake.reset()
  other.reset()
  fake.model({ status: 200, maxTokens: null })
  lines = []
})

const config = (over: Partial<Config> = {}): Config => ({
  agentId: 'a-v1-0-0', agentVersion: '1.0.0', tenantId: 't', description: 'd', systemPromptFile: '/p', runSecret: 's'.repeat(32),
  apiKey: 'KEY-123', baseUrl: fake.url, model: 'claude-x', maxTokens: 32000, thinking: null, thinkingBudget: null, effort: null,
  maxContinuations: 2, port: 1, publicBaseUrl: 'http://a', maxInputBytes: 1000, idleTimeoutSec: 1, maxRunSec: 1, debug: false,
  ...over,
})
const provider = (over: Partial<Config> = {}) => {
  const settings = config(over)
  return createClaudeProvider(settings, createClient(settings, { fetch: trustingFetch(certs.caPath) }), createLogger({}, true, (line) => lines.push(line)))
}
const turns: Turn[] = [{ role: 'user', content: [{ type: 'text', text: 'USER-TEXT' }] }]

async function run(over: Partial<Config> = {}, signal = new AbortController().signal) {
  const chunks: string[] = []
  const model = provider(over)
  const result = await model.run({ system: 'SYSTEM', turns, tools: controlTools.list(), signal, onText: (chunk) => chunks.push(chunk) })
  return { result, text: chunks.join(''), model }
}
const message = (stopReason: string, ...blocks: FakeBlock[]): Script => ({ kind: 'message', blocks, stopReason })
const text = (value: string): FakeBlock => ({ type: 'text', text: value })
const use = (name: string, input: object, id = 'toolu_1'): FakeBlock => ({ type: 'tool_use', id, name, input })
const thought = (signature = 'sig'): FakeBlock => ({ type: 'thinking', thinking: 'THOUGHT', signature })
const question = { question: 'Which PO?', fields: [{ key: 'po', label: 'PO', type: 'string', required: true }] }
const body = (index = 0) => fake.calls()[index]!.body

describe('a completed step', () => {
  it('streams the text and records the call', async () => {
    fake.script({ kind: 'message', blocks: [text('Hello there')], stopReason: 'end_turn', chunkSize: 3 })
    const { result, text: streamed } = await run()
    expect(streamed).toBe('Hello there')
    expect(result.outcome).toEqual({ kind: 'completed' })
    expect(result.messages).toEqual([{ role: 'agent', content: [{ type: 'text', text: 'Hello there' }] }])
    expect(result.calls).toEqual([
      { requestId: expect.stringMatching(/^req_/), stopReason: 'end_turn', usage: expect.objectContaining({ input_tokens: 11, output_tokens: 7 }), durationMs: expect.any(Number) },
    ])
  })

  it('keeps thinking blocks with their signatures', async () => {
    fake.script(message('end_turn', thought(), { type: 'redacted_thinking', data: 'xx' }, text('a')))
    expect((await run()).result.messages[0]!.content).toEqual([thought(), { type: 'redacted_thinking', data: 'xx' }, text('a')])
  })
})

describe('the request', () => {
  it('sends no thinking, effort, tool choice or sampling parameters by default', async () => {
    const { result } = await run()
    expect(Object.keys(body()).sort()).toEqual(['max_tokens', 'messages', 'model', 'stream', 'system', 'tools'])
    expect(body()).toMatchObject({ model: 'claude-x', max_tokens: 32000, system: 'SYSTEM', messages: turns })
    expect(body().tools.map((tool: any) => tool.name)).toEqual(['request_input', 'decline_request'])
    expect(result.tools).toEqual(body().tools)
  })

  it.each([
    ['adaptive', null, { type: 'adaptive', display: 'summarized' }],
    ['enabled', 4000, { type: 'enabled', budget_tokens: 4000 }],
    ['disabled', null, { type: 'disabled' }],
    ['between_tools', null, { type: 'between_tools' }],
  ] as const)('sends thinking %s', async (thinking, thinkingBudget, expected) => {
    await run({ thinking, thinkingBudget })
    expect(body().thinking).toEqual(expected)
  })

  it('sends effort when set', async () => {
    await run({ effort: 'high' })
    expect(body().output_config).toEqual({ effort: 'high' })
  })

  it.each([
    [8000, 8000],
    [null, 32000],
    [64000, 32000],
  ])('with a model limit of %s sends max_tokens %i', async (limit, sent) => {
    fake.model({ status: 200, maxTokens: limit })
    const { model } = await run()
    expect(body().max_tokens).toBe(sent)
    expect(model.settings().maxTokens).toBe(sent)
  })

  it('waits for a probe in progress', async () => {
    fake.model({ status: 200, maxTokens: 8000, delayMs: 100 })
    const model = provider()
    const probing = model.probe()
    await model.run({ system: 's', turns, tools: [], signal: new AbortController().signal, onText: () => {} })
    expect(await probing).toBe('ready')
    expect(body().max_tokens).toBe(8000)
    expect(fake.requests.filter((request) => request.method === 'GET')).toHaveLength(1)
  })
})

describe('the thinking budget', () => {
  it.each([
    [4000, 32000, 4000, false],
    [10000, 8000, 6976, true],
    [10000, 2000, 1024, true],
  ])('%i under a limit of %i is sent as %i', async (budget, limit, sent, warned) => {
    fake.model({ status: 200, maxTokens: limit })
    const { model } = await run({ thinking: 'enabled', thinkingBudget: budget })
    expect(body().thinking.budget_tokens).toBe(sent)
    expect(model.settings().thinkingBudget).toBe(sent)
    expect(lines.some((line) => line.includes('thinking budget lowered'))).toBe(warned)
  })

  it('fails without a request when even the minimum does not fit', async () => {
    fake.model({ status: 200, maxTokens: 1024 })
    const { result } = await run({ thinking: 'enabled', thinkingBudget: 4000 })
    expect(result.outcome).toEqual({ kind: 'failed', code: 'MODEL_REQUEST_INVALID' })
    expect(fake.calls()).toHaveLength(0)
  })
})

describe('control tools', () => {
  const outcome = async (script: Script) => {
    fake.script(script)
    return (await run()).result.outcome
  }

  it('request_input asks with its fields', async () => {
    expect(await outcome(message('tool_use', use('request_input', question)))).toEqual({ kind: 'needs_input', ...question })
  })

  it('drops all fields if one is invalid and keeps the question', async () => {
    const fields = [...question.fields, { key: 'x', label: 'x', type: 'date', required: true }]
    expect(await outcome(message('tool_use', use('request_input', { question: 'Q?', fields })))).toEqual({ kind: 'needs_input', question: 'Q?' })
  })

  it('without a question is an invalid response', async () => {
    expect(await outcome(message('tool_use', use('request_input', { fields: [] })))).toEqual({ kind: 'failed', code: 'MODEL_RESPONSE_INVALID' })
  })

  it('decline_request declines, and wins over request_input', async () => {
    expect(await outcome(message('tool_use', use('decline_request', { reason: 'no' })))).toEqual({ kind: 'declined', reason: 'no' })
    expect(await outcome(message('tool_use', use('request_input', question), use('decline_request', { reason: 'no' }, 'toolu_2')))).toEqual({ kind: 'declined', reason: 'no' })
  })

  it('has a default reason', async () => {
    expect(await outcome(message('tool_use', use('decline_request', {})))).toEqual({ kind: 'declined', reason: 'The agent declined this request.' })
    expect(await outcome(message('refusal', text('')))).toEqual({ kind: 'declined', reason: 'The model declined this request.' })
  })

  it.each([
    ['an unknown tool', message('tool_use', use('rm_rf', {})), 'MODEL_RESPONSE_INVALID'],
    ['pause_turn', message('pause_turn', text('a')), 'MODEL_RESPONSE_INVALID'],
    ['a full context window', message('model_context_window_exceeded', text('a')), 'OUTPUT_TRUNCATED'],
    ['no text at all', message('end_turn'), 'MODEL_RESPONSE_INVALID'],
    ['only thinking', message('end_turn', thought()), 'MODEL_RESPONSE_INVALID'],
  ])('%s fails the step in one request', async (_label, script, code) => {
    expect(await outcome(script)).toEqual({ kind: 'failed', code })
    expect(fake.calls()).toHaveLength(1)
  })
})

describe('continuation', () => {
  const goOn = { type: 'text', text: 'Continue exactly where you stopped.' }

  it('sends the response back unchanged and asks to continue', async () => {
    fake.script(message('max_tokens', thought(), text('one ')), say('two'))
    const { result, text: streamed } = await run()
    expect(result.outcome).toEqual({ kind: 'completed' })
    expect(streamed).toBe('one two')
    expect(body(1).messages).toEqual([...turns, { role: 'assistant', content: [thought(), text('one ')] }, { role: 'user', content: [goOn] }])
    expect(result.messages.map((entry) => entry.role)).toEqual(['agent', 'user', 'agent'])
    expect(result.calls.map((call) => call.stopReason)).toEqual(['max_tokens', 'end_turn'])
  })

  it('answers a cut-off tool call and does not act on it', async () => {
    fake.script(message('max_tokens', { ...use('request_input', {}), rawJson: '{"question":"Whi' } as FakeBlock), say('done'))
    const { result } = await run()
    expect(result.outcome).toEqual({ kind: 'completed' })
    expect(body(1).messages.at(-1).content).toEqual([
      { type: 'tool_result', tool_use_id: 'toolu_1', content: 'This tool call did not run.', is_error: true },
      goOn,
    ])
  })

  it('leaves out unsigned thinking, repeating the request if nothing is left', async () => {
    fake.script(message('max_tokens', thought('')), say('done'))
    const { result } = await run()
    expect(result.outcome).toEqual({ kind: 'completed' })
    expect(body(1).messages).toEqual(turns)
    expect(result.messages[0]!.content).toEqual([thought('')])
  })

  // "Continue exactly where you stopped." after only thinking is refused by the real API as reasoning extraction.
  const answerNow = { type: 'text', text: 'Your reply was cut off by the output limit. Carry on with the task and give the rest of your answer.' }

  it('asks for the answer, not to continue, when only thinking is sent back', async () => {
    fake.script(message('max_tokens', thought()), say('done'))
    const { result } = await run({ thinking: 'adaptive' })
    expect(body(1).messages.at(-1).content).toEqual([answerNow])
    expect(result.messages[1]).toEqual({ role: 'user', content: [answerNow] })
  })

  it('chooses the words by the response just cut off, not by earlier ones', async () => {
    fake.script(message('max_tokens', text('one ')), message('max_tokens', thought()), say('two'))
    await run({ thinking: 'adaptive' })
    expect(body(1).messages.at(-1).content).toEqual([goOn])
    expect(body(2).messages.at(-1).content).toEqual([answerNow])
  })

  it('stops after the allowed continuations', async () => {
    fake.script(message('max_tokens', text('a')), message('max_tokens', text('b')), message('max_tokens', text('c')))
    expect((await run()).result.outcome).toEqual({ kind: 'failed', code: 'OUTPUT_TRUNCATED' })
    expect(fake.calls()).toHaveLength(3)
  })
})

describe('errors', () => {
  const failed = (code: string) => ({ kind: 'failed', code })
  const error = (status: number, message?: string): Script => ({ kind: 'error', status, type: 'some_error', message })

  it.each([
    [400, 'MODEL_REQUEST_INVALID', 1],
    [404, 'MODEL_REQUEST_INVALID', 1],
    [401, 'MODEL_AUTH_FAILED', 1],
    [403, 'MODEL_AUTH_FAILED', 1],
    [429, 'MODEL_UNAVAILABLE', 3],
    [500, 'MODEL_UNAVAILABLE', 3],
    [529, 'MODEL_UNAVAILABLE', 3],
  ])('%i is %s after %i attempts', async (status, code, attempts) => {
    fake.script(error(status), error(status), error(status))
    const { result } = await run()
    expect(result.outcome).toEqual(failed(code))
    expect(fake.calls()).toHaveLength(attempts)
    expect(result.calls).toEqual([expect.objectContaining({ stopReason: null, requestId: `req_${fake.requests.length}` })])
  })

  it.each([
    ['a cut stream', { kind: 'cut' }, 'MODEL_UNAVAILABLE'],
    ['an unreadable stream', { kind: 'garbage' }, 'MODEL_RESPONSE_INVALID'],
    ['an overloaded stream', { kind: 'stream_error', type: 'overloaded_error' }, 'MODEL_UNAVAILABLE'],
    ['an api_error stream', { kind: 'stream_error', type: 'api_error' }, 'MODEL_UNAVAILABLE'],
    ['a rate limited stream', { kind: 'stream_error', type: 'rate_limit_error' }, 'MODEL_UNAVAILABLE'],
    ['an invalid request in the stream', { kind: 'stream_error', type: 'invalid_request_error' }, 'MODEL_REQUEST_INVALID'],
  ] as const)('%s is %s', async (_label, script, code) => {
    fake.script(script, script, script)
    expect((await run()).result.outcome).toEqual(failed(code))
  })

  it('logs the cause without the endpoint message', async () => {
    fake.script(error(400, 'SECRET-ECHO'))
    await run()
    expect(lines.map((line) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({ level: 'error', code: 'MODEL_REQUEST_INVALID', status: 400, errorType: 'other', requestId: expect.stringMatching(/^req_/) }),
    )
    for (const secret of ['SECRET-ECHO', 'KEY-123', 'USER-TEXT', 'SYSTEM']) expect(lines.join('')).not.toContain(secret)
  })

  it('sends nothing to the target of a redirect', async () => {
    const redirect: Script = { kind: 'redirect', location: `${other.url}/v1/messages` }
    fake.script(redirect, redirect, redirect)
    expect((await run()).result.outcome).toEqual(failed('MODEL_REQUEST_INVALID'))
    expect(other.requests).toHaveLength(0)
  })
})

describe('abort', () => {
  it.each([
    ['waiting for a response', { kind: 'hang' } as Script, []],
    ['mid answer', { kind: 'message', blocks: [text('abcdefghij')], stopReason: 'end_turn', chunkSize: 1, delayMs: 40 } as Script, ['agent']],
  ])('while %s ends at once and keeps what arrived', async (_label, script, roles) => {
    fake.script(script)
    const controller = new AbortController()
    setTimeout(() => controller.abort('cancel'), 200)
    const started = Date.now()
    const { result } = await run({}, controller.signal)
    expect(result.outcome).toEqual({ kind: 'aborted' })
    expect(Date.now() - started).toBeLessThan(1200)
    expect(result.messages.map((entry) => entry.role)).toEqual(roles)
    expect(result.calls).toEqual([expect.objectContaining({ stopReason: null })])
  })
})

describe('v1 plug-ins', () => {
  it('has no token source', async () => {
    expect(await noTokens.token()).toBeNull()
  })
})

describe('a cut-off response that ends in thinking', () => {
  const types = (index: number) => body(index).messages.map((m: any) => [m.role, m.content.map((b: any) => b.type)])

  it('is sent back unchanged to an endpoint that takes it', async () => {
    fake.script(message('max_tokens', text('a '), thought()), say('b'))
    const { result } = await run({ thinking: 'adaptive' })
    expect(result.outcome).toEqual({ kind: 'completed' })
    expect(types(1)[1]).toEqual(['assistant', ['text', 'thinking']])
    expect(fake.calls()).toHaveLength(2)
  })

  it('is retried without that thinking when the endpoint refuses it', async () => {
    fake.refuseTrailingThinking()
    fake.script(message('max_tokens', text('a '), thought()), say('refused'), say('b'))
    const { result, text: streamed } = await run({ thinking: 'adaptive' })
    expect(result.outcome).toEqual({ kind: 'completed' })
    expect(types(2)[1]).toEqual(['assistant', ['text']])
    expect(fake.calls()).toHaveLength(3)
    expect(result.calls.map((call) => call.stopReason)).toEqual(['max_tokens', null, 'end_turn'])
    expect(streamed.startsWith('a ')).toBe(true)
    expect(lines.join('')).toContain('retrying without the trailing thinking')
  })

  it('drops the whole turn and its continue message when nothing else is left', async () => {
    fake.refuseTrailingThinking()
    fake.script(message('max_tokens', thought()), say('refused'), say('b'))
    const { result } = await run({ thinking: 'adaptive' })
    expect(result.outcome).toEqual({ kind: 'completed' })
    expect(types(2)).toEqual([['user', ['text']]])
    expect(result.messages.map((entry) => entry.role)).toEqual(['agent', 'agent'])
  })

  it('fails as an invalid request when the retry is refused too', async () => {
    const refusal: Script = { kind: 'error', status: 400, type: 'invalid_request_error' }
    fake.script(message('max_tokens', text('a '), thought()), refusal, refusal)
    const { result } = await run({ thinking: 'adaptive' })
    expect(result.outcome).toEqual({ kind: 'failed', code: 'MODEL_REQUEST_INVALID' })
    expect(fake.calls()).toHaveLength(3)
  })

  it('does not retry a refused request that has no trailing thinking', async () => {
    fake.script(message('max_tokens', thought(), text('a')), { kind: 'error', status: 400, type: 'invalid_request_error' })
    await run({ thinking: 'adaptive' })
    expect(fake.calls()).toHaveLength(2)
  })
})

describe('values the endpoint chooses never carry text into the logs', () => {
  const logged = () => lines.join('')

  it('error type', async () => {
    fake.script({ kind: 'error', status: 400, type: 'LEAK KEY-123' })
    await run()
    expect(logged()).not.toContain('LEAK')
    expect(logged()).toContain('"errorType":"other"')
  })

  it('keeps a known error type', async () => {
    fake.script({ kind: 'error', status: 400, type: 'invalid_request_error' })
    await run()
    expect(logged()).toContain('"errorType":"invalid_request_error"')
  })

  it('stop reason', async () => {
    fake.script(message('LEAK KEY-123', text('a')))
    await run()
    expect(logged()).not.toContain('LEAK')
    expect(logged()).toContain('"stopReason":"other"')
  })

  it.each([
    ['holding the key', 'req_KEY-123'],
    ['with other characters', 'LEAK a prompt'],
    ['far too long', `LEAK${'x'.repeat(300)}`],
  ])('request id %s', async (_label, value) => {
    fake.sendRequestId(value)
    fake.script({ kind: 'error', status: 400, type: 'invalid_request_error' }, message('refused_by_nobody', text('a')))
    await run()
    await run()
    expect(logged()).not.toContain('KEY-123')
    expect(logged()).not.toContain('LEAK')
  })
})

describe('a refusal', () => {
  const refusal = (category: string | null): Script => ({
    kind: 'message', blocks: [], stopReason: 'refusal', stopDetails: { type: 'refusal', category, explanation: 'LEAK explanation' },
  })

  it.each(['cyber', 'bio', 'frontier_llm', 'reasoning_extraction', 'general_harms'])('logs the category %s, and not the explanation', async (category) => {
    fake.script(refusal(category))
    const { result } = await run()
    expect(result.outcome).toEqual({ kind: 'declined', reason: 'The model declined this request.' })
    expect(lines.join('')).toContain(`"category":"${category}"`)
    expect(lines.join('')).not.toContain('LEAK')
  })

  it('logs an unknown category as other', async () => {
    fake.script(refusal('LEAK KEY-123'))
    await run()
    expect(lines.join('')).toContain('"category":"other"')
    expect(lines.join('')).not.toContain('LEAK')
  })

  it('without a category is still logged', async () => {
    fake.script(refusal(null))
    await run()
    expect(lines.join('')).toContain('the model refused')
    expect(lines.join('')).not.toContain('"category"')
  })

  it('says whether it answered a continuation', async () => {
    fake.script(message('max_tokens', text('a ')), refusal('cyber'))
    await run()
    expect(lines.join('')).toContain('"continuations":1')
  })
})

describe('a block with fields of the wrong type', () => {
  it.each([
    ['text that is a number', { type: 'text', text: 5 }, 'end_turn'],
    ['text that is null', { type: 'text', text: null }, 'end_turn'],
    ['text that is missing, cut off', { type: 'text' }, 'max_tokens'],
    ['thinking without text', { type: 'thinking', signature: 's' }, 'max_tokens'],
    ['redacted thinking without data', { type: 'redacted_thinking' }, 'max_tokens'],
    ['a tool call without a name', { type: 'tool_use', id: 't1', input: {} }, 'max_tokens'],
  ])('is an invalid response: %s', async (_label, block, stopReason) => {
    fake.script(raw(block, stopReason))
    const { result } = await run()
    expect(result.outcome).toEqual({ kind: 'failed', code: 'MODEL_RESPONSE_INVALID' })
    expect(fake.calls()).toHaveLength(1)
  })
})
