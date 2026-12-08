import Anthropic from '@anthropic-ai/sdk'
import type { Config } from '../config.js'
import type { Logger } from '../log.js'

/**
 * A client that can only talk to the configured endpoint with the configured key. The key goes in `x-api-key`, as `home`
 * sends it, so that a gateway behaves the same for both (this SDK version would send a bearer token). Redirects are
 * refused: `fetch` forwards `x-api-key`, the prompt and the messages to whatever host a redirect names.
 */
export function createClient(config: Pick<Config, 'apiKey' | 'baseUrl'>, options: { fetch?: typeof fetch } = {}): Anthropic {
  return new Anthropic({
    apiKey: config.apiKey,
    authToken: null,
    // `apiKey` stays set so the SDK looks for no other credential; its bearer header is removed.
    defaultHeaders: { 'x-api-key': config.apiKey, authorization: null },
    baseURL: config.baseUrl,
    logLevel: 'off',
    fetchOptions: { redirect: 'error' },
    fetch: options.fetch,
  })
}

/** What can safely be logged about an endpoint error: its message may echo request content. */
export function errorFacts(error: unknown): { errorName: string; status?: number; errorType?: string; requestId?: string } {
  const errorName = error instanceof Error ? error.constructor.name : typeof error
  if (!(error instanceof Anthropic.APIError)) return { errorName }
  return { errorName, status: error.status, errorType: error.type ?? undefined, requestId: error.requestID ?? undefined }
}

/** Asks about the configured model once. Only a rejected key makes the agent unready. */
export async function probeModel(
  client: Anthropic,
  model: string,
  log: Logger,
  timeoutMs = 5000,
): Promise<{ state: 'ready' | 'auth_failed'; maxOutputTokens: number | null }> {
  try {
    const info = await client.models.retrieve(model, {}, { timeout: timeoutMs, maxRetries: 0 })
    const limit = typeof info.max_tokens === 'number' && info.max_tokens > 0 ? info.max_tokens : null
    return { state: 'ready', maxOutputTokens: limit }
  } catch (error) {
    const facts = errorFacts(error)
    log.warn('model probe failed', { model, ...facts })
    return { state: facts.status === 401 ? 'auth_failed' : 'ready', maxOutputTokens: null }
  }
}
