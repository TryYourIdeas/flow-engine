# Backlog

## Real `LlmProviderPort` implementation(s)

**Description:** `src/worker/graph-execution.worker.ts` always constructs `FakeLlmProvider`
regardless of the `provider` field (`anthropic`/`openai`/`google`) on a graph's `llm` node. No
real implementation of `LlmProviderPort` (`src/graph/llm-provider.port.ts`) exists yet — see
[`known-issues/index.md`](known-issues/index.md).

**Value:** Lets the engine produce real LLM output instead of canned tokens, which is required
for any actual graph run to be useful.

**Consequence of not having it:** The engine is not usable for real workloads in any
environment — every run returns `FakeLlmProvider`'s fixed output regardless of the node's
configured provider/model/prompt.

## Execution timeout for worker_thread-based graph runs

**Description:** `WorkerRunnerService` has no timeout — if a worker hangs (infinite loop, deadlocked
call) without crashing or exiting, `run()`'s generator waits forever. The design doc
(`docs/superpowers/plans/2026-08-27-flow-engine-core.md`) and the
Phase 4 execution-panel spec call for a 30-minute wall-clock timeout, not yet implemented here.

**Value:** Prevents a single hung execution from tying up a worker thread indefinitely and consuming
engine capacity that should go to other tenants' runs.

**Consequence of not having it:** Under real load, hung executions accumulate and degrade
throughput for all tenants sharing the engine, with no automatic recovery.

## Worker pooling / reuse

**Description:** Currently one `worker_thread` is spawned and torn down per execution. No pooling
or reuse strategy exists yet.

**Value:** Reduces per-execution spawn overhead once the orchestrator is polling and running many
executions per minute.

**Consequence of not having it:** Higher latency and CPU overhead per execution than a pooled
approach; likely fine at low volume, worth revisiting once real throughput is measured.

## `resourceLimits` on spawned workers

**Description:** `Worker` construction in `worker-runner.service.ts` does not set `resourceLimits`
(memory/CPU caps). Especially relevant once untrusted custom-JS tool nodes are added in a later
phase (not part of this plan).

**Value:** Caps the blast radius of a single execution consuming excessive memory/CPU on the host
process.

**Consequence of not having it:** A single execution (buggy or, later, malicious) could exhaust
host resources shared by other concurrent executions.

## Orphaned `running`-status job recovery

**Description:** If the process is killed while a job is claimed (`status = 'running'`) — a crash,
an OOM kill, a forced `docker stop` without graceful shutdown, or even a graceful shutdown (see
`main.ts`'s `app.enableShutdownHooks()` and `AppModule`'s `onModuleDestroy()`) that doesn't wait
for an in-flight `processNext()` call to finish — nothing ever requeues or fails that job. It stays
`running` forever. There is no reaper process, lease-expiry timestamp, or heartbeat mechanism to
detect and recover stuck jobs. Graceful shutdown reduces but does not eliminate this risk: it only
stops new poll iterations from starting, and a hard kill (SIGKILL, OOM) bypasses shutdown hooks
entirely regardless.

**Value:** Prevents jobs from being silently stuck in `running` state forever after an abnormal or
even a normal-but-mid-job process exit, which would otherwise require manual database intervention
to notice and fix.

**Consequence of not having it:** Under real-world operational conditions (deploys, crashes, OOM
kills), `running` jobs will accumulate that never complete and are never retried, with no automated
way to detect or recover them short of a manual database query and update.

## Move `PostgresSaver.setup()` out of the per-execution worker

**Description:** `graph-execution.worker.ts` calls `checkpointer.setup()` on every worker spawn.
It's idempotent (safe to call repeatedly) but redundant once the engine runs at real throughput —
it should run once at process bootstrap instead.

**Value:** Removes a redundant round-trip per execution.

**Consequence of not having it:** Slightly higher per-execution latency; no correctness impact.

## Flow publishing and agent lifecycle (deferred 2026-12-06)

SQL below is per tenant schema: run `SET search_path TO "<tenant schema>";` first, on a backed-up database.

### Retire jobs that used up their attempts

**Description:** A `retire` job that fails every attempt (`LIFECYCLE_RETIRE_MAX_ATTEMPTS`, about 24 hours) ends
`failed`. The agents stay `retiring`, their keys stay unrevoked in `iam`, and nothing queues another job (archiving the
flow does). Needs a periodic sweep that queues it again, and an alert.

**Value:** Retired versions reliably lose their keys without an operator watching the logs.

