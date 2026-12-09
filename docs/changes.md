# Changes

Summary of work done, most recent first.

## 2026-12-09 — Agent nodes run

Branch `feat/agent-node-execution`. Design: `docs/superpowers/specs/2026-12-08-agent-node-execution-design.md`; plan:
`docs/superpowers/plans/2026-12-09-agent-node-engine.md`.

- An Agent node now runs: the engine signs in to `iam`, reads the prompt from `home`, starts the agent image on its own
  Docker network (read-only root, no capabilities, no new privileges, limits, files mounted read-only), calls it over
  A2A and removes it. Guarded by `AGENT_NODES_ENABLED`; see [`user-guides/config.md`](user-guides/config.md#agent-nodes).
- The graph keeps a `messages` conversation channel (only in flows with Agent nodes); the worker asks the main thread
  for each step through `agent_step` messages.
- Start-up takes a per-instance lock and removes leftovers of a previous process; progress notifications are cut to
  fit Postgres' limit (oversize `waiting_for_input` loses its field values, errors are cut to 1,000 characters).
- Tests against the real image: `npm run test:docker` (not part of `npm test`).
- New `scripts/check-agent-network.sh` for the firewall rules; docs in [`user-guides/manual.md`](user-guides/manual.md#running-agent-nodes).

## 2026-12-08 — Agent container: phase 3 exit criteria

Branch `feat/agent-container-phase-3`.

- The image has a `HEALTHCHECK` on `/healthz` that follows `PORT`.
- New `agent-container/compose.yaml`; `npm run test:docker` runs completed (also streaming), cancel, input required,
  reject, failure and shutdown against it.
- A rejected step is now also tested over HTTP.

## 2026-12-08 — Agent container v1

Branch `feat/agent-container-v1`. New package `agent-container/`: an image that runs one agent step with Claude over
A2A v1.0. See its [README](../agent-container/README.md), the
[design](superpowers/specs/2026-12-07-agent-container-v1-design.md) and
[learnings](learnings/agent-container.md).

- The engine does not start it yet (phase 4), and its build output is unchanged; `agent-container` is excluded in both
  `tsconfig` files and ESLint, with a test guarding the exclusion.
- After external review: a refused continuation ending in thinking is retried without it; only known error types, stop
  reasons and well-formed request ids are logged; a malformed block is an invalid response; `PUBLIC_BASE_URL` may hold
  no credentials, query or fragment; assembly moved to `src/agent.ts` so shutdown wiring is tested.
- Checked against the real Anthropic API on 2026-12-08 (`claude-sonnet-5-5`): cut-off responses are accepted back; one
  continuation after cut-off thinking was answered with a refusal (see the backlog).
- Traced that refusal on `claude-haiku-5-5`: the continuation wording sent after thinking-only is refused as
  `reasoning_extraction`. Fixed: after only thinking the agent now asks for the rest of the answer, and every refusal
  is logged with its category.

## 2026-12-07 — PR review fixes

- `.env.example` no longer suggests `IAM_CLIENT_ID=flow-engine`; it must be `home`'s client id.
- Test with a fixed agent key and key id, so a change to the derivation cannot pass unnoticed.
- A `retire` job has its own limit, `LIFECYCLE_RETIRE_MAX_ATTEMPTS` (150, about 24 hours instead of about 25 minutes).
- A revoke counts only on `200` with that agent's body, and a delete only on `204`; any other `2xx` is an error.

## 2026-12-07 — Lint cleanup

Branch `feat/flow-publish-agents`. `eslint` reported 59 problems, most of them already on `main`; it now reports none.
Fixed in the code, without disabling or relaxing any rule. The graph interpreter's untyped `any` builder is replaced by
a small interface for the `StateGraph` methods it uses.

## 2026-12-06 — Flow publishing: agent keys, `iam` registration and retirement

Branch `feat/flow-publish-agents`, not yet merged or deployed. Depends on `home`'s tenant migration
`0015_flow_versions_agents` and on `iam`'s `feat/agent-registration-support`.

- **Configuration is validated at boot.** New required variables `AGENT_KEY_MASTER_SECRET`,
  `NUXT_TENANT_SECRET_ENCRYPTION_KEY`, `IAM_URL`, `IAM_CLIENT_ID` (and `DATABASE_URL` is now required); optional
  `IAM_HTTP_TIMEOUT_MS`, `LIFECYCLE_JOB_MAX_ATTEMPTS`. An existing deployment without them will not start.
- Agent keys derived with HKDF (never stored); reader for `home`'s encrypted tenant secrets.
- Mirror of `flow_builder_graph_versions`, `agents`, `tenant_config` and the new `flow_jobs` columns.
- Client for `iam`'s registrar API. A revoke or delete counts as already done only on `iam`'s own not-found answer.
- Separate lifecycle loop for `publish`, `retire` and `cleanup` jobs, with retry, backoff and a lease with takeover.
  The runs loop claims only `run` and `resume`; a tenant whose claim query fails no longer stops the other tenants.
- Ending a run closes its earlier `waiting` rows and queues the retirement of a deprecated version with no run left.
- End-to-end test across `home`, `iam` and flow-engine (`npm run test:e2e:agents`).
- No new runtime dependency.

## 2026-10-06 — Log NODE_ENV on startup

`main.ts` now logs `NODE_ENV=<value>` (or `(unset)`) to the console once the app is created, just
before it starts listening, so the environment each process runs in is visible in its logs.

## 2026-10-05 — Decouple unit tests from Postgres

`npm test` no longer needs a running database. The six specs that touched Postgres are renamed
`*.integration.spec.ts` and run via `npm run test:integration` (needs `DATABASE_URL`). The
orchestrator and progress-publisher specs now also have DB-free unit versions using in-memory
fakes. The integration tests create a local stand-in for home's `public.tenants` table, which
they previously assumed existed.
## 2026-10-05 — Log the underlying Postgres cause of poll loop errors

Drizzle wraps driver failures as `Failed query: ...`, which hid the real Postgres error (code,
detail) from the poll loop log. `AppModule.pollLoop` now appends the error's `cause` (message,
`code`, `detail`) to the logged message, so production logs name the actual failure.

## 2026-09-04 — Shared multi-tenant database with home

Replaced the single cross-tenant `jobs` table (and flow-engine's own dedicated Postgres database)
with a per-tenant `flow_jobs` table living in home's own database — flow-engine now connects to
the same Postgres instance as home and resolves a tenant-scoped connection per job
(`TenantDbFactory`), discovering which tenants have pending work via a new `TenantRegistryService`
that queries home's `public.tenants` table. `ExecutionOrchestratorService` round-robins job
claiming across tenant schemas instead of claiming from one global table. LangGraph's
`PostgresSaver` checkpoint tables now live per-tenant-schema too. `TenantInboxTaskWriter` replaces
`FakeInboxTaskWriter` as the real, production `InboxTaskPort` implementation — resolving that
backlog item, since flow-engine already holds a tenant-scoped connection for job claiming. Also
fixed a pre-existing bug where `AppModule` never actually provided a value for the orchestrator's
inbox-writer dependency, so the module would have thrown on boot in production. See
[ADR-0005](architecture/ADR/0005-shared-multi-tenant-database.md) and home's
[ADR-0008](../../home/docs/architecture/ADR/0008-shared-multi-tenant-database-for-flow-engine.md).

## 2026-09-04 — Form node engine support

Generalized `GraphInterpreter` from a single hardcoded `llm` node to walking an arbitrary
multi-node graph, and added a `form` node type that pauses execution via LangGraph `interrupt()`,
checkpoints via `PostgresSaver`, and resumes via a new `resume` job type. See
[ADR-0004](architecture/ADR/0004-langgraph-interrupt-resume-for-form-hitl-nodes.md) and
`home/docs/superpowers/specs/2026-09-04-flow-builder-form-node-design.md`.

## 2026-08-27 (initial engine build: job queue, worker-isolated graph execution, progress streaming)

- **Scaffolded the project**: NestJS starter (`config: initial NestJS scaffold`), no HTTP
  controllers — it runs as an application context only (`src/main.ts`).
- **Postgres-backed job queue**: added the `jobs` table via Drizzle
  (`src/db/schema/public.ts`) and race-safe claiming across multiple engine instances using
  `SELECT ... FOR UPDATE SKIP LOCKED` (`src/jobs/job-claim.service.ts`). See
  [ADR-0002](architecture/ADR/0002-postgres-select-for-update-skip-locked-job-queue.md).
- **Graph execution engine**: `GraphDefinition`/`LlmProviderPort` types
  (`src/graph/graph-definition.types.ts`, `src/graph/llm-provider.port.ts`) and a
  `GraphInterpreter` (`src/graph/graph-interpreter.ts`) that compiles a definition into a
  `@langchain/langgraph` `StateGraph` — currently supports exactly one `llm` node. Buffers all
  tokens until `graph.invoke()` resolves rather than streaming incrementally; documented as a
  known tradeoff pending real streaming support (`4c82cee`).
- **Worker-thread isolation**: graph execution moved into an isolated `node:worker_thread`
  (`src/worker/graph-execution.worker.ts`, `src/worker/worker-runner.service.ts`), with handling
  for unexpected worker exit and non-`Error` throws. See
  [ADR-0001](architecture/ADR/0001-worker-thread-isolation-for-graph-execution.md).
- **Progress streaming via `pg_notify`**: `ProgressPublisherService`
  (`src/progress/progress-publisher.service.ts`) publishes each worker message to a
  `run:<jobId>` Postgres NOTIFY channel; switched from manually-escaped `NOTIFY` strings to
  `pg_notify()` (`5bab6ef`) to avoid injection/escaping bugs. See
  [ADR-0003](architecture/ADR/0003-postgres-notify-for-progress-streaming.md).
- **Orchestration wiring**: `ExecutionOrchestratorService`
  (`src/orchestrator/execution-orchestrator.service.ts`) ties claim → worker run → progress
  publish → complete/fail together, with care taken not to double-report a failure that was
  already persisted (`alreadyFailed` guard, `a48896a`).
- **Startup poll loop**: `AppModule.onModuleInit()` runs a continuous poll loop calling
  `processNext()` (`673379d`), recovers from per-iteration errors instead of crashing the loop
  (`0bd1c1c`), and stops accepting new iterations on `onModuleDestroy()` via
  `app.enableShutdownHooks()` (`84d015d`) — though an in-flight job is not waited on; see
  [`known-issues/index.md`](known-issues/index.md).
- **Postgres pool crash fix**: `pool.on('error', ...)` added in `src/db/client.ts` so a lost idle
  connection (server restart, network blip) logs instead of crashing the process (`2df4d74`).
- **Test stability**: flow-engine's Jest suite runs serially (`8d9870e`) to avoid cross-suite races
  on the shared `jobs` table, and a stale/hazardous e2e spec was removed (`0bd1c1c`).

## Form steps prefill from the global state

- A form node's interrupt payload now carries each field's current global-state value
  (`FormField.value`, set in `buildNodeHandler` in `src/graph/graph-interpreter.ts`). The value is
  stored with the inbox task's `fields` jsonb, so no migration is needed. Previously a second form
  step opened blank even when an earlier step had already set the same keys.
