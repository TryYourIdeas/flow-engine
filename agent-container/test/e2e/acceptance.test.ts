// The "done when" list of the design, against the built program and a fake endpoint.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { PREAMBLE } from '../../src/prompt.js'
import { artifactText, rpc, textMessage } from '../support/a2a.js'
import { API_KEY, PROMPT, startAgent, type AgentProcess } from '../support/agent-process.js'
import { makeTestCerts } from '../support/certs.js'
import { say, startFake, type Fake, type FakeBlock, type Script } from '../support/fake-anthropic.js'

const certs = makeTestCerts()
let fake: Fake
let other: Fake
let agents: AgentProcess[] = []
const everyAgent: AgentProcess[] = []
beforeAll(async () => {
  fake = await startFake(certs)
  other = await startFake(certs)
})
afterAll(async () => {
  await fake.close()
  await other.close()
})
beforeEach(() => {
  fake.reset()
  other.reset()
  fake.model({ status: 200, maxTokens: null })
})
afterEach(async () => {
  await Promise.all(agents.map((agent) => agent.stop('SIGKILL')))
  agents = []
})

async function start(env: Record<string, string> = {}) {
  const agent = await startAgent(fake.url, certs.caPath, { NUXT_ADD_DEBUG_LOGS: 'true', ...env })
  agents.push(agent)
  everyAgent.push(agent)
  return agent
}
async function send(agent: AgentProcess, text = 'MESSAGE-MARKER', extra: Record<string, unknown> = {}) {
  const response: any = await (await rpc(agent.base, 'SendMessage', textMessage(text, extra), { secret: agent.secret })).json()
  return response.result.task
}
const transcript = (task: any) => task.artifacts.find((artifact: any) => artifact.artifactId === 'transcript').parts[0].data
const errorOf = (task: any) => task.status.message.metadata['tryyourideas.com/error']
const text = (value: string): FakeBlock => ({ type: 'text', text: value })
const message = (stopReason: string, ...blocks: FakeBlock[]): Script => ({ kind: 'message', blocks, stopReason })
const thought: FakeBlock = { type: 'thinking', thinking: 'THINKING-MARKER', signature: 'sig' }
const ask: FakeBlock = { type: 'tool_use', id: 'toolu_ask', name: 'request_input', input: { question: 'Which PO?' } }

describe('the request that reaches the endpoint', () => {
  it('has the configured path, model, key and system text', async () => {
    const agent = await start({ ANTHROPIC_BASE_URL: `${fake.url}/gateway` })
    fake.script(say('OUTPUT-MARKER'))
    const task = await send(agent)
    expect(artifactText(task)).toBe('OUTPUT-MARKER')
    const [call] = fake.calls()
    expect(call!.path).toBe('/gateway/v1/messages')
    expect(call!.headers['x-api-key']).toBe(API_KEY)
    expect(call!.body.model).toBe('claude-x')
    expect(call!.body.system).toBe(`${PREAMBLE}\n\n${PROMPT}`)
    expect(PREAMBLE).toContain('<state>')
  })

  it('merges two user turns and keeps both authors', async () => {
    const agent = await start()
    await send(agent, 'second', {
      metadata: {
        'tryyourideas.com/history': [{ role: 'user', name: 'run input', content: [{ type: 'text', text: 'first' }] }],
        'tryyourideas.com/author': 'reviewer',
      },
    })
    expect(fake.calls()[0]!.body.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: '<from name="run input">\nfirst\n</from>' }, { type: 'text', text: '<from name="reviewer">\nsecond\n</from>' }] },
    ])
  })

  it('passes a data part with a history key as data', async () => {
    const agent = await start()
    await (await rpc(agent.base, 'SendMessage', { message: { role: 'ROLE_USER', messageId: 'd', parts: [{ data: { history: ['DATA-MARKER'] } }] } }, { secret: agent.secret })).json()
    expect(fake.calls()[0]!.body.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: '<data>\n{"history":["DATA-MARKER"]}\n</data>' }] }])
  })

  it('continues a response cut off in a tool call without a request error', async () => {
    const agent = await start()
    fake.script(message('max_tokens', text('a '), ask), say('b'))
    const task = await send(agent)
    expect(task.status.state).toBe('TASK_STATE_COMPLETED')
    expect(artifactText(task)).toBe('a b')
    expect(fake.calls()).toHaveLength(2)
  })
})

describe('continuing in a second container', () => {
  it.each([
    ['does not replay thinking', {} as Record<string, string>, false],
    ['replays thinking with thinking enabled', { ANTHROPIC_THINKING: 'enabled', ANTHROPIC_THINKING_BUDGET_TOKENS: '2048' }, true],
  ])('answers the question and %s', async (_label, env, replayed) => {
    fake.script(message('tool_use', thought, ask))
    const first = await send(await start(env))
    expect(first.status.state).toBe('TASK_STATE_INPUT_REQUIRED')
    expect(transcript(first).messages[0].content.map((block: any) => block.type)).toEqual(['thinking', 'tool_use'])

    fake.script(say('done'))
    const second = await send(await start(env), 'PO-7', {
      metadata: { 'tryyourideas.com/history': [{ role: 'user', content: [{ type: 'text', text: 'start' }] }, ...transcript(first).messages] },
    })
    expect(second.status.state).toBe('TASK_STATE_COMPLETED')
    const sent = fake.calls()[1]!.body.messages
    expect(sent.at(-1).content).toEqual([{ type: 'tool_result', tool_use_id: 'toolu_ask', content: [{ type: 'text', text: 'PO-7' }] }])
    expect(JSON.stringify(sent).includes('THINKING-MARKER')).toBe(replayed)
  })
})

