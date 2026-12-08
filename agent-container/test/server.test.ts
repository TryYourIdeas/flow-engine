import { once } from 'node:events'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { AgentCard } from '@a2a-js/sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildCard } from '../src/card.js'
import type { Config } from '../src/config.js'
import { StepExecutor } from '../src/executor.js'
import { OneTaskHandler } from '../src/handler.js'
import { Lifecycle } from '../src/lifecycle.js'
import { createLogger } from '../src/log.js'
import { createApp } from '../src/server.js'
import { controlTools } from '../src/tools.js'
import type { ModelProvider, Outcome, StepResult } from '../src/types.js'
import { artifactText, collect, rpc, sseEvents, textMessage } from './support/a2a.js'

const SECRET = 'r'.repeat(40)
const config: Config = {
  agentId: 'reconciler-v1-2-0', agentVersion: '1.2.0', tenantId: 'acme', description: 'Reconciles invoices', systemPromptFile: '/p',
  runSecret: SECRET, apiKey: 'KEY-123', baseUrl: 'https://gw.example.com', model: 'claude-secret-model', maxTokens: 100, thinking: null,
  thinkingBudget: null, effort: null, maxContinuations: 2, port: 8080, publicBaseUrl: 'http://agent:8080', maxInputBytes: 500_000,
  idleTimeoutSec: 60, maxRunSec: 60, debug: false,
}
const done = (outcome: Outcome = { kind: 'completed' }): StepResult => ({ outcome, messages: [], calls: [], tools: [] })
type Run = ModelProvider['run']
const answer: Run = async ({ onText }) => {
  onText('answer')
  return done()
}
/** Says "part one", waits to be released or aborted, then says " part two". */
function gated() {
  const gate = Promise.withResolvers<void>()
  const run: Run = async ({ onText, signal }) => {
    onText('part one')
    const aborted = await Promise.race([gate.promise.then(() => false), once(signal, 'abort').then(() => true)])
    if (aborted) return done({ kind: 'aborted' })
    onText(' part two')
    return done()
  }
  return { run, release: () => gate.resolve() }
}

let server: Server | undefined
afterEach(() => {
  server?.closeAllConnections()
  server?.close()
  vi.useRealTimers()
})

async function start(run: Run = answer) {
  const spy = vi.fn<Run>(run)
  const lines: string[] = []
  const log = createLogger({}, true, (line) => void lines.push(line))
  const lifecycle = new Lifecycle({ idleTimeoutMs: 60_000, exit: () => {} })
  const executor = new StepExecutor({
    provider: { settings: () => ({ provider: 'anthropic', model: 'm', thinking: null, thinkingBudget: null, effort: null, maxTokens: 1 }), probe: async () => 'ready', run: spy },
    tools: controlTools,
    prompts: { load: async () => 'PROMPT-TEXT' },
    log,
    maxRunMs: 60_000,
    replayThinking: false,
    onStart: () => lifecycle.taskStarted(),
    onEnd: () => lifecycle.taskEnded(),
  })
  const card = buildCard(config)
  const handler = new OneTaskHandler(card, executor, { maxInputBytes: config.maxInputBytes, isStopping: () => lifecycle.isStopping(), log })
  server = createApp({ config, handler, card, lifecycle, log }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const call = (method: string, params: unknown) => rpc(base, method, params, { secret: SECRET })
  const json = async (method: string, params: unknown) => (await call(method, params)).json() as Promise<any>
  return { base, call, json, run: spy, lifecycle, lines }
}

describe('the run secret', () => {
  it.each([
    ['no header', {}],
    ['a wrong secret', { secret: 'w'.repeat(40) }],
    ['no Bearer', { authorization: SECRET }],
  ])('refuses a call with %s', async (_label, options) => {
    const { base, run } = await start()
    const response = await rpc(base, 'SendMessage', textMessage('x'), options)
    expect(response.status).toBe(401)
    expect(await response.text()).toBe('')
    expect(run).not.toHaveBeenCalled()
  })

  it('is not needed for the card and health checks', async () => {
    const { base, lifecycle } = await start()
    lifecycle.probed('ready')
    for (const path of ['/.well-known/agent-card.json', '/healthz', '/readyz']) {
      expect((await fetch(base + path)).status).toBe(200)
    }
  })
})

describe('the card', () => {
  it('is exactly this', async () => {
    const { base } = await start()
    const text = await (await fetch(`${base}/.well-known/agent-card.json`)).text()
    expect(JSON.parse(text)).toEqual({
      name: 'reconciler-v1-2-0',
      description: 'Reconciles invoices',
      supportedInterfaces: [{ url: 'http://agent:8080/a2a', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
      version: '1.2.0',
      capabilities: { streaming: true, pushNotifications: false },
      securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: 'Bearer' } } },
      securityRequirements: [{ schemes: { bearer: {} } }],
      defaultInputModes: ['text/plain', 'application/json'],
      defaultOutputModes: ['text/plain', 'application/json'],
      skills: [{ id: 'run_agent_step', name: 'Run agent step', description: 'Reconciles invoices', tags: ['tenant:acme'] }],
    })
    for (const hidden of ['PROMPT-TEXT', 'gw.example.com', 'claude-secret-model', 'KEY-123', SECRET]) expect(text).not.toContain(hidden)
    expect(AgentCard.toJSON(buildCard(config))).toEqual(JSON.parse(text))
  })
})

