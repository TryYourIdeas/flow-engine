import { afterEach, describe, expect, it, vi } from 'vitest'
import { captureConsole, createLogger } from '../src/log.js'

function recorder(debug = false) {
  const lines: string[] = []
  const log = createLogger({ agentId: 'a' }, debug, (line) => lines.push(line))
  return { log, entries: () => lines.map((line) => JSON.parse(line)) }
}

describe('createLogger', () => {
  it('writes one JSON object per line with the base fields', () => {
    const { log, entries } = recorder()
    log.info('hello', { n: 1 })
    expect(entries()).toEqual([{ time: expect.any(String), level: 'info', msg: 'hello', agentId: 'a', n: 1 }])
  })

  it('adds child fields', () => {
    const { log, entries } = recorder()
    log.child({ taskId: 't' }).warn('w')
    expect(entries()[0]).toMatchObject({ level: 'warn', agentId: 'a', taskId: 't' })
  })

  it('writes debug lines only when debugging', () => {
    const quiet = recorder(false)
    quiet.log.debug('d')
    expect(quiet.entries()).toEqual([])
    const loud = recorder(true)
    loud.log.debug('d')
    expect(loud.entries()).toHaveLength(1)
  })
})

describe('captureConsole', () => {
  const original = { ...console }
  afterEach(() => {
    Object.assign(console, original)
    vi.restoreAllMocks()
  })

  it('turns console calls into log lines without stacks or objects', () => {
    const { log, entries } = recorder()
    captureConsole(log)
    console.error('x', new Error('boom'), { content: 'private' })
    expect(entries()).toEqual([
      { time: expect.any(String), level: 'error', msg: 'x', agentId: 'a', error: { name: 'Error', message: 'boom' } },
    ])
  })
})