describe('each error code from its cause', () => {
  const server: Script = { kind: 'error', status: 500, type: 'api_error' }
  const cut = message('max_tokens', text('more '))

  it.each([
    ['MODEL_UNAVAILABLE', [server, server, server], {}],
    ['MODEL_AUTH_FAILED', [{ kind: 'error', status: 401, type: 'authentication_error' }], {}],
    ['MODEL_REQUEST_INVALID', [{ kind: 'error', status: 400, type: 'invalid_request_error' }], {}],
    ['MODEL_RESPONSE_INVALID', [{ kind: 'garbage' }], {}],
    ['OUTPUT_TRUNCATED', [cut, cut, cut], {}],
    ['TIME_LIMIT', [{ kind: 'hang' }], { AGENT_MAX_RUN_SEC: '1' }],
  ] as [string, Script[], Record<string, string>][])('%s, with a transcript', async (code, scripts, env) => {
    const agent = await start(env)
    fake.script(...scripts)
    const task = await send(agent)
    expect(task.status.state).toBe('TASK_STATE_FAILED')
    expect(errorOf(task).code).toBe(code)
    expect(transcript(task).calls.length).toBeGreaterThan(0)
    const ready = await fetch(`${agent.base}/readyz`)
    expect(ready.status).toBe(code === 'MODEL_AUTH_FAILED' ? 503 : 200)
  })

  it('a redirect reaches nothing else and is not retryable', async () => {
    const redirect: Script = { kind: 'redirect', location: `${other.url}/v1/messages` }
    const agent = await start()
    fake.script(redirect, redirect, redirect)
    expect(errorOf(await send(agent))).toEqual({ code: 'MODEL_REQUEST_INVALID', retryable: false })
    expect(other.requests).toHaveLength(0)
  })
})

describe('a request the agent will not do', () => {
  const decline: FakeBlock = { type: 'tool_use', id: 'toolu_no', name: 'decline_request', input: { reason: 'Not my task.' } }

  it.each([
    ['the model calls decline_request', message('tool_use', decline), 'Not my task.'],
    ['the model refuses', message('refusal', text('no')), 'The model declined this request.'],
  ])('is rejected over HTTP when %s', async (_label, script, reason) => {
    const agent = await start()
    fake.script(script)
    const task = await send(agent)
    expect(task.status.state).toBe('TASK_STATE_REJECTED')
    expect(task.status.message.parts).toMatchObject([{ text: reason }])
    expect(transcript(task).calls).toHaveLength(1)
  })
})

describe('readiness at startup', () => {
  const ready = async (reply: Parameters<Fake['model']>[0]) => {
    fake.model(reply)
    const agent = await start()
    return (await fetch(`${agent.base}/readyz`)).status
  }

  it('is 503 for a rejected key', async () => {
    expect(await ready({ status: 401 })).toBe(503)
  })

  it.each([
    ['a 403', { status: 403 }],
    ['a 404', { status: 404 }],
    ['a slow answer', { status: 200, delayMs: 10_000 }],
  ])('is 200 for %s', async (_label, reply) => {
    expect(await ready(reply)).toBe(200)
  })

  it('caps max_tokens at the reported limit and keeps the thinking budget below it', async () => {
    fake.model({ status: 200, maxTokens: 8000 })
    const task = await send(await start({ ANTHROPIC_THINKING: 'enabled', ANTHROPIC_THINKING_BUDGET_TOKENS: '10000' }))
    expect(fake.calls()[0]!.body).toMatchObject({ max_tokens: 8000, thinking: { type: 'enabled', budget_tokens: 6976 } })
    expect(transcript(task)).toMatchObject({ maxTokens: 8000, thinkingBudget: 6976 })
  })
})

describe('logs', () => {
  it('never hold a secret, the key, the prompt or content', async () => {
    fake.script(message('end_turn', thought, text('OUTPUT-MARKER')))
    await send(await start())
    const all = everyAgent.map((agent) => agent.logs()).join('')
    expect(all).toContain('"msg":"step finished"')
    expect(all).toContain('"level":"debug"')
    for (const hidden of [API_KEY, 'PROMPT-MARKER', 'MESSAGE-MARKER', 'OUTPUT-MARKER', 'THINKING-MARKER', 'DATA-MARKER', ...everyAgent.map((agent) => agent.secret)]) {
      expect(all).not.toContain(hidden)
    }
  })
})
