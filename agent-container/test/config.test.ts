import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ConfigError, loadConfig, scrubEnv } from '../src/config.js'

const dir = mkdtempSync(join(tmpdir(), 'agent-config-'))
function file(name: string, content: string): string {
  const path = join(dir, name)
  writeFileSync(path, content)
  return path
}
const SECRET = 's'.repeat(32)
const promptFile = file('prompt', 'You reconcile invoices.\n')
const secretFile = file('secret', `${SECRET}\n`)
const keyFile = file('key', 'sk-ant-test-key\n')

const valid = {
  AGENT_ID: 'reconciler-v1-2-0',
  TENANT_ID: 'acme',
  AGENT_DESCRIPTION: 'Reconciles invoices',
  AGENT_SYSTEM_PROMPT_FILE: promptFile,
  A2A_RUN_SECRET_FILE: secretFile,
  ANTHROPIC_API_KEY_FILE: keyFile,
  ANTHROPIC_MODEL: 'claude-sonnet-5-5',
  PUBLIC_BASE_URL: 'http://agent:8080',
}
const load = (extra: Record<string, string | undefined> = {}) => loadConfig({ ...valid, ...extra })

function failure(extra: Record<string, string | undefined>): ConfigError {
  try {
    load(extra)
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError)
    return error as ConfigError
  }
  throw new Error(`accepted: ${JSON.stringify(extra)}`)
}

describe('loadConfig', () => {
  it('applies the defaults', () => {
    expect(load()).toMatchObject({
      baseUrl: 'https://api.anthropic.com',
      maxTokens: 32000,
      maxContinuations: 2,
      port: 8080,
      maxInputBytes: 1048576,
      idleTimeoutSec: 120,
      maxRunSec: 900,
      debug: false,
      thinking: null,
      thinkingBudget: null,
      effort: null,
    })
  })

  it('maps each setting to its field', () => {
    expect(load()).toMatchObject({
      agentId: 'reconciler-v1-2-0',
      agentVersion: '1.2.0',
      tenantId: 'acme',
      description: 'Reconciles invoices',
      model: 'claude-sonnet-5-5',
      publicBaseUrl: 'http://agent:8080',
      systemPromptFile: promptFile,
      runSecret: SECRET,
      apiKey: 'sk-ant-test-key',
    })
    expect(JSON.stringify(load())).not.toContain('You reconcile invoices.')
  })

  it.each(['Reconciler-v1-0-0', 'reconciler', `a${'b'.repeat(57)}-v1-0-0`])('rejects the agent id %s', (id) => {
    expect(failure({ AGENT_ID: id }).variable).toBe('AGENT_ID')
  })

  it.each(Object.keys(valid))('requires %s', (name) => {
    expect(failure({ [name]: undefined }).variable).toBe(name)
  })

  it.each([
    ['AGENT_ID', 'MARKER'],
    ['PUBLIC_BASE_URL', 'ftp://MARKER'],
    ['ANTHROPIC_BASE_URL', 'http://MARKER'],
    ['ANTHROPIC_EFFORT', 'MARKER'],
    ['PORT', 'MARKER'],
    ['AGENT_SYSTEM_PROMPT_FILE', '/nowhere/MARKER'],
  ])('names %s and never its value', (name, value) => {
    const error = failure({ [name]: value })
    expect(error.variable).toBe(name)
    expect(`${error.message}\n${error.stack}`).not.toContain('MARKER')
  })

  describe.each(['AGENT_SYSTEM_PROMPT_FILE', 'A2A_RUN_SECRET_FILE', 'ANTHROPIC_API_KEY_FILE'])('%s', (name) => {
    const unreadable = file(`unreadable-${name}`, 'x'.repeat(40))
    chmodSync(unreadable, 0o000)

    it.each([
      ['missing', join(dir, 'does-not-exist')],
      ['a directory', dir],
      ['unreadable', unreadable],
    ])('that is %s is a config error without the path', (_label, path) => {
      const error = failure({ [name]: path })
      expect(error.variable).toBe(name)
      expect(`${error.message}\n${error.stack}`).not.toContain(path)
    })
  })

  it('checks lengths of the description, prompt, secret and key', () => {
    expect(failure({ AGENT_DESCRIPTION: 'd'.repeat(1001) }).variable).toBe('AGENT_DESCRIPTION')
    expect(failure({ AGENT_SYSTEM_PROMPT_FILE: file('empty-prompt', ' \n') }).variable).toBe('AGENT_SYSTEM_PROMPT_FILE')
    expect(failure({ A2A_RUN_SECRET_FILE: file('short', `${'s'.repeat(31)}\n`) }).variable).toBe('A2A_RUN_SECRET_FILE')
    expect(failure({ ANTHROPIC_API_KEY_FILE: file('empty-key', '\n') }).variable).toBe('ANTHROPIC_API_KEY_FILE')
  })

  it.each(['', 'http://x', 'https://u:p@x', 'https://x?a=1', 'https://x#f', 'x'])('rejects the endpoint "%s"', (url) => {
    expect(failure({ ANTHROPIC_BASE_URL: url }).variable).toBe('ANTHROPIC_BASE_URL')
  })

  it('keeps an accepted endpoint unchanged', () => {
    expect(load({ ANTHROPIC_BASE_URL: 'https://gw.example.com/anthropic' }).baseUrl).toBe('https://gw.example.com/anthropic')
  })

  it('validates the thinking settings', () => {
    expect(load({ ANTHROPIC_THINKING: 'enabled', ANTHROPIC_THINKING_BUDGET_TOKENS: '4000' }).thinkingBudget).toBe(4000)
    expect(load({ ANTHROPIC_THINKING: 'between_tools', ANTHROPIC_EFFORT: 'xhigh' })).toMatchObject({ thinking: 'between_tools', effort: 'xhigh' })
    const budget = 'ANTHROPIC_THINKING_BUDGET_TOKENS'
    expect(failure({ ANTHROPIC_THINKING: 'enabled' }).variable).toBe(budget)
    expect(failure({ ANTHROPIC_THINKING: 'enabled', [budget]: '1023' }).variable).toBe(budget)
    expect(failure({ ANTHROPIC_THINKING: 'enabled', [budget]: '32000' }).variable).toBe(budget)
    expect(failure({ ANTHROPIC_THINKING: 'adaptive', [budget]: '4000' }).variable).toBe(budget)
    expect(failure({ [budget]: '4000' }).variable).toBe(budget)
    expect(failure({ ANTHROPIC_THINKING: 'sometimes' }).variable).toBe('ANTHROPIC_THINKING')
    expect(failure({ ANTHROPIC_EFFORT: 'huge' }).variable).toBe('ANTHROPIC_EFFORT')
  })

  it.each([
    ['NODE_USE_ENV_PROXY', '1'],
    ['NODE_OPTIONS', '--use-env-proxy'],
    ['NODE_TLS_REJECT_UNAUTHORIZED', '0'],
  ])('refuses to run with %s=%s', (name, value) => {
    expect(failure({ [name]: value }).variable).toBe(name)
  })

  it.each([
    ['PORT', '0'],
    ['PORT', '70000'],
    ['ANTHROPIC_MAX_TOKENS', '1.5'],
    ['MAX_CONTINUATIONS', '-1'],
    ['MAX_INPUT_BYTES', '0'],
    // setTimeout fires at once above 2^31-1 ms.
    ['AGENT_IDLE_TIMEOUT_SEC', '2147484'],
    ['AGENT_MAX_RUN_SEC', '2147484'],
  ])('rejects %s=%s', (name, value) => {
    expect(failure({ [name]: value }).variable).toBe(name)
  })

  it('accepts zero continuations and debug logs', () => {
    expect(load({ MAX_CONTINUATIONS: '0', NUXT_ADD_DEBUG_LOGS: 'true' })).toMatchObject({ maxContinuations: 0, debug: true })
  })
})