describe('protocol', () => {
  it.each([null, '0.3', '2.0'])('refuses A2A-Version %s', async (version) => {
    const { base } = await start()
    const response: any = await (await rpc(base, 'SendMessage', textMessage('x'), { secret: SECRET, version })).json()
    expect(response.error.code).toBe(-32009)
  })

  it('completes with SendMessage', async () => {
    const { json } = await start()
    const { result } = await json('SendMessage', textMessage('x'))
    expect(result.task.status.state).toBe('TASK_STATE_COMPLETED')
    expect(artifactText(result.task)).toBe('answer')
  })

  it('completes with SendStreamingMessage, in order', async () => {
    const { call } = await start()
    const events = await collect(await call('SendStreamingMessage', textMessage('x')))
    expect(events.map((event) => event.task?.status.state ?? event.statusUpdate?.status.state ?? event.artifactUpdate.artifact.artifactId)).toEqual([
      'TASK_STATE_SUBMITTED', 'TASK_STATE_WORKING', 'result', 'transcript', 'TASK_STATE_COMPLETED',
    ])
  })

  it('returns from SendMessage when input is needed', async () => {
    const { json } = await start(async () => done({ kind: 'needs_input', question: 'q' }))
    expect((await json('SendMessage', textMessage('x'))).result.task.status.state).toBe('TASK_STATE_INPUT_REQUIRED')
  })

  it.each(['ListTasks', 'SubscribeToTask', 'CreateTaskPushNotificationConfig', 'GetExtendedAgentCard'])('does not support %s', async (method) => {
    const { call } = await start()
    const body = await (await call(method, { id: 'x', taskId: 'x', url: 'https://x' })).text()
    expect(body).toMatch(/-3200[34]|-32007/)
  })
})

describe('one task per container', () => {
  const refused = (response: any) => expect(response.error.code).toBe(-32004)

  it.each([
    ['completion', answer],
    ['a request for input', (async () => done({ kind: 'needs_input', question: 'q' })) as Run],
  ])('refuses a second message after %s, with or without the task id', async (_label, run) => {
    const server = await start(run)
    const id = (await server.json('SendMessage', textMessage('x'))).result.task.id
    refused(await server.json('SendMessage', textMessage('y', { taskId: id })))
    refused(await server.json('SendMessage', textMessage('y')))
    refused(await server.json('SendStreamingMessage', textMessage('y', { taskId: id })))
    expect(server.run).toHaveBeenCalledTimes(1)
  })

  it('refuses a second message while running', async () => {
    const gate = gated()
    const server = await start(gate.run)
    const first = server.json('SendMessage', textMessage('x'))
    await vi.waitFor(() => expect(server.run).toHaveBeenCalled())
    refused(await server.json('SendMessage', textMessage('y')))
    gate.release()
    expect((await first).result.task.status.state).toBe('TASK_STATE_COMPLETED')
  })

  it.each([
    ['SendMessage', 'SendMessage'],
    ['SendMessage', 'SendStreamingMessage'],
    ['SendStreamingMessage', 'SendStreamingMessage'],
  ])('lets exactly one of two simultaneous messages through (%s, %s)', async (a, b) => {
    const server = await start()
    const bodies = await Promise.all([a, b].map(async (method) => (await server.call(method, textMessage('x'))).text()))
    expect(bodies.filter((body) => body.includes('"code":-32004'))).toHaveLength(1)
    expect(bodies.filter((body) => body.includes('TASK_STATE_COMPLETED'))).toHaveLength(1)
    expect(server.run).toHaveBeenCalledTimes(1)
  })

  it('does not use up the slot on a refused message', async () => {
    const { json } = await start()
    expect((await json('SendMessage', textMessage('  '))).error.code).toBe(-32602)
    expect((await json('SendStreamingMessage', textMessage(' '))).error.code).toBe(-32602)
    expect((await json('SendMessage', { message: { role: 'ROLE_USER', messageId: 'r', parts: [{ raw: 'aGk=' }] } })).error.code).toBe(-32005)
    expect((await json('SendMessage', {})).error.code).toBe(-32602)
    expect((await json('SendMessage', textMessage('x'))).result.task.status.state).toBe('TASK_STATE_COMPLETED')
  })

  it.each(['SendMessage', 'SendStreamingMessage'])('logs why a %s was refused, without its content', async (method) => {
    const { call, lines } = await start()
    await (await call(method, textMessage('PRIVATE-TEXT', { metadata: { 'tryyourideas.com/history': 'PRIVATE-HISTORY' } }))).text()
    const refusals = lines.map((line) => JSON.parse(line)).filter((line) => line.msg === 'message refused')
    expect(refusals).toHaveLength(1)
    expect(refusals[0]).toMatchObject({ level: 'warn', errorName: 'RequestMalformedError', reason: 'history is not in the expected form' })
    expect(lines.join('')).not.toContain('PRIVATE')
  })

  it('refuses a message once stopping', async () => {
    const server = await start()
    server.lifecycle.stopping()
    refused(await server.json('SendMessage', textMessage('x')))
  })
})

