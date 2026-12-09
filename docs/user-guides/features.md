# Features

`flow-engine` is a standalone NestJS worker process that executes LangGraph-based agent flows
queued by another application (e.g. `agent-builder`/`home`'s `/flow-builder`) and streams
progress back over Postgres. It has no UI or API of its own beyond a single `GET /health`
liveness endpoint (see [`architecture/technology-architecture.md`](../architecture/technology-architecture.md#runtime));
"the user" here is an operator running the process and the upstream apps that enqueue `jobs` rows
and subscribe to progress.

## Job queue and claiming

- Work is queued as rows in the Postgres `jobs` table (`src/db/schema/public.ts`): `type`
  (`run`/`resume`), `tenantId`, `userId`, `graphId`, optional `runId`, a `jsonb input`, and a
  `status` (`pending` → `running` → `completed`/`failed`).
- `AppModule.onModuleInit()` starts a tight poll loop (`src/app.module.ts`) that calls
  `ExecutionOrchestratorService.processNext()` continuously — no delay when a job was just
  processed, a 1s backoff when the queue was empty — until `onModuleDestroy()` sets a stop flag.
- `JobClaimService.claimNext()` (`src/jobs/job-claim.service.ts`) claims the oldest pending job
  race-safely across multiple engine instances using a single
  `UPDATE ... WHERE id = (SELECT ... FOR UPDATE SKIP LOCKED LIMIT 1)` statement — see
  [ADR-0002](../architecture/ADR/0002-postgres-select-for-update-skip-locked-job-queue.md).

## Graph execution

- `GraphDefinition` (`src/graph/graph-definition.types.ts`) is a minimal node/edge graph. Today
  only a single `llm` node type exists, with `systemPrompt`, `provider`
  (`anthropic`/`openai`/`google`), `model`, and `temperature`.
- `GraphInterpreter` (`src/graph/graph-interpreter.ts`) compiles the definition into a
  `@langchain/langgraph` `StateGraph` and runs it against an `LlmProviderPort`. It currently
  supports **exactly one** `llm` node — multi-node graphs throw.
- Execution runs inside an isolated `node:worker_thread`
  (`src/worker/graph-execution.worker.ts`, spawned by `WorkerRunnerService`), not in the main
  process — see
  [ADR-0001](../architecture/ADR/0001-worker-thread-isolation-for-graph-execution.md). The
  worker currently always uses `FakeLlmProvider` (`src/graph/fake-llm-provider.ts`); wiring a
  real provider keyed by `node.data.provider` is not yet implemented.

## Progress streaming

- As the worker produces `token` / `done` / `error` messages, `ExecutionOrchestratorService`
  publishes each one to a Postgres `pg_notify` channel named `run:<jobId>`
  (`src/progress/progress-publisher.service.ts`) — see
  [ADR-0003](../architecture/ADR/0003-postgres-notify-for-progress-streaming.md). A consuming
  app subscribes with `LISTEN "run:<jobId>"` to relay tokens to a client in real time.

## Job completion

- On a clean run, the job is marked `completed`. On a worker-reported `error` message or any
  other failure during processing, the job is marked `failed` with the error text stored in
  `jobs.error`. Both paths are handled by `ExecutionOrchestratorService.processNext()`
  (`src/orchestrator/execution-orchestrator.service.ts`), which is careful not to double-report a
  failure that already made it to the database (see the inline comment on `alreadyFailed`).
- `resume` jobs continue a run that paused on a form node. When a run ends, its earlier `waiting` rows end with the
  same status, in the same transaction.

## Flow publishing and agent lifecycle

- A second poll loop handles `publish`, `retire` and `cleanup` jobs, so a slow `iam` does not delay runs.
- **Publish**: derives each agent's Ed25519 key (never stored), registers it in `iam` with the tenant's registrar token,
  then makes the version `published` and the previous one `deprecated`.
- **Retire**: revokes the keys of a deprecated version once it has no run in progress, or of an archived flow.
- **Cleanup**: removes the agents of an abandoned publish and returns the version to `draft`.
- Retries with backoff, a 5 minute lease with takeover, and boot validation of the configuration.
- Not included: key rotation, agent discovery. Running Agent nodes is described below.

See [`manual.md`](manual.md#flow-publishing-and-agent-lifecycle).

## Agent nodes

- An Agent node runs an agent container for one step: signs in to `iam` as the agent, reads the prompt from `home`
  (`{{variable}}` filled from the run state, escaped), starts the container on its own network with a hardened
  configuration, calls it over A2A, and removes everything afterwards.
- The agents see one conversation: run input, form answers and earlier agents' replies. Replies are published as progress
  messages (in chunks, after the step ends) and become the run's `output`.
- Failures end the run with the node and a code; nothing sensitive is stored or logged.
- Off by default, behind `AGENT_NODES_ENABLED`; refuses to run as root; one engine per instance name per server.
- `scripts/check-agent-network.sh` checks the firewall rules from a container.

See [`manual.md`](manual.md#running-agent-nodes) and [`config.md`](config.md#agent-nodes).

## Agent container (`agent-container/`)

An image that runs one agent step with Claude over A2A v1.0. The engine starts it for Agent nodes (see above).

- The flow designer's endpoint, model, API key and thinking options; the key goes only to that endpoint.
- Streams the answer; ends completed, needing input (with optional form fields), rejected, failed (with a code and
  whether a retry can help) or canceled.
- Returns a transcript of each step, including thinking and tool calls, for later evaluation.
- Continues a paused conversation in a new container from the history the caller sends.
- Accepts only the caller holding the one-time run secret.
