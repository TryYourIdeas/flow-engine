import { createClient } from './claude/client.js'
import { createClaudeProvider } from './claude/provider.js'
import { buildCard } from './card.js'
import { ConfigError, loadConfig, scrubEnv, type Config } from './config.js'
import { StepExecutor } from './executor.js'
import { OneTaskHandler } from './handler.js'
import { Lifecycle } from './lifecycle.js'
import { captureConsole, createLogger } from './log.js'
import { filePromptSource } from './prompt.js'
import { createApp } from './server.js'
import { controlTools } from './tools.js'

const EXIT_CONFIG = 78
const FORCE_EXIT_MS = 8000

function config(): Config {
  try {
    return loadConfig(process.env)
  } catch (error) {
    const variable = error instanceof ConfigError ? error.variable : undefined
    createLogger({}, false).error('invalid configuration', { variable, reason: (error as Error).message })
    process.exit(EXIT_CONFIG)
  }
}

function main(): void {
  const settings = config()
  scrubEnv(process.env)

  // One task per container, so the task's ids are added to this object and appear on every later line.
  const context: Record<string, string | undefined> = { agentId: settings.agentId, tenantId: settings.tenantId }
  const log = createLogger(context, settings.debug)
  captureConsole(log)
  process.on('uncaughtException', (error) => {
    log.error('uncaught exception', { errorName: error.name })
    process.exit(1)
  })
  process.on('unhandledRejection', (error) => log.error('unhandled rejection', { errorName: (error as Error)?.name }))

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
  const server = createApp({ config: settings, handler, card, lifecycle, log }).listen(settings.port, (error) => {
    if (error) {
      log.error('cannot listen', { port: settings.port, errorName: error.name, code: (error as NodeJS.ErrnoException).code })
      process.exit(1)
    }
    log.info('agent listening', { port: settings.port, model: settings.model, endpoint: new URL(settings.baseUrl).hostname })
    void provider.probe().then((state) => lifecycle.probed(state))
  })

  let stopping = false
  async function shutdown(reason: string): Promise<void> {
    if (stopping) return
    stopping = true
    log.info('agent stopping', { reason })
    lifecycle.stopping()
    setTimeout(() => {
      log.warn('shutdown took too long; exiting')
      process.exit(0)
    }, FORCE_EXIT_MS).unref()
    await executor.shutdown()
    // Open streams still have to deliver the final events; connections are closed as they fall idle.
    server.close(() => process.exit(0))
    server.closeIdleConnections()
    setInterval(() => server.closeIdleConnections(), 50).unref()
  }
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('SIGINT', () => void shutdown('SIGINT'))
}

main()
