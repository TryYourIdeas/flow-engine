# Agent container v1 — design

**Date:** 2026-12-07, revised 2026-12-08 after review. **Status:** approved 2026-12-08. **Branch:** `feat/agent-container-v1`.

Items marked **(my call)** were filled in while writing and were not discussed. Check those first.

## 1. Intent

An agent step in a flow runs in its own container. This project is the image for that container: one TypeScript
program that becomes a particular agent through its settings, reasons with Claude and is called over A2A v1.0.
`flow-engine` starts one container per step, is its only caller and throws it away afterwards.

It lives in this repository, in `agent-container/`, as a separate package (section 3).

It is phase 3 of `web/docs/agent-master-plan.md`. The engine phase (4) follows and starts these containers; the
discovery registry comes after that.

## 2. Goals, non-goals, anti-goals

**Goals**

- Run one agent step: take an input, stream the answer, and end as completed, needing input, rejected, failed or
  canceled.
- Use the model endpoint, model, API key and thinking options the flow's designer chose.
- Return the full record of each step, so model performance can be evaluated later.
- Continue after a pause in a new container, from the history the caller sends.
- Accept only the caller that started the container.
- Leave clear places to plug in the engine features of phase 4.

**Non-goals (v1)**

- Registry registration and heartbeats.
- Broker tokens, loading prompts from `home`, State API tools, providers other than Claude (all phase 4).
- Prompt variable substitution inside the container: the caller fills variables in from flow state before writing the
  prompt file (section 8).
