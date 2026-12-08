import { randomUUID } from 'node:crypto'
import { Role, TaskState, type Message, type Part } from '@a2a-js/sdk'
import { AgentEvent, type AgentExecutor, type ExecutionEventBus, type RequestContext } from '@a2a-js/sdk/server'
import { buildTurns, parseIncoming } from './conversation.js'
import type { Logger } from './log.js'
import { buildSystem } from './prompt.js'
import type { ErrorCode, ModelProvider, Outcome, PromptSource, StepResult, ToolRegistry } from './types.js'

export type AbortReason = 'cancel' | 'time_limit' | 'shutdown'
export type StepIds = { taskId: string; contextId: string; runId?: string; nodeId?: string }

const FLUSH_CHARS = 512
const FLUSH_MS = 250
const RETRYABLE: ReadonlySet<ErrorCode> = new Set(['MODEL_UNAVAILABLE', 'MODEL_RESPONSE_INVALID', 'AGENT_SHUTDOWN'])

const textPart = (value: string): Part => ({ content: { $case: 'text', value }, mediaType: 'text/plain', filename: '', metadata: undefined })
const dataPart = (value: unknown): Part => ({ content: { $case: 'data', value }, mediaType: 'application/json', filename: '', metadata: undefined })
const now = () => new Date().toISOString()

type Deps = {
  provider: ModelProvider
  tools: ToolRegistry
  prompts: PromptSource
  log: Logger
  maxRunMs: number
  replayThinking: boolean
  onStart(ids: StepIds): void
  onEnd(outcome: Outcome): void
}

/** Runs the one step of this container and publishes it as A2A events. `execute` never rejects. */
export class StepExecutor implements AgentExecutor {
  private running?: { taskId: string; controller: AbortController; done: Promise<void> }
  private lastContext?: { taskId: string; contextId: string }

  constructor(private readonly deps: Deps) {}

  async execute(context: RequestContext, bus: ExecutionEventBus): Promise<void> {
    const controller = new AbortController()
    const done = Promise.withResolvers<void>()
    this.running = { taskId: context.taskId, controller, done: done.promise }
    this.lastContext = { taskId: context.taskId, contextId: context.contextId }
    try {
      await this.step(context, bus, controller)
    } catch (error) {
      this.deps.log.error('publishing the step failed', { taskId: context.taskId, errorName: (error as Error)?.name })
    } finally {
      this.running = undefined
      done.resolve()
    }
  }

