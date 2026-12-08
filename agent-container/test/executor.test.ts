import { Message, TaskState } from '@a2a-js/sdk'
import type { AgentExecutionEvent, ExecutionEventBus, RequestContext } from '@a2a-js/sdk/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StepExecutor } from '../src/executor.js'
import { createLogger } from '../src/log.js'
import { buildSystem } from '../src/prompt.js'
import { controlTools } from '../src/tools.js'
import type { ErrorCode, ModelProvider, ModelSettings, Outcome, StepResult } from '../src/types.js'

const settings: ModelSettings = { provider: 'anthropic', model: 'claude-x', thinking: 'enabled', thinkingBudget: 1111, effort: 'low', maxTokens: 2222 }
const stepResult = (outcome: Outcome): StepResult => ({
  outcome,
  messages: [{ role: 'agent', content: [{ type: 'text', text: 'OUTPUT-TEXT' }] }],
  calls: [{ requestId: 'req_1', stopReason: 'end_turn', usage: { output_tokens: 3 }, durationMs: 4 }],
  tools: [{ name: 'request_input' }],
})
type Run = ModelProvider['run']

/** Resolves once the signal aborts, as the real provider does. */
const untilAborted: Run = ({ signal }) =>
  new Promise((resolve) => signal.addEventListener('abort', () => resolve(stepResult({ kind: 'aborted' }))))

function setup(run: Run = async () => stepResult({ kind: 'completed' }), options: { maxRunMs?: number; prompt?: () => Promise<string> } = {}) {
  const events: AgentExecutionEvent[] = []
  const lines: string[] = []
  const ends: Outcome[] = []
  const starts: object[] = []
  let current = { ...settings }
  const executor = new StepExecutor({
    provider: { settings: () => current, probe: async () => 'ready', run },
    tools: controlTools,
    prompts: { load: options.prompt ?? (async () => 'PROMPT-TEXT') },
    log: createLogger({}, true, (line) => lines.push(line)),
    maxRunMs: options.maxRunMs ?? 10_000,
    replayThinking: false,
    onStart: (ids) => starts.push(ids),
    onEnd: (outcome) => ends.push(outcome),
  })
  const bus = { publish: (event: AgentExecutionEvent) => events.push(event) } as unknown as ExecutionEventBus
  const context = {
    taskId: 'task-1',
    contextId: 'context-1',
    userMessage: Message.fromJSON({
      messageId: 'm',
      role: 'ROLE_USER',
      parts: [{ text: 'MESSAGE-TEXT' }],
      metadata: { 'tryyourideas.com/run': { runId: 'run-1', nodeId: 'node-1' } },
    }),
  } as unknown as RequestContext
  return {
    executor, bus, events, lines, ends, starts,
    change: (next: Partial<ModelSettings>) => (current = { ...current, ...next }),
    execute: () => executor.execute(context, bus),
  }
}

const kinds = (events: AgentExecutionEvent[]) =>
  events.map((event) =>
    event.kind === 'artifactUpdate' ? event.data.artifact!.artifactId
      : event.kind === 'statusUpdate' ? TaskState[event.data.status!.state]
        : event.kind,
  )
const last = (events: AgentExecutionEvent[]) => {
  const event = events.at(-1)!
  if (event.kind !== 'statusUpdate') throw new Error('the last event is not a status')
  return event.data.status!
}
const artifacts = (events: AgentExecutionEvent[], id: string) =>
  events.flatMap((event) => (event.kind === 'artifactUpdate' && event.data.artifact!.artifactId === id ? [event.data] : []))
const transcript = (events: AgentExecutionEvent[]) => (artifacts(events, 'transcript')[0]!.artifact!.parts[0]!.content as { value: unknown }).value
const resultText = (events: AgentExecutionEvent[]) =>
  artifacts(events, 'result').map((update) => (update.artifact!.parts[0]!.content as { value: string }).value).join('')
const partValues = (events: AgentExecutionEvent[]) => last(events).message?.parts.map((part) => part.content?.value)

afterEach(() => vi.useRealTimers())

