// Checks, against a real endpoint, that a response cut off by max_tokens is accepted back (design §5.6).
// THIS COSTS MONEY. Run by hand: ANTHROPIC_API_KEY=... npm run check:real-api
// Optional: ANTHROPIC_MODEL, ANTHROPIC_BASE_URL.
import { createClient } from '../src/claude/client.js'
import { createClaudeProvider } from '../src/claude/provider.js'
import type { Config } from '../src/config.js'
import { createLogger } from '../src/log.js'
import { controlTools } from '../src/tools.js'

const apiKey = process.env.ANTHROPIC_API_KEY
if (!apiKey) {
  console.error('Set ANTHROPIC_API_KEY. The check sends paid requests.')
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
    name: 'cut off in a tool call',
    maxTokens: 120,
    thinking: null,
    text: 'Call request_input now. Make the question at least 400 words long.',
  },
]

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
  const continued = stops[0] === 'max_tokens' && stops.length > 1 && stops[1] !== null
  const rejected = result.outcome.kind === 'failed' && result.outcome.code !== 'OUTPUT_TRUNCATED'
  const verdict = rejected ? 'FAIL' : continued ? 'PASS' : 'INCONCLUSIVE (the response was not cut off)'
  console.log(`${test.name}: ${verdict} — stop reasons ${JSON.stringify(stops)}, outcome ${outcome}`)
  if (rejected) process.exitCode = 1
}