**Consequence of not having it:** Keys of retired agents remain valid in `iam` until someone notices. `home` reports
`retiring` agents as `disabled`, so tokens are refused while that lookup is in place, and the profile cannot be deleted.

**Manual requeue until then:**

1. Find them (also logged as `lifecycle job failed: ... type=retire`):

   ```sql
   SELECT id, graph_id, graph_version, error, updated_at FROM flow_jobs WHERE type = 'retire' AND status = 'failed';
   SELECT graph_id, graph_version, name, agent_id, kid, error FROM agents WHERE status = 'retiring';
   ```

2. Fix the cause named in `error` (`iam` reachable, registrar token valid, engine variables).
3. Queue the job again (the attempt count must be reset):

   ```sql
   UPDATE flow_jobs SET status = 'pending', attempts = 0, run_after = NULL, error = NULL, updated_at = now()
   WHERE id = '<job id>' AND type = 'retire' AND status = 'failed';
   ```

4. Check that the job is `completed` and the agents are `retired`.

The `UPDATE` was checked on 2026-12-06 on a throwaway Postgres 18 with synthetic rows (the row becomes claimable); it
has not been used on a real environment.

### Backfill rows left `waiting` by runs that already ended

**Description:** Before this change the `run` row of a paused run, and earlier `resume` rows, stayed `waiting` after the
run finished. Runs ending from now on are closed; older rows are not touched (changing existing tenant data was not part
of the work). `home`'s backlog records the same item (I6).

**Value:** Flows that once paused on a form can be archived, and run history and runs-in-progress counts are right.

**Consequence of not having it:** Those flows answer "A run of this flow is in progress" to archive forever. Rows from
before `home`'s migration 0015 have no `graph_version`, so they do not block retirement of a deprecated version.

**One-off statement.** Checked on 2026-12-06 on a throwaway Postgres 18 with synthetic rows (finished runs closed with
their final status, a run still paused or with a pending resume untouched, second execution changes nothing). It has
**not been run against real tenant data**.

```sql
UPDATE flow_jobs w SET status = r.status, updated_at = now()
FROM flow_jobs r
WHERE w.status = 'waiting' AND w.type IN ('run', 'resume')
  AND r.run_id = w.run_id AND r.type = 'resume' AND r.status IN ('completed', 'failed');
```

### A registrar token of the wrong tenant reads as "already done"

**Description:** `iam` answers `Agent not found.` for an agent of another tenant. Revoke and delete treat that answer as
success, so a registrar token stored in the wrong tenant makes retire and cleanup report success.

**Value:** Retirement could not be reported while the key is still live.

**Consequence of not having it:** In that misconfiguration agents are marked `retired` (or removed from `home`) while
`iam` still holds them with live keys, with no error.

### A stalled instance can still register an agent after losing its job

**Description:** The lease stops database writes of a former owner, not an HTTP request already under way. An instance
stalled for more than the 5 minute lease with a registration in flight can create the agent in `iam` after another
instance has moved on.

**Value:** No agent in `iam` without a matching state in `home`.

**Consequence of not having it:** After such a stall (very unlikely) an agent may exist in `iam` that no row records, for
example after an abandon; it has to be removed by hand.

### A lost answer plus a broken registrar token blocks abandon

**Description:** The key id is recorded before registering. If the answer was lost, cleanup must ask `iam`; with a
registrar token that is missing, cannot be decrypted or is refused, it cannot, and the version stays `publish_failed`.

**Value:** An author could leave a failed publish without waiting for an operator.

**Consequence of not having it:** The flow cannot be edited until the token is rotated (`home` admin tenant page) and
Abandon is run again.

### A failed agent that still has an `agent_id` does not protect its profile

**Description:** After a cleanup that failed half way, a row can be `pending` with an `agent_id`; if a retried publish
then fails for good, it becomes `failed` and keeps the `agent_id`. `home`'s `deleteProfile` counts only `pending`,
`registered` and `retiring`. The fix belongs in `home` (count rows with an `agent_id` that are not `retired`) or here.

**Value:** A profile cannot be removed while `iam` may still hold an agent that uses it.

