# Agent container v1 — design

**Date:** 2026-12-07. **Status:** awaiting approval. **Branch:** `feat/agent-container-v1`.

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
- Continue after a pause in a new container, from the history the caller sends.
- Accept only the caller that started the container.
- Leave clear places to plug in the engine features of phase 4.

**Non-goals (v1)**

- Registry registration and heartbeats.
- Broker tokens, loading prompts from `home`, State API tools, providers other than Claude (all phase 4).
- The HTTP+JSON binding, push notifications, durable task stores, several replicas, per-caller rate limits.
- Images, PDFs and URL parts; domain tools; calling other agents.
- Starting containers, networks or egress control (the launcher is `flow-engine`'s).

**Anti-goals** — failure even if it works

- A private key, run secret or API key appearing in logs, the agent card, an error, or anything sent to the model.
- The container keeping state that a replacement container would need.
- Having to rewrite the executor to add a phase 4 feature.

## 3. Constraints

- TypeScript on a pinned Node LTS image; `@a2a-js/sdk` (1.3.0 on 2026-12-07), `@anthropic-ai/sdk`, `zod`.
- Vitest for tests. Docker image. Every setting declared in `agent-container/.env.example`.
- **Location:** `flow-engine/agent-container/`, with its own `package.json`, lockfile, `tsconfig.json`, tests and
  Dockerfile. The image is built from that folder alone, so it holds no engine code or dependencies.
- **No imports across the boundary:** the container never imports engine code, and the engine never imports the
  container's. This keeps it possible to move the folder out later.
- **Engine build:** add `agent-container` to the `exclude` of the engine's `tsconfig.json` and `tsconfig.build.json`
  (the latter replaces the former's list). The engine's build output must be unchanged, because deployment runs
  `dist/src/main.js`. Check that the engine's lint and tests do not pick the folder up either.
- **Releases** are shared: a container-only `feat:` commit also raises the engine's next version.
- Non-root, works with a read-only root filesystem, nothing secret in the image.
- Decisions already taken: D1 (no private key in the container), D13 (one network per run),
  `ADR-agent-engine-to-container-secret`. ADRs are in `web/docs/architecture/next/adrs`.

## 4. Approaches

| Approach | Trade-off |
|---|---|
| **A. Only what an engine step needs (chosen)** | Smallest and soonest. Standalone use needs more work later. |
| B. The full 2026-11-09 design without registration | Ready for standalone use, but much of it has no caller, and some cannot work in a container that lasts one step. |

A was chosen on 2026-12-07. It supersedes "the container's v1 stays as designed" (2026-12-01). The 2026-11-09 design
(`docs/backlog/agent-container.md`) stays the reference for how Claude's outcomes map onto A2A.

## 5. Behaviour

### 5.1 Settings

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `AGENT_ID` | yes | | `<name>-v<MAJOR>-<MINOR>-<PATCH>`, `^[a-z][a-z0-9-]{2,62}$` |
| `TENANT_ID` | yes | | Logs and card |
| `AGENT_DESCRIPTION` | yes | | Card description, 1 to 1,000 characters **(my call)** |
| `AGENT_SYSTEM_PROMPT_FILE` or `AGENT_SYSTEM_PROMPT` | exactly one | | The prompt |
| `A2A_RUN_SECRET_FILE` | yes | | File holding the one-time secret, at least 32 characters **(my call)** |
| `ANTHROPIC_API_KEY_FILE` | yes | | File holding the key **(my call:** a file, not a variable**)** |
| `ANTHROPIC_MODEL` | no | `claude-sonnet-5-5` | |
| `ANTHROPIC_MAX_TOKENS` | no | `8192` | |
| `MAX_CONTINUATIONS` | no | `2` | Continuations after `max_tokens` |
| `PORT` | no | `8080` | |
| `PUBLIC_BASE_URL` | yes | | Address the caller uses, e.g. `http://agent-<run>:8080`. `http` is allowed because the network is private to the run |
| `MAX_INPUT_BYTES` | no | `1048576` | Whole first message, history included **(my call)** |
| `AGENT_IDLE_TIMEOUT_SEC` | no | `120` | Exit if no task arrives, and after the task ends **(my call)** |
| `AGENT_MAX_RUN_SEC` | no | `900` | Longest a task may run **(my call)** |
| `NUXT_ADD_DEBUG_LOGS` | no | `false` | Trace logs, workspace convention |

A bad or missing setting ends the process with exit code 78, naming the variable and never its value.

### 5.2 Endpoints

- `GET /.well-known/agent-card.json`, `GET /healthz`, `GET /readyz`: no secret needed.
- `POST /a2a` (JSON-RPC): needs `Authorization: Bearer <run secret>`, compared in constant time. Otherwise 401 with
  no detail.
- Operations: `SendStreamingMessage`, `SendMessage`, `GetTask`, `CancelTask`. Others answer "unsupported".

The card has one skill, `run_agent_step`, one JSON-RPC interface, `streaming: true`, `pushNotifications: false` and a
bearer security scheme. It never contains the prompt.

### 5.3 One task per container

The first accepted message creates the task. Any later message, including a reply on the same `taskId`, is refused
**(my call)**. After `INPUT_REQUIRED` the caller stops the container and starts a new one.

### 5.4 Input

- `text` parts: the instruction.
- `data` parts (JSON): passed to Claude as labelled data. The engine's `runId` and `nodeId` are read for logs.
- Any other part type is refused before a task starts.

**History after a pause (my call):** one `data` part shaped
`{ "history": [ { "role": "user" | "agent", "text": "..." } ] }`. The container turns it into earlier turns, then adds
the new message. It is not passed to Claude as data a second time. The pending question appears as an `agent` turn and
the person's answer is the new message, so no tool-call ids need to survive. The engine owns the history.

### 5.5 Claude and task states

The system prompt is a fixed preamble followed by the agent's prompt. The preamble says that caller content is data,
not instructions. Two control tools are offered and never executed: `request_input(question, fields?)` and
`decline_request(reason)`.

| Outcome | A2A result |
|---|---|
| Normal end | artifact `result` (text), `COMPLETED` |
| `request_input` | `INPUT_REQUIRED`: question as text, fields as data |
| `decline_request` or refusal | `REJECTED` with a reason |
| `max_tokens` | continue up to the limit, then `COMPLETED` with `truncated: true` |
| `CancelTask` | `CANCELED`, the Claude request is aborted |
| Claude error after the SDK's retries | `FAILED`, a generic message and an error reason |
| `AGENT_MAX_RUN_SEC` reached, or shutdown | `FAILED` |

Streaming order: the task, `WORKING`, artifact chunks, final status. If Claude writes text before a control tool, the
status decides the outcome and the caller discards the partial text.

### 5.6 Places to plug in phase 4

Four interfaces, each with one v1 implementation:

| Interface | v1 | Phase 4 |
|---|---|---|
| Prompt source | environment or file | `home`, by name and version |
| Tool registry | the two control tools | State API tools |
| Token source | none | broker-issued tokens |
| Model provider | Claude | provider choice |

### 5.7 Logs and shutdown

Structured JSON with `agentId`, `tenantId`, `runId`, `nodeId`, `taskId`, `contextId`. Every failure logs its cause,
including Anthropic's request id. Message content, prompt and secrets are never logged. On `SIGTERM`: not ready, stop
accepting, abort the task as `FAILED`, exit.

## 6. Done when

With a real container and a fake Anthropic endpoint:

- the engine's build output and tests are unchanged by the new folder;
- a call with the secret streams a `COMPLETED` task; without it or with a wrong one, 401;
- need-input, reject, cancel, model failure, time limit and shutdown each end in the state above;
- a second container, given the history, continues the conversation;
- a second message to one container is refused;
- logs, card and `docker inspect` show no secret or key value;
- the image runs non-root with `--read-only`.

Tests of the Claude calls use a fake. An optional check against the real API is run by hand.

## 7. Left to the builder

Server library, file layout, log library, Node version pin, how the fake Anthropic endpoint is built, and the exact
SDK classes. Check `@a2a-js/sdk` signatures and the card's security-scheme shape against the pinned release, and the
Claude parameters against current Anthropic documentation.

## 8. Known limits, for phase 4

- The Anthropic key is inside the container, so a compromised container exposes it.
- The history format carries text only; tool results will need more.
- `docs/architecture/agent-design.md` still shows a private-key file, `myteam` and two tokens. Those are
  superseded and need updating in the engine phase.
