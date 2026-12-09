# Agent design — A2A interface for flow-engine Agent nodes

**Status:** draft from brainstorming (2026-11-13), not yet approved. Piece 1 (engine core) and piece 2
(harness + Dockerfile) of the Agent Node work, on branch `feat/agent-node`.

**Reads with:**
- [`A2A-specs.md`](A2A-specs.md) — what the A2A protocol requires (this document applies it).
- [`../../../docs/architecture/agent-identity-and-authorization.md`](../../../docs/architecture/agent-identity-and-authorization.md)
  — identity, registration, `iam` session, tokens (workspace-level doc).
- [`application-architecture.md`](application-architecture.md), [`data-architecture.md`](data-architecture.md)
  — current engine architecture.

**Convention.** Items marked **(decision)** were stated by the product owner. Items marked **(guess)**
are proposals made while drafting and need confirmation. Section 15 lists the open questions.

## 1. Summary

The `llm` node is replaced by an **Agent node**. When a graph reaches it, flow-engine starts a Docker
container running a custom **agent harness** and talks to it over **A2A v1.0**:

- the **engine is the A2A client**, the **harness is the A2A server** (one container per node execution);
- the agent is configured through **environment variables** set from the Agent Definition node, plus a
  **mounted private-key file**;
- the system prompt is fetched by **name and version** from the tenant's simple-ai-os data;
- the agent reads and writes graph state through a **tool** backed by a **new authenticated engine API**;
  writes are **buffered** and committed only if the node succeeds;
- every call to another service carries the agent's **authentication and authorization tokens**, issued by
  `iam` for the scopes of its `myteam` profile.

This document defines the interface between the engine and the harness, the harness's internal
interfaces, and the container contract.

## 2. Why A2A at this boundary