describe('a step', () => {
  it('publishes the task, the result, the transcript and the final status', async () => {
    const { execute, events, ends, starts } = setup(async ({ onText }) => {
      onText('Hel')
      onText('lo')
      return stepResult({ kind: 'completed' })
    })
    await execute()
    expect(kinds(events)).toEqual(['task', 'TASK_STATE_WORKING', 'result', 'transcript', 'TASK_STATE_COMPLETED'])
    expect(resultText(events)).toBe('Hello')
    expect(artifacts(events, 'result')[0]).toMatchObject({ append: false, lastChunk: true, artifact: { name: 'result' } })
    expect(starts).toEqual([{ taskId: 'task-1', contextId: 'context-1', runId: 'run-1', nodeId: 'node-1' }])
    expect(ends).toEqual([{ kind: 'completed' }])
  })

  it('gives the model the preamble, the prompt, the turns and the control tools', async () => {
    const run = vi.fn<Run>(async () => stepResult({ kind: 'completed' }))
    await setup(run).execute()
    expect(run.mock.calls[0]![0]).toMatchObject({
      system: buildSystem('PROMPT-TEXT'),
      turns: [{ role: 'user', content: [{ type: 'text', text: 'MESSAGE-TEXT' }] }],
      tools: controlTools.list(),
    })
  })

  it('asks for input with the question and fields', async () => {
    const fields = [{ key: 'po', label: 'PO', type: 'string' as const, required: true }]
    const { execute, events } = setup(async () => stepResult({ kind: 'needs_input', question: 'Which?', fields }))
    await execute()
    expect(last(events).state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED)
    expect(partValues(events)).toEqual(['Which?', { fields }])
  })

  it('rejects with the reason', async () => {
    const { execute, events } = setup(async () => stepResult({ kind: 'declined', reason: 'No.' }))
    await execute()
    expect(last(events).state).toBe(TaskState.TASK_STATE_REJECTED)
    expect(partValues(events)).toEqual(['No.'])
  })

  it.each([
    ['MODEL_UNAVAILABLE', true],
    ['MODEL_AUTH_FAILED', false],
    ['MODEL_REQUEST_INVALID', false],
    ['MODEL_RESPONSE_INVALID', true],
    ['OUTPUT_TRUNCATED', false],
    ['TIME_LIMIT', false],
    ['AGENT_SHUTDOWN', true],
    ['INTERNAL', false],
  ] as [ErrorCode, boolean][])('fails with %s, retryable %s', async (code, retryable) => {
    const { execute, events } = setup(async () => stepResult({ kind: 'failed', code }))
    await execute()
    expect(last(events).state).toBe(TaskState.TASK_STATE_FAILED)
    expect(partValues(events)).toEqual(['The agent step failed.'])
    expect(last(events).message!.metadata).toEqual({ 'tryyourideas.com/error': { code, retryable } })
  })
})

describe('the transcript', () => {
  it.each([
    { kind: 'completed' },
    { kind: 'needs_input', question: 'q' },
    { kind: 'declined', reason: 'r' },
    { kind: 'failed', code: 'INTERNAL' },
    { kind: 'aborted' },
  ] as Outcome[])('precedes the final status and is complete for %j', async (outcome) => {
    const result = stepResult(outcome)
    const { execute, events } = setup(async () => result)
    await execute()
    expect(kinds(events).at(-2)).toBe('transcript')
    expect(transcript(events)).toEqual({
      ...settings,
      system: buildSystem('PROMPT-TEXT'),
      tools: result.tools,
      messages: result.messages,
      calls: result.calls,
    })
  })

  it('reports the settings as they were after the run', async () => {
    const step = setup(async () => {
      step.change({ maxTokens: 999 })
      return stepResult({ kind: 'completed' })
    })
    await step.execute()
    expect(transcript(step.events)).toMatchObject({ maxTokens: 999 })
  })
})