  private async step(context: RequestContext, bus: ExecutionEventBus, controller: AbortController): Promise<void> {
    const { taskId, contextId, userMessage } = context
    const { provider, tools, prompts, maxRunMs, replayThinking } = this.deps

    bus.publish(
      AgentEvent.task({
        id: taskId,
        contextId,
        status: { state: TaskState.TASK_STATE_SUBMITTED, message: undefined, timestamp: now() },
        artifacts: [],
        history: [userMessage],
        metadata: undefined,
      }),
    )
    this.status(bus, context, TaskState.TASK_STATE_WORKING)

    // Each artifact chunk is stored as its own part and the stored task is copied on every event, so small pieces are
    // gathered before publishing.
    let buffer = ''
    let published = false
    let timer: NodeJS.Timeout | undefined
    const flush = (lastChunk: boolean) => {
      clearTimeout(timer)
      timer = undefined
      if (!buffer && !lastChunk) return
      bus.publish(
        AgentEvent.artifactUpdate({
          taskId,
          contextId,
          artifact: { artifactId: 'result', name: 'result', description: '', parts: [textPart(buffer)], metadata: undefined, extensions: [] },
          append: published,
          lastChunk,
          metadata: undefined,
        }),
      )
      buffer = ''
      published = true
    }
    const onText = (chunk: string) => {
      buffer += chunk
      if (buffer.length >= FLUSH_CHARS) flush(false)
      else timer ??= setTimeout(() => flush(false), FLUSH_MS)
    }

    let log = this.deps.log
    let system = ''
    let result: StepResult = { outcome: { kind: 'failed', code: 'INTERNAL' }, messages: [], calls: [], tools: [] }
    const limit = setTimeout(() => controller.abort('time_limit' satisfies AbortReason), maxRunMs)
    try {
      // The size was checked before the task existed; the SDK has since added ids to the message.
      const incoming = parseIncoming(userMessage, Number.POSITIVE_INFINITY)
      const ids: StepIds = { taskId, contextId, ...incoming.run }
      log = log.child(ids)
      this.deps.onStart(ids)
      log.info('step started', { historyEntries: incoming.history.length })
      system = buildSystem(await prompts.load())
      result = await provider.run({
        system,
        turns: buildTurns(incoming, { replayThinking }),
        tools: tools.list(),
        signal: controller.signal,
        onText,
      })
    } catch (error) {
      // The message is not logged: it could quote content.
      log.error('the step failed unexpectedly', { code: 'INTERNAL', errorName: (error as Error)?.name })
    } finally {
      clearTimeout(limit)
    }

    let outcome = result.outcome
    const reason = controller.signal.reason as AbortReason | undefined
    if (outcome.kind === 'aborted' && reason === 'time_limit') outcome = { kind: 'failed', code: 'TIME_LIMIT' }
    if (outcome.kind === 'aborted' && reason === 'shutdown') outcome = { kind: 'failed', code: 'AGENT_SHUTDOWN' }

    flush(true)
    bus.publish(
      AgentEvent.artifactUpdate({
        taskId,
        contextId,
        artifact: {
          artifactId: 'transcript',
          name: 'transcript',
          description: '',
          parts: [dataPart({ ...provider.settings(), system, tools: result.tools, messages: result.messages, calls: result.calls })],
          metadata: undefined,
          extensions: [],
        },
        append: false,
        lastChunk: true,
        metadata: undefined,
      }),
    )

    switch (outcome.kind) {
      case 'completed':
        this.status(bus, context, TaskState.TASK_STATE_COMPLETED)
        break
      case 'needs_input':
        this.status(bus, context, TaskState.TASK_STATE_INPUT_REQUIRED, [
          textPart(outcome.question),
          ...(outcome.fields ? [dataPart({ fields: outcome.fields })] : []),
        ])
        break
      case 'declined':
        this.status(bus, context, TaskState.TASK_STATE_REJECTED, [textPart(outcome.reason)])
        break
      case 'aborted':
        this.status(bus, context, TaskState.TASK_STATE_CANCELED)
        break
      case 'failed':
        this.status(bus, context, TaskState.TASK_STATE_FAILED, [textPart('The agent step failed.')], {
          'tryyourideas.com/error': { code: outcome.code, retryable: RETRYABLE.has(outcome.code) },
        })
    }
    log.info('step finished', { outcome: outcome.kind, code: outcome.kind === 'failed' ? outcome.code : undefined })
    this.deps.onEnd(outcome)
  }

  private status(
    bus: ExecutionEventBus,
    { taskId, contextId }: { taskId: string; contextId: string },
    state: TaskState,
    parts?: Part[],
    metadata?: Record<string, unknown>,
  ): void {
    const message: Message | undefined = parts && {
      messageId: randomUUID(),
      taskId,
      contextId,
      role: Role.ROLE_AGENT,
      parts,
      metadata,
      extensions: [],
      referenceTaskIds: [],
    }
    bus.publish(AgentEvent.statusUpdate({ taskId, contextId, status: { state, message, timestamp: now() }, metadata: undefined }))
  }

  /** While running, only aborts: `execute` publishes the result. */
  async cancelTask(taskId: string, bus: ExecutionEventBus): Promise<void> {
    if (this.running?.taskId === taskId) {
      this.running.controller.abort('cancel' satisfies AbortReason)
    } else if (this.lastContext?.taskId === taskId) {
      // A task waiting for input has nothing running, and the SDK waits for this event.
      this.status(bus, this.lastContext, TaskState.TASK_STATE_CANCELED)
    }
  }

  async shutdown(): Promise<void> {
    this.running?.controller.abort('shutdown' satisfies AbortReason)
    await this.running?.done
  }
}
