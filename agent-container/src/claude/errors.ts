import Anthropic from '@anthropic-ai/sdk'
import type { ErrorCode } from '../types.js'

/** The error and everything that caused it. */
function chain(error: unknown): { message?: string; code?: string; name?: string }[] {
  const links = []
  for (let current: any = error; current && links.length < 10; current = current.cause) links.push(current)
  return links
}

/** For logs: the network or certificate code behind a connection failure. */
export const causeCode = (error: unknown): string | undefined => chain(error).find((link) => typeof link.code === 'string')?.code

const isNetworkFailure = (error: unknown) =>
  chain(error).some((link) => /^(UND_ERR_|ECONN|EPIPE|ETIMEDOUT)/.test(link.code ?? '') || link.message === 'terminated' || link.name === 'SocketError')

export function errorCode(error: unknown): ErrorCode {
  // A refused redirect looks like a connection error, but trying again would not help.
  if (chain(error).some((link) => link.message === 'unexpected redirect')) return 'MODEL_REQUEST_INVALID'
  if (error instanceof Anthropic.APIConnectionError) return 'MODEL_UNAVAILABLE'
  if (error instanceof Anthropic.APIError) {
    const { status, type } = error
    if (status === 401 || status === 403 || type === 'authentication_error' || type === 'permission_error') return 'MODEL_AUTH_FAILED'
    if (status !== undefined) return status === 429 || status >= 500 ? 'MODEL_UNAVAILABLE' : 'MODEL_REQUEST_INVALID'
    // An error event inside a stream that had already started has no status.
    return type === 'invalid_request_error' ? 'MODEL_REQUEST_INVALID' : 'MODEL_UNAVAILABLE'
  }
  return isNetworkFailure(error) ? 'MODEL_UNAVAILABLE' : 'MODEL_RESPONSE_INVALID'
}
