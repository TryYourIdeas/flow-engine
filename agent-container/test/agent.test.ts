import { once } from 'node:events'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAgent } from '../src/agent.js'
import type { Config } from '../src/config.js'
import { createLogger } from '../src/log.js'
import { rpc, textMessage } from './support/a2a.js'

const config: Config = {
  agentId: 'a-v1-0-0', agentVersion: '1.0.0', tenantId: 't', description: 'd', systemPromptFile: '/p', runSecret: 's'.repeat(32),
  apiKey: 'KEY', baseUrl: 'https://127.0.0.1:1', model: 'm', maxTokens: 100, thinking: null, thinkingBudget: null, effort: null,
  maxContinuations: 2, port: 0, publicBaseUrl: 'http://agent:8080', maxInputBytes: 10_000, idleTimeoutSec: 60, maxRunSec: 60, debug: false,
}

let server: Server | undefined
afterEach(() => {
  server?.closeAllConnections()
  server?.close()
})

describe('the assembled agent, once told to stop', () => {
  it('is not ready, refuses a message and exits 0', async () => {
    const exit = vi.fn()
    const agent = createAgent(config, { context: {}, log: createLogger({}, false, () => {}), exit })
    // Served here, not by the agent, so that it stays reachable after the shutdown.
    server = agent.app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    await agent.shutdown('SIGTERM')

    const ready = await fetch(`${base}/readyz`)
    expect([ready.status, await ready.json()]).toEqual([503, { code: 'AGENT_SHUTDOWN' }])
    const reply: any = await (await rpc(base, 'SendMessage', textMessage('hi'), { secret: config.runSecret })).json()
    expect(reply.error.code).toBe(-32004)
    expect(exit).toHaveBeenCalledWith(0)
  })
})