describe('failures inside the container', () => {
  const boom = async () => {
    throw new Error('LEAKED-DETAIL')
  }

  it.each([
    ['provider', () => setup(boom)],
    ['prompt source', () => setup(undefined, { prompt: boom })],
  ])('from the %s end as INTERNAL without the detail', async (_label, make) => {
    const { execute, events, lines } = make()
    await expect(execute()).resolves.toBeUndefined()
    expect(last(events).message!.metadata).toEqual({ 'tryyourideas.com/error': { code: 'INTERNAL', retryable: false } })
    expect(JSON.stringify(events)).not.toContain('LEAKED-DETAIL')
    expect(lines.join('')).not.toContain('LEAKED-DETAIL')
  })
})

describe('stopping a step', () => {
  const started = () => new Promise((resolve) => setImmediate(resolve))

  it('cancels', async () => {
    const { execute, executor, bus, events, ends } = setup(untilAborted)
    const running = execute()
    await started()
    await executor.cancelTask('task-1', bus)
    await running
    expect(last(events).state).toBe(TaskState.TASK_STATE_CANCELED)
    expect(kinds(events).at(-2)).toBe('transcript')
    expect(ends).toEqual([{ kind: 'aborted' }])
  })

  it('ends at the time limit', async () => {
    const { execute, events, ends } = setup(untilAborted, { maxRunMs: 20 })
    await execute()
    expect(last(events).message!.metadata).toEqual({ 'tryyourideas.com/error': { code: 'TIME_LIMIT', retryable: false } })
    expect(ends).toEqual([{ kind: 'failed', code: 'TIME_LIMIT' }])
  })

  it('ends on shutdown, after the final event', async () => {
    const { execute, executor, events } = setup(untilAborted)
    const running = execute()
    await started()
    await executor.shutdown()
    expect(last(events).message!.metadata).toEqual({ 'tryyourideas.com/error': { code: 'AGENT_SHUTDOWN', retryable: true } })
    await running
  })

  it('can cancel a task that is waiting for input', async () => {
    const { execute, executor, bus, events } = setup(async () => stepResult({ kind: 'needs_input', question: 'q' }))
    await execute()
    await executor.cancelTask('task-1', bus)
    expect(last(events).state).toBe(TaskState.TASK_STATE_CANCELED)
  })

  it('shuts down at once when idle', async () => {
    await expect(setup().executor.shutdown()).resolves.toBeUndefined()
  })
})

describe('result chunks', () => {
  it('are gathered so that many small pieces stay cheap', async () => {
    const { execute, events } = setup(async ({ onText }) => {
      for (let i = 0; i < 5000; i++) onText(String(i % 10))
      return stepResult({ kind: 'completed' })
    })
    await execute()
    const updates = artifacts(events, 'result')
    expect(updates.length).toBeLessThanOrEqual(11)
    expect(resultText(events)).toHaveLength(5000)
    expect(updates.map((update) => update.append)).toEqual(updates.map((_, i) => i > 0))
    expect(updates.map((update) => update.lastChunk)).toEqual(updates.map((_, i) => i === updates.length - 1))
  })

  it('are not held back while the model is quiet', async () => {
    vi.useFakeTimers()
    const step = setup(({ onText, signal }) => {
      onText('0123456789')
      return untilAborted({ system: '', turns: [], tools: [], signal, onText })
    })
    const running = step.execute()
    await vi.advanceTimersByTimeAsync(500)
    expect(resultText(step.events)).toBe('0123456789')
    await step.executor.shutdown()
    await running
  })
})

describe('logs', () => {
  it('carry the ids and no content', async () => {
    const { execute, lines } = setup(async ({ onText }) => {
      onText('OUTPUT-TEXT')
      return stepResult({ kind: 'completed' })
    })
    await execute()
    const entries = lines.map((line) => JSON.parse(line))
    expect(entries.length).toBeGreaterThan(1)
    for (const entry of entries) expect(entry).toMatchObject({ taskId: 'task-1', contextId: 'context-1', runId: 'run-1', nodeId: 'node-1' })
    for (const content of ['MESSAGE-TEXT', 'PROMPT-TEXT', 'OUTPUT-TEXT']) expect(lines.join('')).not.toContain(content)
  })
})
