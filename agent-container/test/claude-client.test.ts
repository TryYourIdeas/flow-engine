import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createClient, probeModel } from '../src/claude/client.js'
import { scrubEnv } from '../src/config.js'
import { createLogger } from '../src/log.js'
import { makeTestCerts } from './support/certs.js'
import { startFake, type Fake } from './support/fake-anthropic.js'
import { trustingFetch } from './support/fetch.js'

const certs = makeTestCerts()
let fake: Fake
beforeAll(async () => void (fake = await startFake(certs)))
afterAll(() => fake.close())
beforeEach(() => {
  fake.requests.length = 0
})
afterEach(() => vi.unstubAllEnvs())

const lines: string[] = []
const log = createLogger({}, true, (line) => lines.push(line))
const client = () => createClient({ apiKey: 'KEY-123', baseUrl: fake.url }, { fetch: trustingFetch(certs.caPath) })

describe('createClient', () => {
  it('sends the configured key and nothing from the environment', async () => {
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'ENV-TOKEN')
    vi.stubEnv('ANTHROPIC_CUSTOM_HEADERS', 'x-extra: 1')
    scrubEnv(process.env)
    await client().messages.stream({ model: 'm', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }).finalMessage()
    const [request] = fake.requests
    expect(request!.headers['x-api-key']).toBe('KEY-123')
    expect(request!.headers.authorization).toBeUndefined()
    expect(request!.headers['x-extra']).toBeUndefined()
  })
})

describe('probeModel', () => {
  const probe = (timeoutMs?: number) => probeModel(client(), 'claude-x', log, timeoutMs)

  it('reports the output limit', async () => {
    fake.model({ status: 200, maxTokens: 8000 })
    expect(await probe()).toEqual({ state: 'ready', maxOutputTokens: 8000 })
    expect(fake.requests[0]!.path).toContain('/v1/models/claude-x')
  })

  it('is ready without a limit when none is reported', async () => {
    fake.model({ status: 200, maxTokens: null })
    expect(await probe()).toEqual({ state: 'ready', maxOutputTokens: null })
  })

  it('is not ready on 401', async () => {
    fake.model({ status: 401 })
    expect(await probe()).toEqual({ state: 'auth_failed', maxOutputTokens: null })
  })

  it.each([403, 404, 500])('is ready on %i, with a warning and one attempt', async (status) => {
    lines.length = 0
    fake.model({ status })
    expect(await probe()).toEqual({ state: 'ready', maxOutputTokens: null })
    expect(fake.requests).toHaveLength(1)
    expect(lines.map((line) => JSON.parse(line))).toContainEqual(expect.objectContaining({ level: 'warn', status }))
    expect(lines.join('')).not.toContain('KEY-123')
  })

  it('gives up on a slow answer and is ready', async () => {
    fake.model({ status: 200, maxTokens: 8000, delayMs: 3000 })
    const started = Date.now()
    expect(await probe(100)).toEqual({ state: 'ready', maxOutputTokens: null })
    expect(Date.now() - started).toBeLessThan(1000)
  })
})
