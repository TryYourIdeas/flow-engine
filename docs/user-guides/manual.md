# Manual — running flow-engine

## Local setup

```bash
npm install
cp .env.example .env      # fill in the required variables, see config.md
docker compose up -d      # starts postgres:18 on localhost:5433
npm run db:migrate        # applies drizzle migrations
npm run start:dev         # boots the poll loop, watch mode
```

The process does not start without the required variables (`DATABASE_URL`, `AGENT_KEY_MASTER_SECRET`,
`NUXT_TENANT_SECRET_ENCRYPTION_KEY`, `IAM_URL`, `IAM_CLIENT_ID`) — see [`config.md`](config.md).

There is no HTTP endpoint to call besides `GET /health`. The process starts, immediately begins round-robin polling
each tenant's own `flow_jobs` table (discovered via home's `public.tenants` — see
[ADR-0005](../architecture/ADR/0005-shared-multi-tenant-database.md)), and runs until stopped
(`SIGTERM`/`SIGINT` trigger `app.enableShutdownHooks()`, which stops new poll iterations but does
not wait for an in-flight job — see [`known-issues/index.md`](../known-issues/index.md)). Note
`DATABASE_URL` here must point at home's database for a tenant to actually be found — this local
setup's own `docker-compose.yml` Postgres has no `tenants` row by default, so a freshly cloned
checkout polling only that database will just idle.

## Queuing a job

