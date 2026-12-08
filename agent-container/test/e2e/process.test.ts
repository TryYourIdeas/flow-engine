import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { rpc, sseEvents, textMessage } from '../support/a2a.js'
import { API_KEY, startAgent, type AgentProcess } from '../support/agent-process.js'
import { makeTestCerts } from '../support/certs.js'
import { startFake, type Fake } from '../support/fake-anthropic.js'

const certs = makeTestCerts()
let fake: Fake
let agent: AgentProcess | undefined
beforeAll(async () => void (fake = await startFake(certs)))
afterAll(() => fake.close())
beforeEach(() => fake.reset())
afterEach(async () => {
  await agent?.stop('SIGKILL')
  agent = undefined
})
const start = async (env: Record<string, string | undefined> = {}) => (agent = await startAgent(fake.url, certs.caPath, env))

describe('startup', () => {
  it.each([
    ['AGENT_ID', undefined],
    ['ANTHROPIC_BASE_URL', ''],
    ['ANTHROPIC_BASE_URL', 'http://x'],
    ['ANTHROPIC_API_KEY_FILE', '/nowhere/file'],
  ])('exits 78 for %s=%s and shows no value', async (name, value) => {
    const process = await start({ [name]: value })
    expect(await process.exited).toBe(78)
    expect(process.logs()).toContain(name)
    for (const hidden of [API_KEY, 'PROMPT-MARKER', process.secret, '/nowhere/file']) expect(process.logs()).not.toContain(hidden)
  })

  it('logs the endpoint as a host name only', async () => {
    const { logs } = await start({ ANTHROPIC_BASE_URL: `${fake.url}/PATH-MARKER` })
    expect(logs()).toContain('"endpoint":"127.0.0.1"')
    expect(logs()).not.toContain('PATH-MARKER')
  })

  it('exits 0 when no task arrives', async () => {
    const process = await start({ AGENT_IDLE_TIMEOUT_SEC: '1' })
    expect(await process.exited).toBe(0)
  })

  it('ignores proxy and other Anthropic variables', async () => {
    const { base, secret } = await start({ HTTPS_PROXY: 'http://127.0.0.1:1', https_proxy: 'http://127.0.0.1:1', ANTHROPIC_AUTH_TOKEN: 'x', ANTHROPIC_CUSTOM_HEADERS: 'x-extra: 1' })
    const response: any = await (await rpc(base, 'SendMessage', textMessage('hi'), { secret })).json()
    expect(response.result.task.status.state).toBe('TASK_STATE_COMPLETED')
    const [call] = fake.calls()
    expect(call!.headers['x-api-key']).toBe(API_KEY)
    expect(call!.headers.authorization).toBeUndefined()
    expect(call!.headers['x-extra']).toBeUndefined()
  })
})

describe('after a task', () => {
  it('exits 0 once idle', async () => {
    const process = await start({ AGENT_IDLE_TIMEOUT_SEC: '1' })
    await (await rpc(process.base, 'SendMessage', textMessage('hi'), { secret: process.secret })).json()
    expect(await process.exited).toBe(0)
    expect(process.logs()).toContain('"taskId"')
  })
})

describe('SIGTERM', () => {
  it('ends the running task, delivers it on the open stream and exits 0', async () => {
    fake.script({ kind: 'message', blocks: [{ type: 'text', text: 'x'.repeat(100) }], stopReason: 'end_turn', chunkSize: 1, delayMs: 100 })
    const process = await start()
    const response = await rpc(process.base, 'SendStreamingMessage', textMessage('hi'), { secret: process.secret })
    const events: any[] = []
    const stream = sseEvents(response)
    events.push((await stream.next()).value)
    await expect.poll(() => fake.calls().length).toBe(1)
    const exit = process.stop('SIGTERM')
    for await (const event of stream) events.push(event)

    expect(events.some((event) => event.artifactUpdate?.artifact.artifactId === 'transcript')).toBe(true)
    expect(events.at(-1).statusUpdate.status.state).toBe('TASK_STATE_FAILED')
    expect(events.at(-1).statusUpdate.status.message.metadata['tryyourideas.com/error']).toEqual({ code: 'AGENT_SHUTDOWN', retryable: true })
    expect(await exit).toBe(0)
  })

  it('exits 0 at once when idle', async () => {
    const process = await start()
    const started = Date.now()
    expect(await process.stop('SIGTERM')).toBe(0)
    expect(Date.now() - started).toBeLessThan(3000)
  })
})