describe('size limits', () => {
  it('accepts a message over 100 KB', async () => {
    const { json } = await start()
    expect((await json('SendMessage', textMessage('x'.repeat(300_000)))).result.task.status.state).toBe('TASK_STATE_COMPLETED')
  })

  it('refuses a message over MAX_INPUT_BYTES before a task starts', async () => {
    const { json, run } = await start()
    expect((await json('SendMessage', textMessage('x'.repeat(510_000)))).error.code).toBe(-32602)
    expect(run).not.toHaveBeenCalled()
  })

  it('accepts a message just under the limit', async () => {
    const { json } = await start()
    expect((await json('SendMessage', textMessage('x'.repeat(499_850)))).result.task.status.state).toBe('TASK_STATE_COMPLETED')
  })

  it('answers an oversized or unreadable request with JSON', async () => {
    const { base } = await start()
    const big = await rpc(base, 'SendMessage', {}, { secret: SECRET, raw: 'x'.repeat(700_000) })
    expect(big.status).toBe(413)
    expect(((await big.json()) as any).error.code).toBe(-32600)
    const bad = await rpc(base, 'SendMessage', {}, { secret: SECRET, raw: '{PRIVATE' })
    expect(bad.status).toBe(400)
    const body = await bad.text()
    expect(body).toContain('-32700')
    expect(body).not.toContain('PRIVATE')
  })
})

describe('after the stream', () => {
  it('keeps the task running when the stream is dropped', async () => {
    const gate = gated()
    const server = await start(gate.run)
    const abort = new AbortController()
    const response = await rpc(server.base, 'SendStreamingMessage', textMessage('x'), { secret: SECRET, signal: abort.signal })
    const { value } = await sseEvents(response).next()
    abort.abort()
    gate.release()
    await vi.waitFor(async () => {
      const { result } = await server.json('GetTask', { id: value.task.id })
      expect(result.status.state).toBe('TASK_STATE_COMPLETED')
      expect(artifactText(result)).toBe('part one part two')
    })
  })

  it('cancels a running task', async () => {
    const server = await start(gated().run)
    const response = await server.call('SendStreamingMessage', textMessage('x'))
    const events = sseEvents(response)
    const id = (await events.next()).value.task.id
    expect((await server.json('CancelTask', { id })).result.status.state).toBe('TASK_STATE_CANCELED')
  })

  it('cancels a task waiting for input', async () => {
    const server = await start(async () => done({ kind: 'needs_input', question: 'q' }))
    const id = (await server.json('SendMessage', textMessage('x'))).result.task.id
    expect((await server.json('CancelTask', { id })).result.status.state).toBe('TASK_STATE_CANCELED')
  })
})

describe('readiness', () => {
  it('follows the lifecycle', async () => {
    const { base, lifecycle } = await start()
    const ready = async () => {
      const response = await fetch(`${base}/readyz`)
      return [response.status, response.status === 503 ? ((await response.json()) as any).code : undefined]
    }
    expect(await ready()).toEqual([503, 'STARTING'])
    lifecycle.probed('ready')
    expect(await ready()).toEqual([200, undefined])
    lifecycle.authFailed()
    expect(await ready()).toEqual([503, 'MODEL_AUTH_FAILED'])
    lifecycle.stopping()
    expect(await ready()).toEqual([503, 'AGENT_SHUTDOWN'])
  })
})

describe('Lifecycle idle exit', () => {
  it('exits when idle, never while a task runs', () => {
    vi.useFakeTimers()
    const exit = vi.fn()
    const idle = new Lifecycle({ idleTimeoutMs: 1000, exit })
    vi.advanceTimersByTime(1000)
    expect(exit).toHaveBeenCalledTimes(1)

    const busy = vi.fn()
    const lifecycle = new Lifecycle({ idleTimeoutMs: 1000, exit: busy })
    lifecycle.taskStarted()
    vi.advanceTimersByTime(5000)
    expect(busy).not.toHaveBeenCalled()
    lifecycle.taskEnded()
    vi.advanceTimersByTime(999)
    expect(busy).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(busy).toHaveBeenCalledTimes(1)
  })
})