Insert a row into a tenant's own `flow_jobs` table (i.e. `home`'s
`POST /api/flow-builder/graphs/[id]/run` does this on your behalf in practice) with
`status = 'pending'`, `type = 'run'`, and an `input` matching `WorkerData`
(`{ definition: GraphDefinition, input: { input: string } }`, see
[`features.md`](features.md#graph-execution)). The engine picks it up on its next poll
iteration (at most ~1s later if every tenant's queue was idle).

## Job lifecycle

```mermaid
sequenceDiagram
    participant Caller as Upstream app (home)
    participant DB as Postgres (tenant's flow_jobs table)
    participant Engine as flow-engine poll loop
    participant Worker as worker_thread
    participant Notify as pg_notify (run:&lt;jobId&gt;)

    Caller->>DB: INSERT flow_jobs (status='pending')
    loop poll loop (round-robin across tenant schemas)
        Engine->>DB: UPDATE ... WHERE status='pending' FOR UPDATE SKIP LOCKED
        DB-->>Engine: claimed job (status now 'running')
    end
    Engine->>Worker: spawn worker_thread(definition, input, schemaName)
    Worker->>Worker: GraphInterpreter.run() via LangGraph
    loop per token
        Worker-->>Engine: postMessage({kind:'token', ...})
        Engine->>Notify: pg_notify('run:<jobId>', message)
    end
    alt success
        Worker-->>Engine: postMessage({kind:'done'})
        Engine->>Notify: pg_notify('run:<jobId>', {kind:'done'})
        Engine->>DB: UPDATE flow_jobs SET status='completed'
    else worker error
        Worker-->>Engine: postMessage({kind:'error', message})
        Engine->>Notify: pg_notify('run:<jobId>', {kind:'error', ...})
        Engine->>DB: UPDATE flow_jobs SET status='failed', error=...
    end
    Caller->>Notify: LISTEN "run:<jobId>" (subscribed before/while running)
```

## Watching progress

From `psql` (or any Postgres client), for a job whose id you know:

```sql
LISTEN "run:<jobId>";
```

Each `NOTIFY` payload is the JSON-stringified `WorkerMessage`
(`{kind:'token', nodeId, token}` / `{kind:'done'}` / `{kind:'error', message}`).

When a `run` or `resume` job ends, the same transaction also gives the run's earlier `waiting` rows (same `run_id`) the
same status, and queues the retirement of a `deprecated` flow version that has just lost its last run.

## Flow publishing and agent lifecycle

You drive this from `home`'s flow builder; the engine does the part that needs keys and `iam`. `home` freezes the
version, writes one `agents` row per Agent node and queues a job. A second poll loop, separate from the runs loop,
claims the jobs `publish`, `retire` and `cleanup`, one at a time per instance.

| What you do in `home` | Job | What the engine does | End state |
|---|---|---|---|
| **Publish** a draft (or **Retry** after a failure) | `publish` | Derives each agent's key and registers it in `iam` | version `published`, previous one `deprecated` |
| **Abandon** a failed publish | `cleanup` | Removes this version's agents from `iam` | version `draft`, its agent rows deleted |
| Publish a newer version, or the last run of a `deprecated` one ends, or archive the flow | `retire` | Revokes each agent's key | agents `retired` (kept for audit) |

```mermaid
sequenceDiagram
    actor Author
    participant Home as home
    participant DB as tenant schema
    participant Engine as flow-engine (lifecycle loop)
    participant IAM as iam

    Author->>Home: Publish
    Home->>DB: version=publishing, agents=pending, job publish
    Home-->>Author: 202 (the page polls the status)
    Engine->>DB: claim job, count the attempt, take the lease
    Engine->>DB: read and decrypt the registrar token
    loop each agent not yet registered
        Engine->>Engine: derive the Ed25519 key (in memory only)
        Engine->>DB: store kid and public key
        Engine->>IAM: POST /api/clients/{id}/agents
        alt registered
            IAM-->>Engine: agentId, subject, kid
        else 409 and iam holds our key
            Engine->>IAM: GET the agent, then PUT its applications
        end
        Engine->>DB: agent=registered
    end
    alt all registered
        Engine->>DB: version=published, previous=deprecated, job completed
        opt previous version has no run in progress
            Engine->>DB: job retire
        end
    else network error, timeout, 5xx or 429
        Engine->>DB: job pending again, run_after = backoff
    else refused by iam, or attempts used up
        Engine->>DB: version=publish_failed with the reason, job failed
        Author->>Home: Retry (job publish) or Abandon (job cleanup)
    end
    opt cleanup after Abandon
        Engine->>IAM: DELETE each agent
        Engine->>DB: delete agent rows, version=draft
    end
    Note over Engine,DB: later, when the deprecated version loses its last run
    Engine->>DB: job retire, agents=retiring
    Engine->>IAM: POST .../keys/{kid}/revoke
    Engine->>DB: agents=retired
```

### Failures and what you can do

- **Publish** ends at once on an error that waiting cannot repair (no or undecryptable registrar token, `iam` refusing
  the request, an agent registered with another key, the flow archived meanwhile). Network errors, timeouts, `5xx` and
  `429` are retried with backoff. The version then shows `publish_failed` with the agent and the reason. Agents already
  registered stay registered until Retry finishes or Abandon removes them.
- **Abandon** (cleanup) uses all attempts. If it still fails, the version stays `publish_failed` with
  `abandoning the publish failed: ...`; fix the cause and abandon again.
- **Retire** has its own, much higher limit (`LIFECYCLE_RETIRE_MAX_ATTEMPTS`, about 24 hours). If it still fails, the job is `failed`, the agents stay `retiring` and their keys stay
  in `iam`. Nothing queues it again: see "Retire jobs that used up their attempts" in [`../backlog.md`](../backlog.md).
- **Engine crash or stall**: the job is taken over after 5 minutes without a lease renewal. The attempt was counted when
  the job was taken, so a job that keeps crashing the engine ends as well. The instance that lost the job can no longer
  write for it.
- Retirement revokes keys only: the agent records stay in `iam` (and in `home`), and a login with a revoked key is
  refused.

A version with Agent nodes can be run once Agent nodes are switched on (see below); a deprecated version is retired
when its last run has ended.
See [Running Agent nodes](#running-agent-nodes) for what happens once a version with Agent nodes is run.

### Logs

`lifecycle job claimed`, `agent registered`, `version published`, `publish abandoned`, `agents retired`,
`lifecycle job will retry in <n>s` (warn) and `lifecycle job failed` (error) carry the job id, tenant schema, graph id,
version and attempt. The job's `error` column and the version's `publish_error` hold the same reason.

## Running an agent container by hand

See [`agent-container/README.md`](../../agent-container/README.md) for building, running and calling it.

```mermaid
sequenceDiagram
    participant C as Caller (flow-engine, later)
    participant A as Agent container
    participant M as Model endpoint
    C->>A: start with settings and three files
    A->>M: ask about the model
    C->>A: GET /readyz until 200
    C->>A: SendStreamingMessage (run secret)
    A->>M: Messages request (prompt, turns)
    M-->>A: stream
    A-->>C: result chunks, transcript, final state
    Note over A: exits after the idle timeout
```

## Running Agent nodes

An Agent node runs one agent container for one step. The graph runs in a worker thread; the step itself runs in the
engine's main thread, which signs in to `iam` as the agent, reads the prompt from `home`, starts the container, calls it
over A2A, and removes it again whatever the outcome.

```mermaid
sequenceDiagram
  participant W as Graph worker
  participant E as Engine (main thread)
  participant I as iam
  participant H as home
  participant D as Docker
  participant A as Agent container
  W->>E: agent_step (node, state)
  E->>I: login with the agent's key
  E->>H: GET /api/agent-runtime/prompt
  E->>D: network + container (run folder read-only)
  E->>A: SendMessage (run secret)
  A-->>E: reply and transcript
  E->>D: remove container, network, folder
  E-->>W: agent_step_result
```

### Deploy order

1. Migrate the tenants (`home`'s migration `0016_agent_runtime`) **before** the new `home` starts.
2. Deploy `home`.
3. Deploy this engine.
4. Flows with Agent nodes published before this change must be **published again**.
5. Switch on `NUXT_AGENT_NODES_ENABLED` in `home` and `AGENT_NODES_ENABLED` here **together**, on a test server first,
   and only after `scripts/check-agent-network.sh` passes there.

### Server set-up (before switching it on)

The code cannot enforce these; do them in this order.

1. A server for the engine with Docker. The engine runs as a **non-root** user that may use Docker (access to the
   Docker socket is root on that server).
2. PostgreSQL reachable privately with TLS. The engine's database user gets only what it uses: **no access to
   `agent_prompts` or `agent_prompt_history`**.
3. Firewall rules for agent networks, by direction:
   - **blocked**: connections started by a container to the server itself, to private address ranges (the database
     included), to link-local addresses and to the cloud metadata service;
   - **allowed**: connections started by the engine to a container, and their replies; name resolution; public addresses.

   The model configuration's URL is chosen by a flow designer, so without these rules it can point inside. A model
   endpoint on a private address therefore does not work.
4. Run the check from the server, after setting the rules:

   ```bash
   scripts/check-agent-network.sh <image> <database-host:port>
   ```

   It creates a network like the engine's and prints `PASS` or `FAIL` for: the server, the database, the metadata
   service and a private address unreachable from a container; a public address and name resolution working; the server
   reaching a container. Exit code 0 only when every line passes. It removes what it created.
5. Enough Docker address pools (one network per running step), and the image loaded (`AGENT_IMAGE`).
6. No cloud role attached to the server.
7. In `iam`, `home` must be registered with a **resource URI for each tenant** equal to
   `HOME_TENANT_URL_TEMPLATE` with the tenant filled in. A mismatch shows as `LOGIN_FAILED`.

### What a run looks like

Agents run one after another along the flow's edges; each sees the run input, the form answers and the earlier agents'
replies as its conversation. The reply of each agent is published as `token` progress messages and is the run's
`output`. A step that fails ends the run with the node name and a code; the text of the container, the prompt and the
conversation are never stored or logged. Backlog items for what is not done yet are listed under "Agent execution:" in
[`../backlog.md`](../backlog.md).

| Code | Meaning | What to do |
|---|---|---|
| `DISABLED` | Agent nodes are off here | Switch them on (together with `home`) |
| `NOT_MIGRATED` | The tenant lacks `0016_agent_runtime` | Migrate the tenant |
| `NO_FLOW_VERSION` / "need a published flow version" | The run has no published version | Publish the flow |
| `AGENT_NOT_REGISTERED`, `REPUBLISH_REQUIRED` | The agent was not registered, or no prompt/model was recorded or the model configuration changed | Publish the flow again |
| `LLM_CONFIG_MISSING` | The model configuration was deleted | Publish again with another one |
| `LLM_KEY_UNREADABLE` | The key cannot be decrypted | Check `NUXT_TENANT_SECRET_ENCRYPTION_KEY` matches `home`'s |
| `TENANT_UNKNOWN` | The tenant is not in the registry | Check the tenant registry |
| `LOGIN_FAILED` | `iam` refused the agent's login | Check the resource URI and the agent's registration |
| `PROMPT_FETCH_FAILED`, `PROMPT_VERSION_MISMATCH` | `home` refused the prompt, or served another version | Check `home`; publish again |
| `PROMPT_VARIABLE` | A `{{variable}}` of the prompt has no value | Fix the prompt or the state |
| `NOT_READY`, `MODEL_AUTH_FAILED`, `UNREACHABLE` | The container did not start, the model refused the key, or it cannot be reached | Check image, firewall and key |
| `INPUT_REQUIRED` | The agent asked for input (not supported yet) | Change the prompt |
| `AGENT_REJECTED`, `FAILED`, `CANCELED` | The agent declined, failed or was canceled | See the agent's own code in the message |
| `REPLY_TOO_LARGE` | The reply exceeded `AGENT_MAX_REPLY_BYTES` | Raise it or shorten the reply |
| `STEP_TIMEOUT`, `ABORTED` | The step took too long, or the run was stopped | Raise `AGENT_STEP_TIMEOUT_SEC` |
| `INTERNAL` | Anything unexpected; only the kind of error is kept | Read the engine log |

Logs: one line per step with run, node, agent, container, image, duration and outcome (and the failing call and status
on failure); trace lines only with `NUXT_ADD_DEBUG_LOGS=true`. At start the engine removes containers, networks and run
folders a previous process of the same instance left.