**Consequence of not having it:** The profile can be deleted (the row's `profile_id` becomes NULL) while the agent still
exists in `iam`.

### No override for the retry backoff

**Description:** The backoff is fixed (60 s doubling, at most 10 min). The plan expected a short override for tests.

**Value:** Faster end-to-end tests, and tuning per environment.

**Consequence of not having it:** `test:e2e:agents` waits a real minute, and the delays cannot be changed in production.

### `start:prod` points at a file the build does not produce

**Description:** `package.json` runs `node dist/main`; the build emits `dist/src/main.js` (as `project-config.json`
uses). Predates this work.

**Value:** `npm run start:prod` works.

**Consequence of not having it:** `npm run start:prod` fails with "Cannot find module".

### Retirement when the last run ends cannot happen yet for versions with agents

**Description:** The design contradicts itself: `home` answers `422` to running a version with Agent nodes (spec
sections 3 and 9.2), while section 14 expects a paused run of such a version whose end retires its agents. The
end-to-end test inserts that run job directly. To settle when Agent nodes can run: re-test the path through `home`.

**Value:** The behaviour is verified the way a user reaches it.

**Consequence of not having it:** The "last run ends" trigger is exercised by tests only; users reach retirement through
publishing a newer version or archiving.

### Smaller items from the reviews

**Description:**
- The inbox task is created before the job is marked `waiting`; with two instances a very fast resume could leave the
  row `waiting` for good.
- Earlier rows of a failed run are closed as `failed` without an `error`, so `home`'s run view shows no reason.
- If `complete` throws, a successful run is then marked `failed`.
- During a database outage both loops log one claim error per tenant about every second.
- Shutdown does not wait for a lifecycle job in flight (it is taken over after the lease).
- `app.module.ts` still has its own `DATABASE_URL` default; boot validation makes it unused when started via `main.ts`.
- `.gitignore` ignores `.env.example` (it was force-added); add `!.env.example`.
- The schema mirror's parity test compares column names and nullability, not types or defaults.

**Value:** Better diagnosis and fewer edge cases.

**Consequence of not having it:** Rare stuck or unexplained runs, noisy logs, and a new file matching the ignore rule
could be left out of a commit unnoticed (`.env.example` itself is tracked, so edits to it do show).

### Debug tracing in the lifecycle service and lease

**Description:** `agent-lifecycle.service.ts` and `job-lease.ts` have no tracing logs conditioned by
`NUXT_ADD_DEBUG_LOGS` (a project rule): steps per agent, state read, lease renewals.

**Value:** The flow of a publish, retire or cleanup can be followed in production.

**Consequence of not having it:** Diagnosis relies on the outcome lines and the `iam` call traces; where a job stopped or
why it skipped an agent has to be worked out from database state.

### README does not say that a missing variable stops all runs

**Description:** `README.md` says the engine fails to boot without the new variables, not that this stops runs for every
tenant ([`user-guides/config.md`](user-guides/config.md) says so).

**Value:** Someone deploying from the README alone sets the variables first.

**Consequence of not having it:** An avoidable outage of all runs on deployment.

### Workspace architecture documents are partly stale (`web/docs`)

**Description:** In `agent-master-plan.md` the phase 1 row still says `feat/agent-identity` is pending review and merge,
while the component table says it is merged (the row also has an extra table cell). The `next/application-architecture`
component diagram and the technology view still show token exchange and do not show flow-engine calling `iam` or holding
the master secret.

**Value:** The architecture documents describe the system as built.

**Consequence of not having it:** Readers get a wrong picture of what is merged and of which component holds the secret
and calls `iam`.

## Deferred from the PR review (2026-12-07)

### No CI workflow

**Description:** The repository has no `.github/workflows`. `npm test` excludes `*.integration.spec.ts`, and the
integration and end-to-end suites run only when someone runs them. Add a workflow for lint, type check, unit and
integration tests (with a Postgres 18 service) and make it a required check.

**Value:** The behaviour that only the integration suites cover (retry, abandon, retirement, lane separation) is checked
on every PR.

**Consequence of not having it:** A PR can look green while those suites fail.

### `408` and `425` from `iam` are treated as permanent

**Description:** Only network errors, `5xx` and `429` count as transient. A `408` or `425` (for example from a proxy)
ends a publish on the first attempt.

**Value:** A passing timeout does not need a manual Retry.

**Consequence of not having it:** The version shows `publish_failed` for a momentary problem; Retry recovers.

### Migration parity test is skipped without `home`'s file

**Description:** `src/db/test/migration-sql.spec.ts` compares the checked-in copy of `home`'s `0015` with the original
only when `../home` has it; otherwise it is skipped. Run it where both checkouts are present (CI), or fail instead.

**Value:** Drift between the two copies is noticed.

**Consequence of not having it:** Integration tests could run against DDL that `home` no longer applies.

## Signed agent configuration

**Description:** Left out of agent container v1 (see the [design](superpowers/specs/2026-12-07-agent-container-v1-design.md), non-goals).

**Value:** The container could check who issued its settings.

**Consequence of not having it:** Needed once something other than flow-engine launches agents; until then a launcher is fully trusted.

## Refusal fallback to another model

**Description:** Left out of agent container v1 (see the [design](superpowers/specs/2026-12-07-agent-container-v1-design.md), non-goals).

**Value:** A refused step could still produce an answer.

**Consequence of not having it:** A refusal ends the step as rejected.

## A2A HTTP+JSON binding

**Description:** Left out of agent container v1 (see the [design](superpowers/specs/2026-12-07-agent-container-v1-design.md), non-goals).

**Value:** Callers that do not speak JSON-RPC could use the agent.

**Consequence of not having it:** JSON-RPC is the only binding.

## State API tools for agents

**Description:** Left out of agent container v1 (see the [design](superpowers/specs/2026-12-07-agent-container-v1-design.md), non-goals).

**Value:** Agents could read and write flow state during a step.

**Consequence of not having it:** An agent sees only its prompt, message and history.

## Broker-issued tokens for agents

**Description:** Left out of agent container v1 (see the [design](superpowers/specs/2026-12-07-agent-container-v1-design.md), non-goals).

**Value:** Agents could call other services with their own identity.

**Consequence of not having it:** Agents cannot call anything but the model.

## Model providers other than Claude

**Description:** Left out of agent container v1 (see the [design](superpowers/specs/2026-12-07-agent-container-v1-design.md), non-goals).

**Value:** Flows could choose another provider.

**Consequence of not having it:** Only Claude-compatible endpoints work; history and transcripts use its block format.

## Agent container: the real-API check passes a refused continuation

**Description:** `scripts/verdict.ts` reports `PASS` when a cut-off response sent back is answered at all, including with
`stop_reason: refusal`. It did so for the refusal found on 2026-12-08. Report a refusal as a failure, with its category.

**Value:** The check catches wording the API refuses.

**Consequence of not having it:** Such a defect is found only by reading the stop reasons in the output.

## Agent container: finish the real-API check

**Description:** Run `npm run check:real-api` with `ANTHROPIC_THINKING`-style `enabled` thinking on an older model
(`CHECK_THINKING=enabled`, `ANTHROPIC_MODEL`). On `claude-sonnet-5-5` the separate trailing-thinking probe was
inconclusive because the model did not think; the cut-off case covered it. (2026-12-08)

**Value:** Confirms continuation for models that need a thinking budget.

**Consequence of not having it:** Behaviour for those models rests on the fake endpoint.

## Agent container: workspace architecture documents

**Description:** The container is noted only in this repository's architecture documents, not in `web/docs/architecture`. (2026-12-08)

**Value:** The workspace diagrams show every module.

**Consequence of not having it:** Planning from the workspace diagrams misses the agent image.

## Agent container: refuse a malformed API key at startup

**Description:** A key with non-ASCII characters or spaces passes startup and fails the step as `MODEL_RESPONSE_INVALID`, retryable. Require printable ASCII and exit 78. (2026-12-08)

**Value:** A pasted-key mistake is reported where it happens.

**Consequence of not having it:** The caller retries a configuration mistake and the message points at the model.

## Agent container: log the error code of internal failures

**Description:** An `INTERNAL` failure logs only the error name; add `error.code`, such as `ENOENT`. (2026-12-08)

**Value:** The cause can be found from the logs.

**Consequence of not having it:** A missing prompt file shows only as `Error`.

## Agent container: end the step even if publishing fails

**Description:** In `executor.ts`, call `onEnd` from a `finally`. (2026-12-08)

**Value:** The container always exits when idle.

**Consequence of not having it:** If publishing an event throws, the container stays up until it is removed.

## Agent container: refuse blank text inside a tool result

**Description:** History with an empty text block inside a `tool_result` array is accepted and sent. (2026-12-08)

**Value:** Malformed history is refused before a task starts ([design](superpowers/specs/2026-12-07-agent-container-v1-design.md) §5.5).

**Consequence of not having it:** The step fails as an invalid model request instead.

## Agent container: say how a caller reads the answer

**Description:** The README should say that the parts of `result` are joined with no separator, the last may be empty, and long runs need a caller timeout above 300 s or `GetTask` polling. (2026-12-08)

**Value:** Callers read answers correctly.

**Consequence of not having it:** A caller may show broken text or give up on a long run.

## Agent container: keep the stream alive during long silences

**Description:** Nothing is sent while the model thinks without output. The engine (phase 4, [design](superpowers/specs/2026-12-07-agent-container-v1-design.md)) must allow for it or poll `GetTask`. (2026-12-08)

**Value:** Long steps are not dropped by the caller or a proxy.

**Consequence of not having it:** A caller with a body timeout loses the stream, although the task keeps running.

## Agent execution: per-tenant secrets and engine servers per tenant

**Description:** Give each tenant its own agent master secret and secret encryption key, and let each engine server serve only certain tenants: only their secrets, jobs and database access. (2026-12-08, [design](superpowers/specs/2026-12-08-agent-node-execution-design.md))

**Value:** A leaked secret or a compromised engine server reaches only some tenants.

**Consequence of not having it:** One compromised engine exposes every tenant. Switching later means registering new keys for every published agent.

## Agent execution: pause and resume for agent questions

**Description:** When an agent asks for input, create an inbox task and continue with a new container. (2026-12-08, [design](superpowers/specs/2026-12-08-agent-node-execution-design.md))

**Value:** Agents can ask people for missing information.

**Consequence of not having it:** Such a step fails the run.

## Agent execution: several runs at once per engine

**Description:** Let one engine run several runs at the same time; the runs loop handles one today. (2026-12-08, [design](superpowers/specs/2026-12-08-agent-node-execution-design.md))

**Value:** A long agent step does not hold up other runs.

**Consequence of not having it:** Runs queue behind one another, up to the step timeout each.

## Agent execution: egress proxy

**Description:** Route agent containers' outbound traffic through a proxy that allows only listed destinations; today only firewall rules limit them. (2026-12-08, [design](superpowers/specs/2026-12-08-agent-node-execution-design.md))

**Value:** Destinations are allowlisted and logged.

**Consequence of not having it:** A compromised container can send data to any public address.

## Agent execution: keep each step's full record

**Description:** Store the system text, tools, settings and per-request usage the container returns, with access and retention rules. (2026-12-08, [design](superpowers/specs/2026-12-08-agent-node-execution-design.md))

**Value:** Agent behaviour and cost can be evaluated.

**Consequence of not having it:** Only the conversation messages are kept.

## Agent execution: thinking, effort and output size settings

**Description:** Let the Agent node set thinking mode, token budget and effort, and a model configuration set a maximum output size (`ADR-agent-model-configuration` item 6). (2026-12-08, [design](superpowers/specs/2026-12-08-agent-node-execution-design.md))

**Value:** The designer can tune an agent.

**Consequence of not having it:** The model's defaults apply.

## Agent execution: live streaming of replies

**Description:** Publish node output while the graph runs. (2026-12-08, [design](superpowers/specs/2026-12-08-agent-node-execution-design.md))

**Value:** Users see the reply as it is written.

**Consequence of not having it:** The reply appears when the step ends.

## Agent execution: health check with several engines

**Description:** Make `home`'s health check cover every engine; it checks one address today. (2026-12-08, [design](superpowers/specs/2026-12-08-agent-node-execution-design.md))

**Value:** The status shown covers every engine.

**Consequence of not having it:** A dead engine can go unnoticed.

## Agent execution: prompt hashes and variable check at publish

**Description:** Record a hash of each published prompt and of each filled-in prompt, fail a run whose prompt no longer matches, and have publishing check that every prompt variable is a state field (container design §8). (2026-12-09, [design](superpowers/specs/2026-12-08-agent-node-execution-design.md))

**Value:** A run can be traced to the exact text the model got, and a missing variable is found at publish.

**Consequence of not having it:** Only the prompt id and version are recorded, and a missing variable fails the run.

## Agent execution: harness image pinned per node

**Description:** Let a flow version record which agent image its nodes run (`agent-design.md` §13). (2026-12-09, [design](superpowers/specs/2026-12-08-agent-node-execution-design.md))

**Value:** A new image does not change how published flows behave.

**Consequence of not having it:** Changing `AGENT_IMAGE` changes every published flow at once.

## Agent execution: model endpoints on private addresses

**Description:** Allow a chosen private model endpoint, such as an internal gateway, through the agent network rules. (2026-12-09, [design](superpowers/specs/2026-12-08-agent-node-execution-design.md))

**Value:** Tenants can use their own or a local model.

**Consequence of not having it:** Only publicly routable endpoints work.