describe('scrubEnv', () => {
  it('removes everything that could redirect or observe model requests', () => {
    const env: NodeJS.ProcessEnv = {
      ANTHROPIC_API_KEY: 'a',
      ANTHROPIC_CUSTOM_HEADERS: 'b',
      OTEL_EXPORTER_OTLP_ENDPOINT: 'c',
      https_proxy: 'd',
      NO_PROXY: 'e',
      PATH: '/bin',
    }
    scrubEnv(env)
    expect(env).toEqual({ PATH: '/bin' })
  })
})

describe('.env.example', () => {
  const example = () => readFileSync(new URL('../.env.example', import.meta.url), 'utf-8')

  it('declares every setting', () => {
    const names = [
      ...Object.keys(valid),
      'ANTHROPIC_BASE_URL',
      'ANTHROPIC_MAX_TOKENS',
      'ANTHROPIC_THINKING',
      'ANTHROPIC_THINKING_BUDGET_TOKENS',
      'ANTHROPIC_EFFORT',
      'MAX_CONTINUATIONS',
      'PORT',
      'MAX_INPUT_BYTES',
      'AGENT_IDLE_TIMEOUT_SEC',
      'AGENT_MAX_RUN_SEC',
      'NUXT_ADD_DEBUG_LOGS',
    ]
    for (const name of names) expect(example()).toMatch(new RegExp(`^#? ?${name}=`, 'm'))
  })

  it('is not ignored by git', () => {
    const run = () => execFileSync('git', ['check-ignore', '-q', '--no-index', '.env.example'], { cwd: new URL('..', import.meta.url) })
    expect(run).toThrow(expect.objectContaining({ status: 1 }))
  })
})

describe('files a person creates by following the README', () => {
  const root = new URL('..', import.meta.url).pathname

  it.each(['run/api-key', 'run/run-secret', 'run/system-prompt'])('%s is kept out of git and the image build', (file) => {
    expect(() => execFileSync('git', ['check-ignore', '-q', '--no-index', file], { cwd: root })).not.toThrow()
    expect(readFileSync(join(root, '.dockerignore'), 'utf-8').split('\n')).toContain('run')
  })
})

describe('the address published in the card', () => {
  it.each([
    'http://user:MARKER@agent:8080',
    'http://MARKER@agent:8080',
    'http://agent:8080/?token=MARKER',
    'http://agent:8080/#MARKER',
    'http://agent:8080/?',
  ])('refuses %s', (value) => {
    const error = failure({ PUBLIC_BASE_URL: value })
    expect(error.variable).toBe('PUBLIC_BASE_URL')
    expect(error.message).not.toContain('MARKER')
  })
})
