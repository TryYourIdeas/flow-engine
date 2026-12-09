# Known issues

## Orphaned `running`-status jobs are never recovered

**Where**: `src/jobs/job-claim.service.ts` (`claimNext()`/`fail()`/`complete()`),
`src/app.module.ts` (`onModuleDestroy()`, `app.enableShutdownHooks()`).

**Issue**: once `claimNext()` marks a job `running`, nothing ever moves it out of that state
except a normal `complete()`/`fail()` call at the end of `ExecutionOrchestratorService.processNext()`.
If the process is killed while a job is claimed — a crash, an OOM kill, a forced `docker stop`
without graceful shutdown, or even a graceful shutdown that doesn't wait for an in-flight
`processNext()` call to finish — the job stays `running` forever. There is no reaper, no
lease-expiry timestamp, and no heartbeat mechanism.

**Current impact**: any abnormal or even normal-but-mid-job process exit leaves that one job
permanently stuck; nothing automatically detects or retries it. Requires a manual database query
and update to notice and fix. No automated recovery exists today.

**Fix, if/when it matters**: see the "Orphaned `running`-status job recovery" entry in
[`../backlog.md`](../backlog.md) for the deferred design (lease-expiry timestamp or heartbeat,
plus a reaper).

## Execution has no timeout

**Where**: `src/worker/worker-runner.service.ts` (`run()`).

**Issue**: a spawned `worker_thread` running a graph has no wall-clock timeout. A hung worker
(infinite loop, deadlocked call to an LLM provider) that neither crashes nor exits leaves the
orchestrator's `for await` loop waiting indefinitely, holding that job `running` (see the item
above) and tying up engine capacity.

**Current impact**: low today — every `llm` node is still backed by `FakeLlmProvider`, so there's
no real network call that can hang. Becomes a real risk once a real `LlmProviderPort`
implementation is wired in.

**Fix, if/when it matters**: see the "Execution timeout for worker_thread-based graph runs" entry
in [`../backlog.md`](../backlog.md).

## Graph execution always uses `FakeLlmProvider`

**Where**: `src/worker/graph-execution.worker.ts`.

**Issue**: the worker hardcodes `new FakeLlmProvider()` regardless of the `provider` field
(`anthropic`/`openai`/`google`) on the graph's `llm` node
(`src/graph/graph-definition.types.ts`). No real `LlmProviderPort` implementation exists yet.

**Current impact**: the engine cannot produce real LLM output in any environment; every run
returns `FakeLlmProvider`'s canned tokens.

**Fix, if/when it matters**: implement `LlmProviderPort` per provider (keyed by
`node.data.provider`) and select it in the worker instead of the hardcoded fake — not yet
tracked as a dated backlog item.

## Agent nodes: known limits

**Where**: `src/agent-runtime/`, `src/worker/worker-runner.service.ts`.

- A model configuration deleted by other means, or whose base URL changed, fails every run of the flows that use it
  until they are published again.
- One run at a time per engine: a step can hold the others for up to `AGENT_STEP_TIMEOUT_SEC` (5 minutes by default).
- A run whose engine dies stays `running` (see the first entry); its containers are removed when the engine restarts.
- A compromised engine server still holds the database login, the tenant secret key and the agent master secret.
- Rootful Docker: access to the socket is root on that server.
- The conversation grows with every step; over 1 MB the container refuses it and the step fails.
- A model endpoint on a private address works only if the firewall rules are missing: the rules block agent containers from private ranges, so such an endpoint fails once they are in place. Without them a flow designer's model URL can reach inside the network.
- `home`'s engine health check assumes one engine address; with several engines it needs a change first.

