import { createAgent } from './agent.js'
import { ConfigError, loadConfig, scrubEnv, type Config } from './config.js'
import { captureConsole, createLogger } from './log.js'

const EXIT_CONFIG = 78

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

  const agent = createAgent(settings, { context, log, exit: (code) => process.exit(code) })
  agent.start()
  process.on('SIGTERM', () => void agent.shutdown('SIGTERM'))
  process.on('SIGINT', () => void agent.shutdown('SIGINT'))
}

main()
