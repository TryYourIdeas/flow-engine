import { readFileSync } from 'node:fs'

export type Config = {
  agentId: string
  agentVersion: string
  tenantId: string
  description: string
  systemPromptFile: string
  runSecret: string
  apiKey: string
  baseUrl: string
  model: string
  maxTokens: number
  thinking: 'adaptive' | 'enabled' | 'disabled' | 'between_tools' | null
  thinkingBudget: number | null
  effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null
  maxContinuations: number
  port: number
  publicBaseUrl: string
  maxInputBytes: number
  idleTimeoutSec: number
  maxRunSec: number
  debug: boolean
}

/** Names the variable at fault. Never carries its value, so it is safe to log. */
export class ConfigError extends Error {
  constructor(
    readonly variable: string,
    reason: string,
  ) {
    super(`${variable}: ${reason}`)
    this.name = 'ConfigError'
  }
}

const THINKING = ['adaptive', 'enabled', 'disabled', 'between_tools'] as const
const EFFORT = ['low', 'medium', 'high', 'xhigh', 'max'] as const
// setTimeout fires immediately for a delay above 2^31-1 ms.
const MAX_SECONDS = 2_147_483

export function loadConfig(env: NodeJS.ProcessEnv, readFile: (path: string) => string = (path) => readFileSync(path, 'utf-8')): Config {
  // These change where requests go or whether the endpoint is verified, and Node reads them before this code runs.
  if (env.NODE_USE_ENV_PROXY) throw new ConfigError('NODE_USE_ENV_PROXY', 'proxies are not supported')
  if (env.NODE_OPTIONS?.includes('--use-env-proxy')) throw new ConfigError('NODE_OPTIONS', 'proxies are not supported')
  if (env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw new ConfigError('NODE_TLS_REJECT_UNAUTHORIZED', 'certificate checks cannot be disabled')

  const required = (name: string): string => {
    const value = env[name]
    if (!value) throw new ConfigError(name, 'is required')
    return value
  }
  const fileContent = (name: string): string => {
    const path = required(name)
    try {
      return readFile(path)
    } catch {
      // The original error is dropped: its message holds the path.
      throw new ConfigError(name, 'the file cannot be read')
    }
  }
  const integer = (name: string, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER): number => {
    const value = env[name]
    if (!value) return fallback
    const number = Number(value)
    if (!/^\d+$/.test(value) || number < min || number > max) throw new ConfigError(name, `must be a whole number from ${min} to ${max}`)
    return number
  }
  const oneOf = <T extends string>(name: string, allowed: readonly T[]): T | null => {
    const value = env[name]
    if (!value) return null
    if (!(allowed as readonly string[]).includes(value)) throw new ConfigError(name, `must be one of ${allowed.join(', ')}`)
    return value as T
  }
  const url = (name: string, value: string): URL => {
    try {
      return new URL(value)
    } catch {
      throw new ConfigError(name, 'must be a URL')
    }
  }

  const agentId = required('AGENT_ID')
  const version = /-v(\d+)-(\d+)-(\d+)$/.exec(agentId)
  if (!/^[a-z][a-z0-9-]{2,62}$/.test(agentId) || !version) {
    throw new ConfigError('AGENT_ID', 'must be <name>-v<MAJOR>-<MINOR>-<PATCH>, lower case, at most 63 characters')
  }
  const tenantId = required('TENANT_ID')
  const description = required('AGENT_DESCRIPTION')
  if (description.length > 1000) throw new ConfigError('AGENT_DESCRIPTION', 'is longer than 1000 characters')

  if (!fileContent('AGENT_SYSTEM_PROMPT_FILE').trim()) throw new ConfigError('AGENT_SYSTEM_PROMPT_FILE', 'the file is empty')
  const runSecret = fileContent('A2A_RUN_SECRET_FILE').replace(/[\r\n]+$/, '')
  if (runSecret.length < 32) throw new ConfigError('A2A_RUN_SECRET_FILE', 'the secret is shorter than 32 characters')
  const apiKey = fileContent('ANTHROPIC_API_KEY_FILE').replace(/[\r\n]+$/, '')
  if (!apiKey.trim()) throw new ConfigError('ANTHROPIC_API_KEY_FILE', 'the file is empty')

  // Unset means the default; set but empty is a mistake, never a silent fallback to another endpoint.
  const baseUrl = env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com'
  const endpoint = url('ANTHROPIC_BASE_URL', baseUrl)
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || baseUrl.includes('?') || baseUrl.includes('#')) {
    throw new ConfigError('ANTHROPIC_BASE_URL', 'must be https with no user name, password, query or fragment')
  }

  const publicBaseUrl = required('PUBLIC_BASE_URL').replace(/\/+$/, '')
  const published = url('PUBLIC_BASE_URL', publicBaseUrl)
  // The card publishes this address to anyone who asks.
  if (!['http:', 'https:'].includes(published.protocol) || published.username || published.password || /[?#]/.test(publicBaseUrl)) {
    throw new ConfigError('PUBLIC_BASE_URL', 'must be http or https with no user name, password, query or fragment')
  }

  const maxTokens = integer('ANTHROPIC_MAX_TOKENS', 32000, 1)
  const thinking = oneOf('ANTHROPIC_THINKING', THINKING)
  let thinkingBudget: number | null = null
  if (thinking === 'enabled') {
    required('ANTHROPIC_THINKING_BUDGET_TOKENS')
    thinkingBudget = integer('ANTHROPIC_THINKING_BUDGET_TOKENS', 0, 1024, maxTokens - 1)
  } else if (env.ANTHROPIC_THINKING_BUDGET_TOKENS) {
    throw new ConfigError('ANTHROPIC_THINKING_BUDGET_TOKENS', 'applies only to ANTHROPIC_THINKING=enabled')
  }

  return {
    agentId,
    agentVersion: version.slice(1).join('.'),
    tenantId,
    description,
    systemPromptFile: required('AGENT_SYSTEM_PROMPT_FILE'),
    runSecret,
    apiKey,
    baseUrl,
    model: required('ANTHROPIC_MODEL'),
    maxTokens,
    thinking,
    thinkingBudget,
    effort: oneOf('ANTHROPIC_EFFORT', EFFORT),
    maxContinuations: integer('MAX_CONTINUATIONS', 2, 0),
    port: integer('PORT', 8080, 1, 65535),
    publicBaseUrl,
    maxInputBytes: integer('MAX_INPUT_BYTES', 1_048_576, 1),
    idleTimeoutSec: integer('AGENT_IDLE_TIMEOUT_SEC', 120, 1, MAX_SECONDS),
    maxRunSec: integer('AGENT_MAX_RUN_SEC', 900, 1, MAX_SECONDS),
    debug: env.NUXT_ADD_DEBUG_LOGS === 'true',
  }
}

/**
 * Removes the variables the Anthropic SDK and HTTP stack would read on their own (extra headers, body logging, tracing,
 * proxies), so that requests are shaped only by `Config`. Call after `loadConfig`.
 */
export function scrubEnv(env: NodeJS.ProcessEnv): void {
  for (const name of Object.keys(env)) {
    if (/^(ANTHROPIC_|OTEL_)|_PROXY$/i.test(name)) delete env[name]
  }
}
