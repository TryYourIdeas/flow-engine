# Agent container learnings

Behaviour of `@a2a-js/sdk` 1.3.0 and `@anthropic-ai/sdk` 1.16.0 that shaped the code (2026-12-08). Check again when
either is upgraded; each is pinned by a test.

## A2A SDK

- `agentCardHandler` writes `securitySchemes` as `{"scheme":{"$case":…}}`. We serve `AgentCard.toJSON(card)` ourselves.
- `jsonRpcHandler` parses with `express.json()` and no options (100 KB). Our parser runs first.
- It refuses a second message to a finished task, but runs the executor again for one to a waiting task, or a new
  message. `OneTaskHandler` refuses both.
- An error thrown by the executor is copied into the task status, so the executor never throws.
- `CancelTask` on a task waiting for input calls the executor and waits for a final event; publish one or it hangs.
- Each artifact chunk is stored as a part and the task is copied on every event, so small chunks are gathered.
- It logs through `console`; `captureConsole` turns that into JSON lines without stacks.

## Anthropic SDK

- 1.x sends an API key as `Authorization: Bearer`, while `home` (0.110) sends `x-api-key`. A gateway working in `home`
  could refuse the agent, so the client sets `x-api-key` and removes `authorization`.
- It follows redirects, and `fetch` forwards `x-api-key` and the body to the other host: `redirect: 'error'`. That
  surfaces as `APIConnectionError` with cause `unexpected redirect`, after retries.
- It reads `ANTHROPIC_CUSTOM_HEADERS`, `ANTHROPIC_LOG` (can log bodies), `ANTHROPIC_OPEN_TELEMETRY*` and credential
  profiles from the environment, hence `scrubEnv`.
- A refused request has its id on the error, not on the stream.
- An `error` event inside a stream is an `APIError` with `type` and no `status`.

## Conversation

- An assistant turn must not end in thinking, which replay can produce after blank text is dropped (found in review).
- Whether that rule exists is not in the thinking documentation (checked 2026-12-08), and for progress-update blocks the
  docs say to pass the turn back unchanged. So history leaves the thinking out, but a continuation sends it first and
  drops it only after a 400. Do not state an unverified API rule as fact in a code comment: a reviewer took it as proof.
- Error type, request id and stop reason are chosen by the endpoint; log them only if known or well formed.

## Tests

- A fake endpoint must reject what the real API rejects (blank text, unsigned thinking, a `tool_use` without its
  result), or conversation bugs pass.
- Unused scripted replies leak into the next test: call `fake.reset()`.
- When breaking code on purpose to check a test, make sure the broken code still compiles, or no test runs at all.
- The "unreadable file" config tests fail when run as root.
- A check that costs money must say what it proved: a repeated request without the cut-off response once read as a pass.
  The verdict is a function (`scripts/verdict.ts`) with its own tests.

## Real API (2026-12-08, `claude-sonnet-5-5`)

- An assistant turn holding only a signed thinking block, followed by a user message, is accepted. The same for
  thinking plus text and thinking plus a cut-off tool call. No 400, so the retry without trailing thinking did not run.
- A tool call cut off by `max_tokens` came back with thinking although no thinking parameter was sent.
- Accepted is not the same as useful: one such continuation was answered with `stop_reason: refusal`.
- Cause (`claude-haiku-5-5`, 10 requests): "Continue exactly where you stopped." after a thinking-only turn reads as
  asking for the reasoning to be written out. `stop_details.category` is `reasoning_extraction`, with no content and no
  output tokens. Wording that asks for the answer instead is not refused. After cut-off text the same words are fine.
- The agent logs `the model refused` with `category` and `continuations`; `stop_reason` alone does not say why.
  `continuations` above 0 means a continuation was refused, so suspect our own wording first.

