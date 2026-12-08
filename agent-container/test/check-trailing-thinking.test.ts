import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { checkTrailingThinking } from '../scripts/trailing-thinking.js'
import { createClient } from '../src/claude/client.js'
import { makeTestCerts } from './support/certs.js'
import { say, startFake, type Fake, type Script } from './support/fake-anthropic.js'
import { trustingFetch } from './support/fetch.js'

const certs = makeTestCerts()
let fake: Fake
beforeAll(async () => void (fake = await startFake(certs)))
afterAll(() => fake.close())
beforeEach(() => fake.reset())

const thought: Script = {
  kind: 'message',
  blocks: [{ type: 'thinking', thinking: 't', signature: 's' }, { type: 'text', text: 'answer' }],
  stopReason: 'end_turn',
}
const check = () => checkTrailingThinking(createClient({ apiKey: 'k', baseUrl: fake.url }, { fetch: trustingFetch(certs.caPath) }), 'm', { type: 'adaptive' })

describe('the trailing-thinking check', () => {
  it('sends the thought back as the last block and reports that it was taken', async () => {
    fake.script(thought, say('more'))
    expect((await check()).verdict).toBe('ACCEPTED')
    expect(fake.calls()[1]!.body.messages[1]).toEqual({ role: 'assistant', content: [{ type: 'thinking', thinking: 't', signature: 's' }] })
  })

  it('reports a refusal with the reason', async () => {
    fake.refuseTrailingThinking()
    fake.script(thought, say('more'))
    expect(await check()).toMatchObject({ verdict: 'REJECTED', detail: expect.stringContaining('ends in thinking') })
  })

  it('is inconclusive when the model did not think', async () => {
    fake.script(say('no thought'))
    expect((await check()).verdict).toBe('INCONCLUSIVE')
    expect(fake.calls()).toHaveLength(1)
  })
})
