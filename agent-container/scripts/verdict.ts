import type { StepResult } from '../src/types.js'

export type Verdict = { verdict: 'PASS' | 'FAIL' | 'INCONCLUSIVE'; detail: string }

/** PASS means a request that held a cut-off response was answered. A repeat without it proves nothing. */
export function verdict({ outcome, messages, calls }: StepResult): Verdict {
  const failure = outcome.kind === 'failed' && outcome.code !== 'OUTPUT_TRUNCATED' ? outcome.code : null
  // The first user entry is the turn that sends a cut response back; each entry before it is one call.
  const turn = messages.findIndex((entry) => entry.role === 'user')
  if (turn < 0) {
    return failure ? { verdict: 'FAIL', detail: failure } : { verdict: 'INCONCLUSIVE', detail: 'no cut-off response was sent back' }
  }
  const sent = `sent back: ${messages[turn - 1]!.content.map((block) => block.type).join(', ')}`
  if (!calls[turn]?.stopReason) return { verdict: 'FAIL', detail: `${failure ?? 'no answer'}; ${sent}` }
  return { verdict: 'PASS', detail: sent }
}
