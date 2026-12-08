import { createHash, timingSafeEqual } from 'node:crypto'
import { AgentCard } from '@a2a-js/sdk'
import { jsonRpcHandler, UserBuilder } from '@a2a-js/sdk/server/express'
import express, { type ErrorRequestHandler, type Express, type RequestHandler } from 'express'
import type { Config } from './config.js'
import type { OneTaskHandler } from './handler.js'
import type { Lifecycle } from './lifecycle.js'
import type { Logger } from './log.js'

const digest = (value: string) => createHash('sha256').update(value).digest()

function requireSecret(secret: string, log: Logger): RequestHandler {
  const expected = digest(`Bearer ${secret}`)
  return (req, res, next) => {
    // Digests have one length, so the comparison reveals nothing about the secret's.
    if (timingSafeEqual(digest(req.headers.authorization ?? ''), expected)) return next()
    log.warn('request refused: missing or wrong run secret')
    res.status(401).end()
  }
}

/** Fixed answers: a parser's own message can quote the body. */
const bodyErrors =
  (log: Logger): ErrorRequestHandler =>
  (error: { type?: string }, _req, res, _next) => {
    log.warn('request body refused', { errorType: error.type })
    const tooLarge = error.type === 'entity.too.large'
    res.status(tooLarge ? 413 : 400).json({
      jsonrpc: '2.0',
      id: null,
      error: tooLarge ? { code: -32600, message: 'Request too large' } : { code: -32700, message: 'Invalid JSON payload' },
    })
  }

export function createApp(deps: { config: Config; handler: OneTaskHandler; card: AgentCard; lifecycle: Lifecycle; log: Logger }): Express {
  const { config, handler, card, lifecycle, log } = deps
  const app = express()
  app.disable('x-powered-by')

  // Not the SDK's card handler: it writes the security schemes in the wrong shape.
  app.get('/.well-known/agent-card.json', (_req, res) => void res.json(AgentCard.toJSON(card)))
  app.get('/healthz', (_req, res) => void res.json({ status: 'ok' }))
  app.get('/readyz', (_req, res) => {
    const readiness = lifecycle.readiness()
    res.status(readiness.status).json(readiness.status === 200 ? { status: 'ready' } : { code: readiness.code })
  })

  app.use(
    '/a2a',
    requireSecret(config.runSecret, log),
    // Parsed here because the SDK's own parser is fixed at 100 KB. The extra room is for the JSON-RPC envelope.
    express.json({ limit: config.maxInputBytes + 65_536 }),
    bodyErrors(log),
    jsonRpcHandler({ requestHandler: handler, userBuilder: UserBuilder.noAuthentication }),
  )
  return app
}