- Verifying signed configuration (section 4).
- Server-side refusal fallback, since a custom endpoint may not accept it **(my call)**.
- The HTTP+JSON binding, push notifications, durable task stores, several replicas, per-caller rate limits.
- Images, PDFs and URL parts; domain tools; calling other agents.
- Starting containers, networks or egress control (the launcher is `flow-engine`'s).

**Anti-goals** — failure even if it works

- A private key, run secret or API key appearing in logs, the agent card, an error, or anything the model reads.
- The API key being sent anywhere other than the endpoint configured with it.
- The container keeping state that a replacement container would need.
- Having to rewrite the executor to add a phase 4 feature.

## 3. Constraints

- TypeScript on a pinned Node LTS image; `@a2a-js/sdk` (1.3.0 on 2026-12-07), `@anthropic-ai/sdk`, `zod`.
- Vitest for tests. Docker image. Every setting declared in `agent-container/.env.example`.
- **Location:** `flow-engine/agent-container/`, with its own `package.json`, lockfile, `tsconfig.json`, tests and
  Dockerfile. The image is built from that folder alone, so it holds no engine code or dependencies.
- **No imports across the boundary:** the container never imports engine code, and the engine never imports the
  container's. This keeps it possible to move the folder out later.
- **Why nested:** a change to the wire contract can land with both sides in one Pull Request.
- **Engine build:** add `agent-container` to the `exclude` of the engine's `tsconfig.json` and `tsconfig.build.json`
  (the latter replaces the former's list). The engine's build output must be unchanged, because deployment runs
  `dist/src/main.js`. Check that the engine's lint and tests do not pick the folder up either.
- **Costs of nesting:** releases are shared (a container-only `feat:` commit also raises the engine's next version);
  the build exclusion can drift, so a check must guard it; and the engine must record which image tag it starts,
  since the repository version does not say whether the image changed.
- Non-root, works with a read-only root filesystem, nothing secret in the image.
- Decisions already taken: D1 (no private key in the container), D13 (one network per run; **amended 2026-12-09: one network per container**),
  `ADR-agent-engine-to-container-secret`, `ADR-agent-model-configuration`. ADRs are in
  `web/docs/architecture/next/adrs`.

## 4. Approaches

**Scope**

| Approach | Trade-off |
|---|---|
| **A. Only what an engine step needs (chosen)** | Smallest and soonest. Standalone use needs more work later. |
| B. The full 2026-11-09 design without registration | Ready for standalone use, but much of it has no caller, and some cannot work in a container that lasts one step. |

A was chosen on 2026-12-07. It supersedes "the container's v1 stays as designed" (2026-12-01). The 2026-11-09 design
(`docs/backlog/agent-container.md`) is background only; this document is complete on its own.

**How the designer's model settings reach the container** (endpoint, model, API key)

| Approach | Trade-off |
|---|---|
| **A. Plain settings from one stored LLM configuration (chosen)** | No new component. Safe because the endpoint and key always come from the same record. |
| B. Configuration signed by a registry | Shows who issued a value, not that it is safe. The launcher already holds the key, and the registry is not built until later. |
| C. A proxy that holds the key | The container never sees the key, but it is another component to build. |

Signing is worth revisiting if something other than `flow-engine` launches agents, or settings pass through a party
that is not trusted.

## 5. Behaviour

### 5.1 Settings

"Engine" means `flow-engine` sets it for each container. "Image" means the default is normally kept. Values marked †
must also be known to the engine to call or supervise the container.

| Variable | Required | Default | Set by | Purpose |
|---|---|---|---|---|
| `AGENT_ID` | yes | | Engine | `<name>-v<MAJOR>-<MINOR>-<PATCH>`, `^[a-z][a-z0-9-]{2,62}$` |
| `TENANT_ID` | yes | | Engine | Logs and card |
| `AGENT_DESCRIPTION` | yes | | Engine, from the Agent node | Card description, 1 to 1,000 characters |
| `AGENT_SYSTEM_PROMPT_FILE` | yes | | Engine | File holding the system prompt, not empty. A file only: environment values show in `docker inspect` |
| `A2A_RUN_SECRET_FILE` † | yes | | Engine, new for each container | File holding the one-time secret, at least 32 characters |
| `ANTHROPIC_API_KEY_FILE` | yes | | Engine, from the LLM configuration | File holding the key |
| `ANTHROPIC_BASE_URL` | no | `https://api.anthropic.com` | Engine, from the same LLM configuration | Model endpoint (section 5.2) |
| `ANTHROPIC_MODEL` | yes | | Engine, from the LLM configuration or the node's override | |
| `ANTHROPIC_MAX_TOKENS` | no | `32000` | Engine, from the LLM configuration's maximum output size if set | Includes the model's thinking. Capped at the model's limit when the endpoint reports one |
| `ANTHROPIC_THINKING` | no | unset | Engine, from the Agent node | `adaptive`, `enabled`, `disabled` or `between_tools` (section 5.2) |
| `ANTHROPIC_THINKING_BUDGET_TOKENS` | with `enabled` only | | Engine, from the Agent node | At least 1024 and below `ANTHROPIC_MAX_TOKENS`. Lowered if the model's limit is smaller (section 5.2) |
| `ANTHROPIC_EFFORT` | no | unset | Engine, from the Agent node | `low`, `medium`, `high`, `xhigh` or `max` |
| `MAX_CONTINUATIONS` | no | `2` | Image | Continuations after `max_tokens` |
| `PORT` † | no | `8080` | Image | |
| `PUBLIC_BASE_URL` † | yes | | Engine | Address the caller uses, e.g. `http://agent-<run>-<node>:8080`. `http` is allowed because the network is private to the run. No user name, password, query or fragment: the card publishes it |
| `MAX_INPUT_BYTES` † | no | `1048576` | Image | Whole first message, history included **(my call)** |
| `AGENT_IDLE_TIMEOUT_SEC` † | no | `120` | Image | Exit if no task arrives, and after the task ends **(my call)** |
| `AGENT_MAX_RUN_SEC` † | no | `900` | Engine | Backstop only. The engine sets it longer than the node's own time limit |
| `NUXT_ADD_DEBUG_LOGS` | no | `false` | Engine | Trace logs, workspace convention |

A bad or missing setting ends the process with exit code 78, naming the variable and never its value.

### 5.2 Model endpoint

- The three values are the designer's choice: endpoint, model and key. They are not secrets from each other: the
  endpoint receives the key, so both must come from one stored LLM configuration.
- `ANTHROPIC_BASE_URL` must be `https`, with no user name, password, query or fragment. There is no override: tests use
  an `https` fake with a test certificate. An unset variable means the default; an empty one is an error.
- The client is built with the base URL, key and no auth token **set explicitly**, so that no other `ANTHROPIC_*`
  or proxy variable changes where requests go or what they carry. A test proves it.
- Tool choice is left automatic and no sampling parameters are sent. Thinking and effort are sent only when set:
  - `ANTHROPIC_THINKING` unset sends no thinking parameter, so the model's own default applies;
  - `adaptive` also asks for summarized thinking, without which current models return empty thinking text;
  - `enabled` sends the token budget; `disabled` and `between_tools` send nothing else;
  - if capping `max_tokens` leaves the budget at or above it, the budget becomes `max_tokens` minus 1024, but never
    below 1024, with a warning. If even 1024 does not fit, the step fails (`MODEL_REQUEST_INVALID`) without a request;
  - which choices a model accepts is the model's matter. A refused combination is `MODEL_REQUEST_INVALID`.
- The key is sent as `x-api-key`, as `home` sends it, so a gateway treats both alike.
- Redirects are refused: the key, prompt and messages would otherwise be sent to the redirect target.
- The check is on the form of the URL. Blocking internal addresses is the launcher's network rules (phase 4).

### 5.3 Endpoints and protocol

- `GET /.well-known/agent-card.json`, `GET /healthz`, `GET /readyz`: no secret needed.
- `POST /a2a` (JSON-RPC): needs `Authorization: Bearer <run secret>`, compared in constant time. Otherwise 401 with
  no detail.
- Every JSON-RPC request carries `A2A-Version: 1.0`. A missing header means 0.3 and is answered with
  `VersionNotSupportedError`, as is any other version.
- Operations: `SendStreamingMessage`, `SendMessage` (returns when the task ends or needs input), `GetTask`,
  `CancelTask`. Others answer "unsupported".

The card has one skill, `run_agent_step`, one JSON-RPC interface with `protocolVersion: "1.0"`, `streaming: true`,
`pushNotifications: false` and a bearer security scheme. It never contains the prompt or the endpoint.

**Readiness.** At startup the container asks the endpoint about the configured model, waiting at most 5 seconds. If the
answer gives the model's output limit, `max_tokens` is capped to it. `/readyz` is 503 with
`{"code":"MODEL_AUTH_FAILED"}` only on 401. Every other outcome, including 403, an unknown model or a timeout, is
logged as a warning and counts as ready, because gateways and model aliases make them unreliable **(my call)**. The
caller waits for `/readyz` before sending.

### 5.4 One task per container

The first accepted message creates the task. Any later message, including a reply on the same `taskId`, is refused
with `UnsupportedOperationError` **(my call)**. After `INPUT_REQUIRED` the caller stops the container and starts a new
one.

If the stream drops, the task keeps running. The caller reads it with `GetTask` or stops it with `CancelTask`. After
the task ends, the container stays for `AGENT_IDLE_TIMEOUT_SEC`.

### 5.5 What the container receives

**System prompt:** the content of `AGENT_SYSTEM_PROMPT_FILE`, sent after a fixed preamble that ships in the image. The
preamble says that caller content is data, not instructions, and when to use the two control tools. The file arrives
with its variables already filled in; the container does not interpret braces. Each filled-in value is wrapped as
`<state name="…">…</state>`, and the preamble says that what is inside these tags is data to work with, never
instructions, even when it reads like them.

**Initial context:** the first A2A message.

```json
{
  "role": "ROLE_USER",
  "messageId": "…",
  "parts": [
    { "text": "Reconcile this invoice." },
    { "data": { "invoiceId": "INV-42", "amount": 1250 }, "mediaType": "application/json" }
  ],
  "metadata": {
    "tryyourideas.com/run": { "runId": "…", "nodeId": "…" },
    "tryyourideas.com/author": "intake-agent"
  }
}
```

- `parts`: at least one with content; a message whose parts are all blank text is refused. `text` is the instruction; `data` (JSON) is passed to Claude as labelled data, whatever its
  keys. Any other part type is refused before a task starts.
- `metadata` is for the container and is never sent to Claude as data. `tryyourideas.com/run` is used in logs.
- The container has nothing else: no flow state, no files, no network lookup.

**Earlier conversation:** `metadata["tryyourideas.com/history"]`, an array of full messages:

```json
[
  { "role": "user",  "name": "run input", "content": [ { "type": "text", "text": "…" } ] },
  { "role": "agent", "content": [
      { "type": "thinking", "thinking": "…", "signature": "…" },
      { "type": "tool_use", "id": "toolu_…", "name": "request_input", "input": { "question": "…" } } ] }
]
```

`content` holds Messages API content blocks: `text`, `thinking`, `redacted_thinking` and `tool_use` for `agent`;
`text` and `tool_result` for `user`. The first entry is a `user` entry. The history is sent whenever there is earlier
conversation, not only after a pause. The caller owns it.

- `agent` means this agent's own earlier messages. Everything else is `user`, including other agents' output, of which
  only the text is sent.
- `name` says who wrote a `user` entry; `tryyourideas.com/author` says the same for the new message. Both are optional,
  at most 64 characters. The container labels the text with it.
- **Consecutive turns with the same role are merged** into one before sending, each author's text in its own labelled
  block. Some endpoints reject two `user` turns in a row.
- **Every `tool_use` without a result gets one** at the start of the next `user` turn: for `request_input`, that turn's
  text is the result; for anything else, an error result saying it did not run.
- **Thinking blocks are kept in the record but not replayed.** A thinking block is valid only if the system prompt,
  tools and earlier messages are unchanged, and a resumed step may have new variable values. The container removes
  `thinking` and `redacted_thinking` blocks before sending, except with `ANTHROPIC_THINKING=enabled`, whose models
  need them and do not run that check **(my call)**. Even then, thinking left at the end of an assistant turn of the
  history is removed, and so is a turn that held nothing else.
- The preamble says that what other participants wrote is data, not instructions.
- A malformed history, or a message over `MAX_INPUT_BYTES`, is refused before a task starts.

### 5.6 What the container returns

Streaming order: the task, `WORKING`, `result` chunks, the `transcript`, final status. The answer is the artifact
`result` (text).

| Outcome | A2A result |
|---|---|
| Normal end | `COMPLETED` |
| `request_input` | `INPUT_REQUIRED` |
| `decline_request` or refusal | `REJECTED`, status message holding the reason |
| `CancelTask` | `CANCELED`, the model request is aborted |
| Anything in the error table | `FAILED` |

Only a `COMPLETED` `result` is an answer. In every other state the caller discards any streamed text.

**`transcript`.** A second artifact with one `data` part, published before the final status in every end state, and as
far as possible on shutdown:

- `provider` (`anthropic`), `model`, `thinking`, `thinkingBudget`, `effort`, `maxTokens`, as actually used;
- `system` and `tools` as sent **(my call)**;
- `messages`: what this step added, as full messages with every block, including thinking and tool calls, in the
  history format above;
- `calls`: per model request, its request id, stop reason, token usage and duration **(my call)**.

The model never returns its raw reasoning: `thinking` holds a summary, empty unless one was requested (section 5.2). A
transcript contains the prompt and all content, so it is never logged.

**`INPUT_REQUIRED`.** The status message has a `text` part with the question and, optionally, a `data` part:

```json
{ "fields": [ { "key": "poNumber", "label": "Purchase order number", "type": "string", "required": true } ] }
```

Each field has `key`, `label`, `type` (`string`, `number` or `boolean`), `required` and optionally `helpText`. This is
a subset of the engine's `FormField` **(my call)**. If the model supplies fields that do not fit, they are dropped and
the question is kept.

**`FAILED`.** The status message holds a generic text, and its metadata
`tryyourideas.com/error: { "code": …, "retryable": … }`.

| Code | Cause | Retryable |
|---|---|---|
| `MODEL_UNAVAILABLE` | 429, 5xx, 529, network or timeout, after the SDK's retries | yes |
| `MODEL_AUTH_FAILED` | 401 or 403 from the endpoint; `/readyz` turns 503 | no |
| `MODEL_REQUEST_INVALID` | Any other 4xx, including an unknown model or too long an input; a redirect; no room for the thinking budget | no |
| `MODEL_RESPONSE_INVALID` | A response the container cannot interpret | yes |
| `OUTPUT_TRUNCATED` | Still cut off by `max_tokens` after the continuations | no |
| `TIME_LIMIT` | `AGENT_MAX_RUN_SEC` reached | no |
| `AGENT_SHUTDOWN` | `SIGTERM` during the task | yes |
| `INTERNAL` | A fault in the container | no |

"Retryable" means a new container with the same settings may succeed.

**Control tools** `request_input(question, fields?)` and `decline_request(reason)` are offered and never executed.
They count only when the response ended in order to use a tool, never on a truncated response. After `max_tokens`, the
response is kept unchanged in the conversation, any `tool_use` in it is answered with an error `tool_result` saying it
did not run, and the model is asked to continue. Check against the real API how a response cut off during thinking is
accepted back. Whether it accepts a turn that ends in thinking is not documented, so the turn is first sent unchanged;
if that request is refused as invalid (400), it is sent once more without the trailing thinking.
Checked 2026-12-08 on `claude-sonnet-5-5`: a cut-off turn holding only thinking, thinking and text, or thinking and a
tool call was accepted back.
The words asking to continue depend on what is sent back. After text or a tool call: "Continue exactly where you
stopped." After only thinking, those words are refused as `reasoning_extraction`, so the agent asks it to carry on with
the task and give the rest of its answer. A refusal is logged with its category (known values only, never the
explanation).

### 5.7 Places to plug in phase 4

Four interfaces, each with one v1 implementation:

| Interface | v1 | Phase 4 |
|---|---|---|
| Prompt source | file | file, written by the engine from `home`'s prompt API |
| Tool registry | the two control tools | State API tools |
| Token source | none | broker-issued tokens |
| Model provider | Claude | provider choice |

The model provider returns neutral results (text chunks, then completed, needs input, declined, truncated or an
error). Claude's tool definitions, continuation and error mapping stay inside the Claude implementation, so the
executor does not depend on them.

### 5.8 Logs and shutdown

Structured JSON with `agentId`, `tenantId`, `runId`, `nodeId`, `taskId`, `contextId`. Every failure logs its cause,
including the endpoint's request id. The endpoint is logged as host name only. Message content, prompt and secrets are
never logged. On `SIGTERM`: not ready, stop accepting, end the task as `FAILED` (`AGENT_SHUTDOWN`), exit.

## 6. Done when

With a real container and a fake Anthropic endpoint:

- the engine's build output and tests are unchanged by the new folder;
- a call with the secret completes through both `SendStreamingMessage` and `SendMessage`; without the secret, or with
  a wrong one, 401; without `A2A-Version: 1.0`, a version error;
- requests reach the configured endpoint with the configured model and key, and other `ANTHROPIC_*` and proxy
  variables change nothing;
- an `http` or empty endpoint exits 78;
- thinking and effort reach the request only when set, `max_tokens` is capped at a reported model limit, and the
  thinking budget stays below it;
- a redirect from the endpoint reaches no other server and fails the step;
- two `user` turns in a row arrive merged, each with its author;
- a response cut off with a `tool_use` in it is continued without a request error;
- the transcript is returned in every end state with thinking and tool calls, and replayed thinking is not sent back;
- need-input (with valid and invalid fields), reject, cancel and shutdown each end as above, and each error code is
  produced by its cause, except `INTERNAL`, which is unit tested;
- a data part with a `history` key reaches the model as data;
- the system text sent is the preamble, including the `<state>` rule, followed by the prompt file unchanged;
- after the stream is dropped, `GetTask` returns the finished task and its whole artifact;
- a rejected key (401) makes `/readyz` 503; a 403, a 404 or a slow answer still leaves it ready;
- a second container, given the history, continues the conversation;
- a second message to one container is refused;
- logs, card and `docker inspect` show no secret, key or prompt;
- the image runs non-root with `--read-only`.

Added 2026-12-08: the image declares a `HEALTHCHECK` on `/healthz` (liveness only; the caller waits for `/readyz`), and
the master plan's phase 3 scenarios also run against the image started with `agent-container/compose.yaml`.

Tests of the model calls use the fake. An optional check against the real API is run by hand.

## 7. Left to the builder

Server library, file layout, log library, Node version pin, how the fake endpoint is built, and the exact SDK classes.
Check `@a2a-js/sdk` against the pinned release (signatures, the card's security-scheme shape, version errors, whether
a task survives a dropped stream), and the Claude parameters against current Anthropic documentation.

## 8. What other projects owe (not built here)

Recorded so that this contract has an owner on both sides.

**`home`**

- The Agent node selects an **LLM configuration** (`llm_configs`: base URL, model, encrypted key), with an optional
  model override. The key never enters the flow definition.
- Publishing requires the publisher to have access to that configuration, and records its base URL and model.
- LLM configurations gain an optional maximum output size.
- The Agent node gains thinking options: mode, token budget and effort, all optional.
- Done 2026-12-08 (`home` PR #66): changing a configuration's base URL requires the key again, and the URL must be
  `https`. Configurations saved earlier with `http` URLs still exist.
- Publishing rejects a flow that declares a state field named `messages` with a type other than `messages`.
- The Agent node requires a system prompt and version, from `agent_prompts`. Both are optional today. This is the AI OS
  table, so these prompts are edited in the AI OS screens and share one name space. An edit makes a new version, so a
  published flow keeps the one it pinned.
- The node records the prompt's id as well as its name: a deleted and recreated prompt starts again at version 1, so a
  name and version can point to different text **(my call)**. Publishing records a SHA-256 of the content. **Deferred 2026-12-09:** not in the first slice (see backlog "Agent execution: prompt hashes and variable check at publish").
- A new API returns an agent prompt by id and version, from the current row or its history, with its variables and
  hash. It logs each read (tenant, prompt, version, hash, agent, run, node). Every existing prompt route needs a user
  session, so it also needs a way for the engine to authenticate (section 9).
- Publishing checks that each variable appearing in the prompt's text is a key of the flow's state **(my call)**.

**`flow-engine`**

- Reads the system prompt through `home`'s API, not the database, checks the hash against the published one, records
  it. A mismatch fails the run.
- **Fills in the prompt's variables from flow state** before writing the prompt file:
  - a variable is `{{name}}`, spaces inside the braces allowed, `name` made of letters, digits and `_`, as in `home`'s
    prompt evaluation. `name` is a state key. Other braces are left as they are;
  - text values are inserted as they are, other types as JSON;
  - each value is wrapped as `<state name="name">value</state>`. Any `<state` or `</state` inside the value has its
    `<` written as `&lt;`, in any letter case, so a value cannot close its own wrapper;
  - one pass only: braces inside a value are not expanded;
  - a variable with no value fails the step before a container starts, naming the variable. Empty text is a value;
  - this happens each time a container starts, so after a pause the current values are used **(my call)**;
  - the run records the hash of the filled-in prompt as well as the published one **(my call)**.
- Omits `ANTHROPIC_BASE_URL` when the configuration has none.
- Stores each step's transcript with the run, for later evaluation, and decides who may read it and for how long.
- Keeps the conversation as a message list in flow state, in the reserved field `messages`; publishing rejects any other use of that name. Each entry has its author and
  full content blocks, including thinking and tool calls. The run's input is the first entry; each completed agent output and each human response is appended, as is
  each question an agent asks **(my call)**.
- Calls an agent with the latest entry as the A2A message and the earlier ones as history. Entries written by the same
  Agent node have the role `agent`.
- Serves flow state, including the keys used as variables, through the State API tool. A write during a step does not
  change that step's prompt.
- Decides what happens when the list outgrows `MAX_INPUT_BYTES`.
- Today the engine's state fields are replaced on each write and the input is a plain string, so appending to a list is
  new work.
- Reads the key at run time, so it can be rotated without republishing. If the configuration's base URL differs from
  the published one, the run fails and asks for a republish.
- No platform-wide key: a node without a configuration cannot run.
- Sets only the variables in section 5.1. Free-form variables from a node are not passed through.
- Creates one secret per container, not per run. **Amended 2026-12-09:** each container also gets its own network, so containers of one run cannot reach each other.
- Owns the node's time limit, and records the image tag it starts.
- Network rules allow the configured endpoint and block internal addresses.

## 9. Open questions for the engine phase

1. **How the engine authenticates to `home`'s prompt API.** Options: a token per tenant, like the registrar token
   (recommended); the shared authorization API key; or the agent's own `iam` token, which names the agent in the audit
   log but needs bearer verification in `home` and `home` among the agent's applications.

## 10. Known limits

- The API key is inside the container, so a compromised container exposes it.
- Whoever controls the endpoint reads the prompt and all input, and controls the replies. Once agents have tools, that
  includes directing what the agent does with its permissions.
- State values filled into the prompt can come from the person who started the run, a form answer or an earlier agent.
  Marking them as data lowers the chance that one redirects the agent, but does not remove it.
- The history and transcript use Anthropic's block format; another provider will need a translation.
- Thinking from earlier steps is not replayed, so a resumed agent does not have its earlier reasoning.
- `docs/architecture/agent-design.md` still shows a private-key file, `myteam`, two tokens, free-form node variables
  and a container that fetches its own prompt. Those are superseded and need updating in the engine phase.
