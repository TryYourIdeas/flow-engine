import type { AgentCard, Message, SendMessageRequest, StreamResponse, Task } from '@a2a-js/sdk'
import { RequestMalformedError, UnsupportedOperationError } from '@a2a-js/sdk/errors'
import { DefaultRequestHandler, InMemoryTaskStore, type AgentExecutor, type ServerCallContext } from '@a2a-js/sdk/server'
import { parseIncoming } from './conversation.js'
import type { Logger } from './log.js'

const unsupported = () => new UnsupportedOperationError('this agent does not support the operation')

/**
 * The SDK would run the agent again for a reply to a waiting task, or for a new message. This refuses everything after
 * the first accepted message, and validates that one before a task exists.
 */
export class OneTaskHandler extends DefaultRequestHandler {
  private accepted = false

  constructor(
    card: AgentCard,
    executor: AgentExecutor,
    private readonly options: { maxInputBytes: number; isStopping(): boolean; log: Logger },
  ) {
    super(card, new InMemoryTaskStore(), executor)
  }

  private admit(message: Message | undefined): void {
    try {
      this.check(message)
    } catch (error) {
      // These reasons are fixed text and never quote what was sent.
      this.options.log.warn('message refused', { errorName: (error as Error).name, reason: (error as Error).message })
      throw error
    }
  }

  // No `await` between the check and the mark, so two messages cannot both pass.
  private check(message: Message | undefined): void {
    if (this.options.isStopping()) throw new UnsupportedOperationError('the agent is stopping')
    if (this.accepted || message?.taskId) throw new UnsupportedOperationError('this agent runs one task only')
    if (!message?.messageId) throw new RequestMalformedError('a message with a messageId is required')
    parseIncoming(message, this.options.maxInputBytes)
    this.accepted = true
  }

  override async sendMessage(params: SendMessageRequest, context: ServerCallContext): Promise<Message | Task> {
    this.admit(params.message)
    return super.sendMessage(params, context)
  }

  override async *sendMessageStream(params: SendMessageRequest, context: ServerCallContext): AsyncGenerator<StreamResponse, void, undefined> {
    this.admit(params.message)
    yield* super.sendMessageStream(params, context)
  }

  override async *resubscribe(): AsyncGenerator<StreamResponse, void, undefined> {
    throw unsupported()
  }

  override async listTasks(): Promise<never> {
    throw unsupported()
  }

  override async getAuthenticatedExtendedAgentCard(): Promise<never> {
    throw unsupported()
  }

  override async createTaskPushNotificationConfig(): Promise<never> {
    throw unsupported()
  }

  override async getTaskPushNotificationConfig(): Promise<never> {
    throw unsupported()
  }

  override async listTaskPushNotificationConfigs(): Promise<never> {
    throw unsupported()
  }

  override async deleteTaskPushNotificationConfig(): Promise<never> {
    throw unsupported()
  }
}
