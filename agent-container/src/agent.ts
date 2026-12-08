import type { Express } from 'express'
import { buildCard } from './card.js'
import { createClient } from './claude/client.js'
import { createClaudeProvider } from './claude/provider.js'
import type { Config } from './config.js'
import { StepExecutor } from './executor.js'
import { OneTaskHandler } from './handler.js'
import { Lifecycle } from './lifecycle.js'
import type { Logger } from './log.js'
import { filePromptSource } from './prompt.js'
import { createApp } from './server.js'
import { controlTools } from './tools.js'

const FORCE_EXIT_MS = 8000

export type Agent = { app: Express; start(): void; shutdown(reason: string): Promise<void> }

/** Puts the parts together. `context` is the object the logger spreads into every line. */
export function createAgent(
  settings: Config,
  deps: { context: Record<string, string | undefined>; log: Logger; exit(code: number): void },
): Agent {
  const { context, log, exit } = deps
  const provider = createClaudeProvider(settings, createClient(settings), log)
  const lifecycle = new Lifecycle({ idleTimeoutMs: settings.idleTimeoutSec * 1000, exit: () => void shutdown('idle') })
  const executor = new StepExecutor({
    provider,
    tools: controlTools,
    prompts: filePromptSource(settings.systemPromptFile),
    log,
    maxRunMs: settings.maxRunSec * 1000,
    replayThinking: settings.thinking === 'enabled',
    onStart: (ids) => {
      Object.assign(context, ids)
      lifecycle.taskStarted()
    },
    onEnd: (outcome) => {
      if (outcome.kind === 'failed' && outcome.code === 'MODEL_AUTH_FAILED') lifecycle.authFailed()
      lifecycle.taskEnded()
    },
  })
  const card = buildCard(settings)
  const handler = new OneTaskHandler(card, executor, { maxInputBytes: settings.maxInputBytes, isStopping: () => lifecycle.isStopping(), log })
  const app = createApp({ config: settings, handler, card, lifecycle, log })
  let server: ReturnType<Express['listen']> | undefined

  function start(): void {
    server = app.listen(settings.port, (error) => {
      if (error) {
        log.error('cannot listen', { port: settings.port, errorName: error.name, code: (error as NodeJS.ErrnoException).code })
        return exit(1)
      }
      log.info('agent listening', { port: settings.port, model: settings.model, endpoint: new URL(settings.baseUrl).hostname })
      void provider.probe().then((state) => lifecycle.probed(state))
    })
  }

  let stopping = false
  async function shutdown(reason: string): Promise<void> {
    if (stopping) return
    stopping = true
    log.info('agent stopping', { reason })
    lifecycle.stopping()
    setTimeout(() => {
      log.warn('shutdown took too long; exiting')
      exit(0)
    }, FORCE_EXIT_MS).unref()
    await executor.shutdown()
    if (!server) return exit(0)
    // Open streams still have to deliver the final events; connections are closed as they fall idle.
    server.close(() => exit(0))
    server.closeIdleConnections()
    setInterval(() => server!.closeIdleConnections(), 50).unref()
  }

  return { app, start, shutdown }
}