A2A is chosen **(decision)** because the thing in the container is an independent agent that reasons,
may need clarification, and may run long. Its internals (prompt, tools, model) must stay opaque to the
engine, and the same harness image should be callable by anything that speaks A2A later (other
flows, other tenants' orchestrators). A plain function call or MCP tool would not carry the task
lifecycle (`INPUT_REQUIRED`, cancel, streaming) that the engine already needs for form pauses and live
progress.

MCP is still used **inside** the harness for the agent's own tools **(guess)**; the state tool is one of
those tools.

## 3. Topology

```mermaid
flowchart LR
    subgraph Engine["flow-engine (worker_thread per run)"]
        Interp["GraphInterpreter\n(agent node handler)"]
        Exec["AgentNodeExecutor"]
        Reg["AgentRegistry\n(tenant schema, encrypted keys)"]
        Launch["ContainerLauncher\n→ bash script → docker CLI"]
        A2AC["A2aClient"]
        StateApi["Agent State API\n(HTTP, authenticated)"]
        Buf["WriteBuffer\n(per node execution)"]
        Interp --> Exec
        Exec --> Reg
        Exec --> Launch
        Exec --> A2AC
        StateApi --> Buf
        Exec --> Buf
    end

    subgraph Container["Agent container (one per node execution)"]
        A2AS["A2A server\n(JSON-RPC + SSE)"]
        AgentExec["AgentExecutor"]
        Prompt["PromptLoader"]
        Iam["IamSession\n(private key file)"]
        Tools["Tools: state_get / state_set / ... "]
        Llm["LlmClient"]
        A2AS --> AgentExec
        AgentExec --> Prompt
        AgentExec --> Llm
        AgentExec --> Tools
        Prompt --> Iam
        Tools --> Iam
    end

    IAM[("iam")]
    MYTEAM[("myteam")]
    AIOS[("simple-ai-os prompts\n(in home)")]
    EXT[("External services")]

    Launch -- "docker run" --> Container
    A2AC -- "A2A: SendStreamingMessage" --> A2AS
    Tools -- "HTTP + tokens" --> StateApi
    Iam -- "key-based session, scopes from profile" --> IAM
    IAM -. "profile/scopes" .-> MYTEAM
    Prompt -- "name + version, tokens" --> AIOS
    AgentExec -- "tokens" --> EXT
```

One engine run may contain several agent nodes; each gets its own container, task and write buffer.

## 4. Responsibilities

| Concern | Owner |
|---|---|
| Graph walk, checkpointing, HITL pause/resume | Engine (`GraphInterpreter`, unchanged in principle) |
| Agent definition, keys | Engine **AgentRegistry** (encrypted private key) **(decision)** |
| Starting/stopping the container | Engine → **bash script wrapping `docker`** **(decision)** |
| Task, streaming, cancel | A2A between engine (client) and harness (server) |
| System prompt content | simple-ai-os data, fetched by the harness by name + version **(decision)** |
| LLM calls, tool loop | Harness (opaque to the engine) |
| State access | Harness tool → engine State API; writes buffered **(decision)** |
| External-resource authorization | The called services, via the agent's tokens **(decision)** |

## 5. Engine-side interfaces (TypeScript sketch)

These replace `LlmProviderPort`/`FakeLlmProvider` for agent nodes. Names are proposals **(guess)**.

```ts
// Node definition (replaces LlmNodeData / type: 'llm')
export interface AgentNodeData {
  label: string;
  agentId: string;                  // key into AgentRegistry
  systemPrompt: { name: string; version: number };   // resolved by the harness
  image?: string;                   // default: the platform harness image
  llm: { provider: 'anthropic' | 'openai' | 'google'; model: string; temperature: number };
  env?: Record<string, string>;     // extra non-secret env vars set in the node UI
  inputTemplate?: string;           // text sent as the first A2A message; default: state.input
  timeoutMs?: number;
  stateAccess?: { read?: string[]; write?: string[] };  // optional allow-list of state keys (guess)
}

export interface AgentRegistryPort {
  get(tenantSchema: string, agentId: string): Promise<AgentRecord>;  // decrypts private key
}
export interface AgentRecord {
  agentId: string; publicKey: string; privateKey: Buffer; // never logged
  profileRef: string;  // myteam profile id
}

export interface ContainerLauncherPort {
  start(spec: ContainerSpec): Promise<RunningContainer>;   // waits for the Agent Card
  stop(handle: RunningContainer, reason: 'completed' | 'failed' | 'canceled' | 'timeout'): Promise<void>;
}
export interface RunningContainer { name: string; a2aBaseUrl: string; }

export interface AgentClientPort {   // thin wrapper over an A2A client SDK
  runTask(c: RunningContainer, req: AgentTaskRequest): AsyncIterable<AgentEvent>;
  cancel(c: RunningContainer, taskId: string): Promise<void>;
}
export type AgentEvent =
  | { kind: 'token'; text: string }                                   // from artifact/status updates
  | { kind: 'input_required'; taskId: string; contextId: string; prompt: string; fields?: FormField[] }
  | { kind: 'completed'; taskId: string; output: string }
  | { kind: 'failed'; taskId: string; reason: string };

export interface WriteBufferPort {   // per (runId, nodeId, attempt)
  stage(key: string, value: unknown): void;     // validated against stateSchema
  commit(): Record<string, unknown>;            // returned as the LangGraph node update
  discard(): void;
}
```

The agent-node handler in `buildNodeHandler` becomes: *resolve record → start container → run task →
forward tokens → on `completed` return `{ output, ...writeBuffer.commit() }`; on any other outcome
`discard()` and throw / interrupt.* Because the node's return value **is** the LangGraph state update,
"buffered writes committed on success" costs nothing extra: staged writes are simply merged into the
object the handler returns **(guess)**.

**Behaviour change required:** the interpreter currently collects `token` events in an array and yields
them only after `compiled.invoke()` returns. Live A2A streaming needs the handler to push tokens out as
they arrive (e.g. a callback or `AsyncIterable` bridge to the worker's `postMessage`). This is part of
the engine-core work.

## 6. Mapping a node execution onto A2A

### 6.1 Calls
The engine calls **`SendStreamingMessage`** (JSON-RPC over HTTP, SSE) **(guess)** — it gives live tokens
and a clean task lifecycle while the worker thread stays alive anyway. Push notifications are **not**
needed: the container lives only as long as the node, and the engine holds the stream. Polling
(`GetTask`) is the fallback if the stream drops.

| Concept | Mapping |
|---|---|
| One agent-node execution | One A2A **Task** |
| One engine run (`runId`) | One A2A **`contextId`** per agent id **(guess)** (a fresh container per node means the context lives in the engine) |
| `taskId` | Server-generated by the harness; persisted by the engine in the checkpoint so a resume can reference it |
| First message | `ROLE_USER`; parts: `text` = rendered `inputTemplate`; `data` (`application/json`) = `{ runId, nodeId, tenant, stateApiUrl, stateKeys }` |
| Response `Task` | Required first event of the stream |

### 6.2 Task states → engine behaviour

| A2A state | Engine behaviour |
|---|---|
| `SUBMITTED` / `WORKING` | Emit progress; keep stream open |
| artifact/status text chunks | Forward as `token` events (existing `WorkerMessage` → `pg_notify`) |
| `COMPLETED` | Final artifact text → node `output`; **commit** write buffer; stop container |
| `INPUT_REQUIRED` | **(decision)** Map to the existing form pause: the engine writes an inbox task (`InboxTaskPort`), marks the job `waiting`, and **stops the container**. On resume it starts a **new** container and sends a **new task in the same `contextId`** with `referenceTaskIds` and the submitted values, **replaying the stored history**. See §6.4 |
| `AUTH_REQUIRED` | Fail the node **(guess)** — credentials are provisioned by registration, not interactively |
| `FAILED` | **Discard** buffer; fail node with the status message |
| `REJECTED` | Discard buffer; fail node (the agent said the request is out of scope) |
| `CANCELED` | Discard buffer; end node as canceled |
| Stream drops / container exits unexpectedly | Discard buffer; fail node with container exit code (no partial commit) |
| Timeout | Engine calls `CancelTask`, then `stop(timeout)` via the script; discard buffer |

### 6.4 Pause and resume: stop the container, replay history into a new one (decision)

No container stays alive while a human is deciding. A pause can last days, and the engine already has a
durable pause mechanism (LangGraph `interrupt()` + `PostgresSaver`, see ADR-0004).

**On `INPUT_REQUIRED` (pause):**
1. The engine reads the interrupted task's status message, which carries the question and, optionally,
   the requested fields. It maps them to the existing `FormInterruptPayload` **(guess)**.
2. It persists a **pause record** in the node's checkpointed state: `taskId`, `contextId`, the
   conversation history (messages and tool results exchanged so far, as returned by `GetTask` with full
   `historyLength`), the staged writes, and the agent/prompt/image identifiers that were used.
3. It stops the container through the launch script and removes the temporary key and env files.
4. It writes the inbox task and marks the job `waiting` (as for a form node).

**On resume:**
1. The engine starts a **new container** from the registry record. The prompt name and version come from
   the node definition, so the same prompt version is used as before, even if a newer one has since been
   published.
2. It sends a **new task** (a new `taskId`) in the **same `contextId`**, with `referenceTaskIds` pointing at
   the interrupted task. The message carries the submitted values as a `data` part and the stored history
   as context **(guess: the history is passed in the `data` part or the message `history`; confirm what the
   SDK supports)**.
3. The harness rebuilds the model conversation from that history and continues.

**Consequences and rules (guesses unless noted):**
- A2A allows only terminal-state immutability: the interrupted task is **not** reopened. The pause is
  represented on the engine side as "node waiting"; the old A2A task is treated as finished from the A2A
  point of view, and the follow-up is a new task, matching the protocol's follow-up rule.
- The harness must be able to **rebuild its conversation from the replayed history alone** and keep no
  state outside the container. That is a requirement on the harness (stateless between tasks).
- **Staged state writes survive the pause**: they are saved in the pause record and restored into the new
  node attempt's write buffer, so the agent still reads its own earlier writes. They are still **not
  committed** to graph state until the node completes. A failed or canceled node after a resume discards
  them. (Open question Q10 confirms this.)
- History can contain sensitive data: it is stored in the tenant schema alongside the checkpoint and
  covered by the same retention policy. Tokens and key material must never be part of the stored history.
- Replay cost grows with history size, so a maximum history size (and truncation/summarization policy) is
  needed (Q6).
- The same mechanism handles a worker crash mid-node: the node can be re-run from the last pause record or
  from scratch.

### 6.3 Output
Deliverables go in **Artifacts**, chatter in Messages. The harness returns one artifact `result`
(`text/plain` or `application/json`) as the node `output`. Large or structured outputs are written to
**state** through the state tool, not packed into the artifact. Streamed chunks use
`TaskArtifactUpdateEvent` with `append`/`lastChunk`.

## 7. Harness (A2A server) design

### 7.1 Responsibility statement
"The harness runs one configured agent for the flow-engine so that a graph node can delegate a step to
an LLM-driven agent that reads/writes run state and calls services under its own identity."

### 7.2 Skills
One skill, since the agent's behaviour is defined by its system prompt, not by the skill list:

| Field | Value |
|---|---|
| `id` | `run_agent_step` |
| `description` | Runs the configured agent on the supplied input and run context; returns the agent's result as an artifact and may update run state through the state API. |
| Input | `text` (instruction/input) + `data` part `{ runId, nodeId, tenant, stateApiUrl, stateKeys }` |
| Output | artifact `result` (`text/plain` or `application/json`) |
| Pattern | streaming; blocking `SendMessage` also supported |
| Cancelable | yes |
| Latency | seconds to minutes |

### 7.3 Interface

```ts
// Inside the container
export interface AgentExecutorPort {
  execute(ctx: RequestContext, bus: EventBus): Promise<void>;  // publishes Task first, then updates
  cancel(taskId: string, bus: EventBus): Promise<void>;
}
export interface PromptLoaderPort {
  load(name: string, version: number): Promise<{ content: string; variables: string[] }>;
}
export interface IamSessionPort {
  /** Signs a challenge with the mounted private key, returns auth + authz tokens for the profile scopes. */
  open(): Promise<{ authToken: string; authzToken: string; expiresAt: Date }>;
  headers(): Promise<Record<string, string>>;   // refreshes before expiry
}
export interface StateToolPort {
  list(): Promise<string[]>;
  get(keys: string[]): Promise<Record<string, unknown>>;
  set(key: string, value: unknown): Promise<void>;          // staged by the engine, not committed
}
```

The harness is built on the official A2A SDK for TypeScript (`@a2a-js/sdk`) **(guess; the language
follows the workspace rule "use TypeScript")** with an `AgentExecutor` that publishes the Task first and
then status/artifact updates, mapping missing input to `INPUT_REQUIRED`. Check the SDK's current class
names — they changed in 1.0.

### 7.4 Startup sequence
1. Read env vars and the key file; fail fast (exit non-zero, no secrets in logs) if anything is missing.
2. Open the `iam` session with the private key for the profile's scopes.
3. Load the system prompt (§9).
4. Start the A2A server and the `/.well-known/agent-card.json` endpoint; report ready.
5. Wait for one task; exit after the task reaches a terminal state or after the idle timeout.

### 7.5 Tools given to the model
| Tool | Purpose |
|---|---|
| `state_list` | Names (and types) of state keys the agent may see |
| `state_get(keys)` | Read values; returns only what the engine authorizes |
| `state_set(key, value)` | Stage a write (buffered by the engine) |
| `service_call(...)` / MCP tools | Calls to external services with both tokens, limited by the profile's scopes |
| `ask_user(prompt, fields?)` | Raise `INPUT_REQUIRED` **(guess)**; maps to the form pause |

The state is **not** copied wholesale into the prompt: values come in through `state_get` on demand
**(decision)**.

## 8. Engine State API

A new authenticated HTTP surface on the engine **(decision)**. This removes the "no HTTP surface"
property recorded in `application-architecture.md`; it needs an ADR and an update to that document.

| Method & path (proposed) | Purpose |
|---|---|
| `GET /internal/agent-api/v1/runs/{runId}/nodes/{nodeId}/state` | List readable keys with types |
| `POST /internal/agent-api/v1/runs/{runId}/nodes/{nodeId}/state:get` | Body `{ keys: [...] }` → values |
| `PUT /internal/agent-api/v1/runs/{runId}/nodes/{nodeId}/state/{key}` | Stage a write |

- **Auth:** every call carries the agent's authentication and authorization tokens. The engine verifies
  them (via `iam`/`myteam`) **and** that the caller's agent id is the one assigned to this
  `runId`/`nodeId`; otherwise the same 404 for "no such run" and "not yours" **(guess, same rule A2A uses)**.
- **Validation:** writes are checked against `stateSchema` (declared key, matching type). The
  protected channels `input` and `output` are not writable **(guess)**. Optional `stateAccess` allow-lists
  from the node definition narrow read/write further.
- **Buffering:** writes are held in `WriteBuffer` per `(runId, nodeId, attempt)`; "read your own writes"
  within the node is supported **(guess)**, and other nodes never see them until commit.
- **Lifetime:** the API rejects calls once the node attempt is finished (terminal, timed out, or canceled).
- **Not exposed to the network:** listens on the Docker network only; the base URL arrives in the first
  message and the `ENGINE_STATE_API_URL` env var.

## 9. System prompt retrieval (simple-ai-os)

The harness gets the prompt by **name and version** **(decision)** from the tenant's simple-ai-os data in
`home`. Facts from `home/server/db/schema/tenant.ts`:

- `prompts` and `agents` are separate tables, each with `name` (unique), `content`, `variables[]`,
  `version` (integer) and a `*_history` table (`prompt_history`, `agent_history`) that archives
  superseded versions (`action = 'updated' | 'deleted'`, no foreign key to the parent).
- A requested version is the **current row** when `version` matches; otherwise it is found in the
  history table (`name` + `version`).
- The `agents` table is described in the schema as holding "agent system prompts" — a closer match than
  `prompts` for this purpose **(open question Q2)**.

**Access path (guess):** the container does **not** get database credentials. It calls an API in `home`
(e.g. `GET /api/ai-os/{prompts|agents}/{name}/versions/{version}`), presenting its authentication and
authorization tokens, consistent with the zero-trust model. `home` checks identity and scope and returns
`{ content, variables, version }`. Missing name/version → the harness fails the task cleanly with
`FAILED` and a status message naming the missing prompt (not `REJECTED`). Variable substitution
(`{{var}}` style) is done in the harness from the task's input `data` part **(guess)**.

## 10. Agent Card (served by each container)

```json
{
  "name": "flow-engine agent <agentId>",
  "description": "Runs a configured agent step for a flow-engine run and reads/writes run state through the engine API.",
  "version": "1.0.0",
  "provider": { "organization": "tryyourideas", "url": "https://tryyourideas.com" },
  "supportedInterfaces": [
    { "url": "http://<container>:8080/a2a", "protocolBinding": "JSONRPC", "protocolVersion": "1.0" }
  ],
  "capabilities": { "streaming": true, "pushNotifications": false, "extendedAgentCard": false },
  "defaultInputModes": ["text/plain", "application/json"],
  "defaultOutputModes": ["text/plain", "application/json"],
  "skills": [{
    "id": "run_agent_step",
    "name": "Run agent step",
    "description": "Runs the configured agent on the supplied input and run context; returns the result as an artifact.",
    "tags": ["flow-engine", "agent"],
    "examples": ["Summarize the customer's request stored in state key 'request'."]
  }],
  "securitySchemes": {
    "engine": { "httpAuthSecurityScheme": { "scheme": "bearer" } }
  }
}
```

The container is reachable only on the private Docker network, so the public card carries nothing
sensitive. Signing is not used for these ephemeral, network-local cards **(guess)**, but the harness stays
compatible with it. The exact `securitySchemes` JSON shape must be verified against the SDK.

**Authenticating the engine to the agent (open question Q3).** The spec requires the server to
authenticate each request. Options: (a) a per-run secret mounted next to the key file, (b) an `iam` token
for the engine's own service identity, (c) mTLS on the Docker network. **Recommendation (guess): (b)**,
so one identity mechanism covers everything.

## 11. Container contract

### 11.1 Environment variables (set from the Agent Definition node and the engine) **(names proposed)**

| Variable | Source | Meaning |
|---|---|---|
| `AGENT_ID` | registry | Agent id |
| `AGENT_PRIVATE_KEY_FILE` | engine | Path of the mounted key file (e.g. `/run/secrets/agent_key`) — **the key itself is never an env var (decision)** |
| `AGENT_SYSTEM_PROMPT_NAME` | node UI | Prompt name **(decision)** |
| `AGENT_SYSTEM_PROMPT_VERSION` | node UI | Prompt version **(decision)** |
| `TENANT_ID` / `TENANT_SCHEMA` | engine | Tenant of the run |
| `RUN_ID`, `NODE_ID` | engine | Run and node being executed |
| `ENGINE_STATE_API_URL` | engine | Base URL of the State API |
| `IAM_URL`, `MYTEAM_URL`, `PROMPTS_API_URL` | engine config | Service endpoints |
| `LLM_PROVIDER`, `LLM_MODEL`, `LLM_TEMPERATURE` | node UI | Model settings |
| `A2A_PORT` | image default `8080` | Listen port |
| `AGENT_IDLE_TIMEOUT_SEC`, `AGENT_MAX_RUN_SEC` | node UI / engine | Self-termination guards |
| `LOG_LEVEL`, debug-trace flag | engine | Logging; tracing logs follow the workspace convention of a debug-log env variable |

Per the workspace rule, all env parameters are also declared in the engine's `.env` / `.env.example`.
LLM provider API keys are **not decided**: they should also arrive as mounted secrets, not env vars
(open question Q4).

### 11.2 Launch script **(decision: bash script wrapping the `docker` CLI)**

> **Superseded (2026-12-08).** The engine calls the Docker Engine API from TypeScript; there is no script. See
> `web/docs/architecture/next/adrs/ADR-agent-container-launcher.md` and the
> [execution design](../superpowers/specs/2026-12-08-agent-node-execution-design.md) §5.3. The rest of this section,
> and the diagram and table that name the script, are kept as history.

`scripts/agent-container.sh start|stop|logs` — interface proposal:

- Inputs: container name (`agent-<runId>-<nodeId>`), image, env file path, key file path, network, limits.
- **Secrets never go through arguments** (visible via `ps`): the engine writes the key to a `0600` file on
  a `tmpfs`, the env file to another, and passes only paths.
- Flags: `--rm`, `--read-only`, `--tmpfs /tmp`, `--security-opt no-new-privileges`, `--cap-drop ALL`,
  `--user <non-root>`, `--memory`/`--cpus` limits, `--pids-limit`, a dedicated user-defined network with
  access to the engine's State API and the allowed services only, no published ports (engine reaches the
  container by name on the network), the key mounted read-only.
- Waits (with a deadline) for `/.well-known/agent-card.json` to answer before returning "ready".
- `stop`: graceful `docker stop`, then `rm -f`; removes the temp key and env files; logs run id and exit
  code but **never environment values**.
- Because the engine process needs Docker access to run this, that access is effectively host-level;
  record the trade-off in an ADR and keep the script as the single, auditable entry point.

### 11.3 Image
- Dockerfile for the harness: multi-stage Node (LTS) build, runs as non-root, `ENTRYPOINT` = harness,
  exposes `8080`, `HEALTHCHECK` on the Agent Card URL, no secrets baked in, pinned base image.
- The harness is a standalone TypeScript package; whether it lives in `lib/` or its own project directory
  is open (Q5).

## 12. Security

- **Key handling:** encrypted at rest in the registry; decrypted only by the engine at start-up; delivered
  as a read-only tmpfs file; deleted on exit; never logged; never an env var or script argument.
- **Identity:** the agent opens an `iam` session by proving possession of its private key; scopes come
  from its `myteam` profile. Tokens are refreshed before expiry; the key file is read once.
- **Authorization:** services (including the State API and `home`'s prompt API) verify identity and scopes
  from the two tokens. The engine does not gatekeep external calls.
- **Isolation:** one container per node execution, resource-limited, read-only root fs, dropped
  capabilities, private network.
- **Untrusted data:** anything returned by external services or other agents is data, not instructions to
  the model; the harness must not execute instructions found in state values or prompt variables.
- **No existence leaks:** unauthorized and nonexistent runs/tasks return the same response.
- **Secrets in logs:** forbidden; redact tokens and env values.

## 13. Operations

- **Logging:** structured logs keyed on `runId`, `nodeId`, `taskId`, `contextId`, `agentId`, tenant; log the
  cause of every failure (A2A error, container exit code, HTTP status of State API / iam calls); trace logs
  behind the debug-log env variable.
- **Tracing:** propagate W3C trace context from the engine into the A2A calls and service calls.
- **Limits:** per-node timeout, max artifact size, max state value size, max writes per node — values to be
  decided (Q6).
- **Failure recovery:** the container is disposable. If the engine crashes mid-node the job is recovered by
  whatever replaces the orphaned-`running` handling (see `known-issues`), the buffer is lost with the
  process, and the node is re-run from scratch — which is safe *because* writes were buffered.
- **Durability:** the write buffer is in memory for the node attempt **(guess)**; making it durable is only
  needed if node re-runs after a crash must not repeat expensive work.
- **Versioning:** the engine and harness each declare the A2A version; the harness image tag is part of the
  node definition so graphs can pin a harness version. *(Not in the first slice (2026-12-09): the engine starts one
  image, `AGENT_IMAGE`, for every node; per-node pinning is in the backlog.)*

## 14. Test plan

1. Harness alone: card validates (A2A Inspector); `SendMessage` returns a Task; first stream event is the
   Task; `INPUT_REQUIRED` round trip on one `taskId`; cancel; negative authorization.
2. Harness + fake services: fake `iam`, fake prompt API, fake State API; missing key / bad key / unknown
   prompt version all fail cleanly with no secret in logs.
3. Engine: agent node with a stubbed `AgentClientPort` — token forwarding, commit on `COMPLETED`, discard
   on `FAILED`/timeout/crash, `INPUT_REQUIRED` → inbox task → resume.
4. Launch script: `shellcheck`, run against a stub image; verifies flags, temp files removed, no secret in
   `ps`/`docker inspect`.
5. End to end (docker-compose): engine + harness image + fakes; Playwright for the Agent Definition UI is
   covered by piece 4.
6. Security: State API rejects another agent's run; stale node attempt rejected; SSRF-style callback not
   applicable (no push), but URL allow-list tested for service calls.

## 15. Open questions

- **Q1 — `INPUT_REQUIRED` with a disposable container.** **Resolved (decision):** stop the container on
  pause and replay history into a new one; see §6.4.
- **Q2 — Which simple-ai-os table?** `prompts` vs `agents` (the latter is described as agent system
  prompts). Both have name + version + history.
- **Q3 — Engine → agent authentication** (per-run secret, `iam` service identity, or mTLS).
- **Q4 — LLM provider keys:** where they live and how they reach the container (tenant-level encrypted
  secrets, mounted like the agent key, or fetched with the agent's tokens).
- **Q5 — Where the harness package lives** (`lib/` or its own project).
- **Q6 — Limits:** timeouts, resource limits, output and state sizes.
- **Q7 — Header names** for the two tokens on service calls, and how the State API reaches `iam` to verify them.
- **Q8 — Concurrency:** one container per node is assumed; whether several agent nodes of one run may run
  in parallel (the current interpreter walks sequentially).
- **Q9 — Streaming vs blocking** as the default engine call (streaming proposed).
- **Q10 — Staged writes across a pause:** saved in the pause record and restored on resume (proposed in
  §6.4), or discarded at pause so the resumed agent starts with a clean buffer?
- **Q11 — History format and size:** what exactly is stored and replayed (full A2A history, or the model's
  message list), what limit applies, and how the replayed history is passed to the new task.
- Verify against the live spec / SDK: remaining A2A error code numbers, `SendMessageConfiguration`
  fields, security-scheme JSON shape (see `A2A-specs.md`).
