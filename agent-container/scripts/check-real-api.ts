// Checks, against a real endpoint, that a response cut off by max_tokens is accepted back (design §5.6), and whether an
// assistant turn may end in thinking.
// THIS COSTS MONEY. Run by hand: ANTHROPIC_API_KEY_FILE=<path> npm run check:real-api (or ANTHROPIC_API_KEY=...)
// Optional: ANTHROPIC_MODEL, ANTHROPIC_BASE_URL.
import { readFileSync } from 'node:fs'
import { createClient } from '../src/claude/client.js'
import { createClaudeProvider } from '../src/claude/provider.js'
import type { Config } from '../src/config.js'
import { createLogger } from '../src/log.js'
import { controlTools } from '../src/tools.js'
import { checkTrailingThinking } from './trailing-thinking.js'
import { verdict } from './verdict.js'

const keyFile = process.env.ANTHROPIC_API_KEY_FILE
const apiKey = keyFile ? readFileSync(keyFile, 'utf-8').trim() : process.env.ANTHROPIC_API_KEY
if (!apiKey) {
  console.error('Set ANTHROPIC_API_KEY_FILE or ANTHROPIC_API_KEY. The check sends paid requests.')
  process.exit(1)
}
const baseUrl = process.env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com'
const model = process.env.ANTHROPIC_MODEL ?? 'claude-sonnet-5-5'

const cases = [
  {
    name: 'cut off while thinking',
    maxTokens: 300,
    thinking: 'adaptive' as const,
    text: 'Think carefully: how many ways can 100 be written as a sum of distinct primes? Then answer.',
  },
  {
    name: 'cut off after thinking',
    maxTokens: 1500,
    thinking: 'adaptive' as const,
    text: 'Think briefly about what to include, then write an essay of at least 3000 words on prime numbers.',
  },
  {
    name: 'cut off in a tool call',
    maxTokens: 120,
    thinking: null,
    text: 'Call request_input now. Make the question at least 400 words long.',
  },
]

const thinkingMode =
  process.env.CHECK_THINKING === 'enabled' ? ({ type: 'enabled', budget_tokens: 2000 } as const) : ({ type: 'adaptive' } as const)
const trailing = await checkTrailingThinking(createClient({ apiKey, baseUrl }), model, thinkingMode)
console.log(`${model}, ${thinkingMode.type} thinking, assistant turn ending in thinking: ${trailing.verdict} (${trailing.detail})`)
if (process.env.CHECK_ONLY === 'trailing') process.exit(0)

for (const test of cases) {
  const config = { apiKey, baseUrl, model, maxTokens: test.maxTokens, thinking: test.thinking, thinkingBudget: null, effort: null, maxContinuations: 2 } as Config
  const provider = createClaudeProvider(config, createClient(config), createLogger({ check: test.name }, false))
  const result = await provider.run({
    system: 'You are a test agent.',
    turns: [{ role: 'user', content: [{ type: 'text', text: test.text }] }],
    tools: controlTools.list(),
    signal: AbortSignal.timeout(300_000),
    onText: () => {},
  })
  const stops = result.calls.map((call) => call.stopReason)
  const outcome = result.outcome.kind === 'failed' ? result.outcome.code : result.outcome.kind
  const judged = verdict(result)
  console.log(`${test.name}: ${judged.verdict} (${judged.detail}) — stop reasons ${JSON.stringify(stops)}, outcome ${outcome}`)
  if (judged.verdict === 'FAIL') process.exitCode = 1
}
