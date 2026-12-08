import { describe, expect, it } from 'vitest'
import { verdict } from '../scripts/verdict.js'
import type { Block, CallRecord, Entry, Outcome, StepResult } from '../src/types.js'

const call = (stopReason: string | null): CallRecord => ({ requestId: null, stopReason, usage: null, durationMs: 1 })
const agent = (...content: Block[]): Entry => ({ role: 'agent', content })
const goOn: Entry = { role: 'user', content: [{ type: 'text', text: 'continue' }] }
const text: Block = { type: 'text', text: 'a' }
const unsigned: Block = { type: 'thinking', thinking: 'half', signature: '' }
const result = (outcome: Outcome, messages: Entry[], calls: CallRecord[]): StepResult => ({ outcome, messages, calls, tools: [] })
const completed: Outcome = { kind: 'completed' }

describe('real-API check verdict', () => {
  it('is inconclusive when the cut response was never sent back', () => {
    const repeated = result(completed, [agent(unsigned), agent(text)], [call('max_tokens'), call('end_turn')])
    expect(verdict(repeated).verdict).toBe('INCONCLUSIVE')
    const truncated = result({ kind: 'failed', code: 'OUTPUT_TRUNCATED' }, [agent(unsigned), agent(unsigned)], [call('max_tokens'), call('max_tokens')])
    expect(verdict(truncated).verdict).toBe('INCONCLUSIVE')
  })

  it('passes when the request holding the cut response was answered, and says what it held', () => {
    const run = result(completed, [agent(text), goOn, agent(text)], [call('max_tokens'), call('end_turn')])
    expect(verdict(run)).toEqual({ verdict: 'PASS', detail: 'sent back: text' })
  })

  it('judges the request that held the cut response, after an earlier repeat', () => {
    const run = result(
      { kind: 'failed', code: 'MODEL_REQUEST_INVALID' },
      [agent(unsigned), agent(text), goOn],
      [call('max_tokens'), call('max_tokens'), call(null)],
    )
    expect(verdict(run).verdict).toBe('FAIL')
  })

  it('fails when the first request is refused', () => {
    expect(verdict(result({ kind: 'failed', code: 'MODEL_AUTH_FAILED' }, [], [call(null)])).verdict).toBe('FAIL')
  })
})
