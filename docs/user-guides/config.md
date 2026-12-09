# Configuration

All configuration is supplied via environment variables. Copy `.env.example` to `.env` for local
development.

The variables are validated at boot (`src/config/config.ts`). If a required one is missing or any value is invalid, the
process logs `Invalid configuration: <VARIABLE> <reason>` and exits with code 1. The message never contains the value.
At start it logs the non-secret values (`iamUrl`, `iamClientId`, timeout, attempts).

## Required

> **The engine does not start without these.** `AGENT_KEY_MASTER_SECRET`, `NUXT_TENANT_SECRET_ENCRYPTION_KEY`,
> `IAM_URL` and `IAM_CLIENT_ID` are new and required, as is `DATABASE_URL`. If one is missing or invalid the process
> exits at boot, so **all runs stop for all tenants**, not only publishing, until it is set. Set them on the server
> **before** deploying this version.

| Variable | Description |
|---|---|
| `DATABASE_URL` | Postgres connection string. In production this is **home's own database** (see [ADR-0005](../architecture/ADR/0005-shared-multi-tenant-database.md)): flow-engine reads `public.tenants` and connects to each tenant schema; it owns and migrates none of those tables. Local dev and tests use a disposable Postgres (`docker-compose.yml`): `postgres://flow_engine:flow_engine@localhost:5433/flow_engine`. |
| `AGENT_KEY_MASTER_SECRET` | Secret. Exactly 64 hex characters (32 bytes), for example from `openssl rand -hex 32`. Every agent's Ed25519 key is derived from it (HKDF-SHA256, per tenant, agent, flow version and key version). No private key is stored. **Keep it, and keep it the same on every instance**: with another value the derived keys no longer match what is registered in `iam`, and a retried publish of an agent already registered fails with "already registered with a different key". |
| `NUXT_TENANT_SECRET_ENCRYPTION_KEY` | Secret. 64 hex characters, **the same value as `home`'s**. Decrypts each tenant's `iam` registrar token (`tenant_config` row `iam_registrar_token`, AES-256-GCM). |
| `IAM_URL` | Base URL of `iam` (`http` or `https`). |
| `IAM_CLIENT_ID` | The `iam` client under which agents are registered; the same as `home`'s `NUXT_IAM_CLIENT_API_ID`. |

## Optional

| Variable | Default | Description |
|---|---|---|
| `IAM_HTTP_TIMEOUT_MS` | `10000` | Timeout of each HTTP call to `iam`, in ms (positive integer). |
| `LIFECYCLE_JOB_MAX_ATTEMPTS` | `6` | Attempts of a `publish` or `cleanup` job before it ends `failed` (positive integer). The delay after attempt n is `min(2^n x 30 s, 10 min)`: 60, 120, 240, 480, 600 s with the default, about 25 minutes of waiting in all. |
| `LIFECYCLE_RETIRE_MAX_ATTEMPTS` | `150` | Attempts of a `retire` job (positive integer), with the same delays: about 24 hours with the default. Higher than the above because the agents' keys stay valid in `iam` until the job succeeds. |
| `PORT` | `4000` | HTTP port of `GET /health`. |
| `NUXT_ADD_DEBUG_LOGS` | off | `true` logs each call to `iam` (method, URL, status; never the token) and the closing of a run's waiting rows. |

## Agent nodes

Off by default. Everything below is checked at start only when `AGENT_NODES_ENABLED=true`; with it off an Agent node
fails the run with `agent nodes are not enabled`. Switch it on **together with** `home`'s `NUXT_AGENT_NODES_ENABLED`
(see the [deploy order](manual.md#running-agent-nodes)).

| Variable | Required | Default | Description |
|---|---|---|---|
| `AGENT_NODES_ENABLED` | | `false` | `true` turns Agent nodes on. |
| `AGENT_IMAGE` | when enabled | | The agent image to start, by digest or image id (not a moving tag). |
| `AGENT_DOCKER_SOCKET` | | `/var/run/docker.sock` | Docker Engine socket of this server. |
| `AGENT_RUN_DIR` | when enabled | | Private folder (mode 0700) for the files each container reads; best on `tmpfs`. |
| `AGENT_ENGINE_INSTANCE` | | host name | Name of this engine, put on everything it creates. **One process per name on a server**: a second one fails at start. |
| `AGENT_STEP_TIMEOUT_SEC` | | `300` | Whole step: login, prompt, container and model. |
| `AGENT_MAX_REPLY_BYTES` | | `262144` | A longer reply fails the step; it is never cut. |
| `AGENT_MEMORY_BYTES` | | `536870912` | Memory limit of each container. |
| `AGENT_CPUS` | | `1` | CPU limit of each container. |
| `AGENT_PIDS_LIMIT` | | `256` | Process limit of each container. |
| `HOME_TENANT_URL_TEMPLATE` | when enabled | | For example `https://{tenant}.tryyourideas.com`. Must equal the resource URI `home` registered in `iam`; `http` only for `localhost` names. |
| `IAM_ISSUER` | when enabled | | Audience of the login assertion: `iam`'s issuer. |

The engine refuses to start with agent nodes enabled when it runs as **root**, when a required value is missing, and
when another engine already runs under the same `AGENT_ENGINE_INSTANCE` on the server. Each message names the variable
or the instance, never a value. `NUXT_ADD_DEBUG_LOGS=true` also adds trace lines for each step.

Fixed, not configurable: the lifecycle lease (a `running` lifecycle job not updated for 5 minutes is taken over), the
lease renewal every 30 s, and the 1 s idle delay of both poll loops.

The `provider` field of an `llm` node is not backed by real provider keys: execution always uses `FakeLlmProvider` (see
[`known-issues/index.md`](../known-issues/index.md)).

## Needed outside this process

- Tenant migration `0015_flow_versions_agents` of `home` applied to every tenant schema. Without it runs still work,
  but the lifecycle loop logs a `claim failed: lane=lifecycle` error for that schema on each pass (about once a second).
- A registrar token per tenant, issued and stored by `home`; nothing to configure here. A publish without one fails
  with `no registrar token`.
- `iam` with its agent registration API and the changes of its branch `feat/agent-registration-support`.

## Deployment order

`home` must not be deployed with flow publishing before this engine is: an older engine claims `publish` jobs and leaves
versions stuck in `publishing`. Order:

1. Deploy `iam`.
2. Set the new variables, then deploy flow-engine (it will not start without them, and no tenant's runs are processed
   while it is down). Stop **every** old engine instance; none may be left running when step 3 starts. Until step 3 the
   new one logs the `claim failed: lane=lifecycle` errors described above.
3. Deploy `home` and run `npm run db:migrate-tenants`.
4. Backfill registrar tokens (`home`'s `/admin/tenants/migrate`).

Runs paused on a form and finished by an older engine may have left rows `waiting`; see the one-off statement in
[`../backlog.md`](../backlog.md) (not run automatically).

## Rollback

**Do not roll flow-engine back below this version while `home` has flow publishing; fix forward if you can.**

An older engine (rolled back, or an instance left running beside the new one) claims **any** `pending` row of
`flow_jobs`, including a lifecycle job waiting for a retry (it ignores `run_after`), runs it as a `resume` and fails it
with `Cannot read properties of undefined (reading 'nodes')`:

| Job consumed | Effect |
|---|---|
| `publish` | The version stays `publishing`: save, retry, abandon and archive are all refused, also for flows without Agent nodes. |
| `cleanup` | Nothing is cleaned up; the version stays `publish_failed`. |
| `retire` | Nothing is retired: the agents keep their status and their keys stay valid in `iam`. |

It also leaves rows `waiting` when a paused run ends (see [`../backlog.md`](../backlog.md)) and queues no `retire` job
at that point.

### If the engine must be rolled back

1. Stop `home` first (or roll it back to a version without publishing), so no new lifecycle job is queued. A rolled back
   `home` cannot create flows in a schema migrated with `0015` (`flow_key` is required and has no default), and there is
   no down migration.
2. Leave the new engine running until this returns no row in **every** tenant schema:

   ```sql
   SELECT id, type, status, attempts, run_after, error FROM flow_jobs
   WHERE type IN ('publish', 'retire', 'cleanup') AND status IN ('pending', 'running');
   ```

   A `retire` job that keeps failing can stay `pending` for about 24 hours. Fix the cause named in `error` and set its
   `run_after = NULL` to retry at once. If the rollback cannot wait, continue: the old engine consumes the job and the
   recovery below queues it again.
3. Stop every new instance and run the query once more (a run ending meanwhile can queue a `retire` job). If it returns
   rows, start the new engine again and repeat step 2. Then start the old engine.
4. Keep `home` stopped (or rolled back) until the new engine is back and **every** old instance is stopped.

### Recovery after an old engine consumed jobs

> The statements below were checked on 2026-12-07 on a throwaway Postgres 18 with synthetic rows consumed by the
> previous engine (commit `479a34b`), without agents that needed a call to `iam`. They have **never been run on real
> data**. Back up the database first.

Stop every old instance and start the new engine. Then, for each tenant schema, run
`SET search_path TO "<tenant schema>";` and the statements below. Each `UPDATE` returns the rows it changed; run it
inside `BEGIN;` and `COMMIT;` (or `ROLLBACK;`) to review them first.

A lifecycle job still `pending` needs nothing, and one left `running` is taken over by the new engine after 5 minutes.

1. See what is stuck and what the old engine consumed:

   <!-- recovery:check -->
   ```sql
   SELECT graph_id, version, updated_at FROM flow_builder_graph_versions WHERE status = 'publishing';

   SELECT id, type, graph_id, graph_version, updated_at FROM flow_jobs
   WHERE type IN ('publish', 'retire', 'cleanup') AND status = 'failed'
     AND error = 'Cannot read properties of undefined (reading ''nodes'')'
   ORDER BY updated_at;
   ```

2. Versions stuck in `publishing`: queue their latest `publish` job again. It is selected by state (a version
   `publishing` whose latest `publish` job is `failed`), whatever the error.

   <!-- recovery:publish -->
   ```sql
   UPDATE flow_jobs j SET status = 'pending', attempts = 0, run_after = NULL, error = NULL, updated_at = now()
   FROM flow_builder_graph_versions v
   WHERE j.type = 'publish' AND j.status = 'failed'
     AND v.graph_id = j.graph_id AND v.version = j.graph_version AND v.status = 'publishing'
     AND j.id = (SELECT l.id FROM flow_jobs l
                 WHERE l.type = 'publish' AND l.graph_id = j.graph_id AND l.graph_version = j.graph_version
                 ORDER BY l.created_at DESC LIMIT 1)
   RETURNING j.id, j.graph_id, j.graph_version;
   ```

3. Consumed `cleanup` jobs: the author can simply press Abandon again. To queue them again instead (only where nothing
   was published or abandoned since):

   <!-- recovery:cleanup -->
   ```sql
   UPDATE flow_jobs j SET status = 'pending', attempts = 0, run_after = NULL, error = NULL, updated_at = now()
   FROM flow_builder_graph_versions v
   WHERE j.type = 'cleanup' AND j.status = 'failed'
     AND j.error = 'Cannot read properties of undefined (reading ''nodes'')'
     AND v.graph_id = j.graph_id AND v.version = j.graph_version AND v.status = 'publish_failed'
     AND j.id = (SELECT l.id FROM flow_jobs l
                 WHERE l.type IN ('publish', 'cleanup') AND l.graph_id = j.graph_id
                   AND l.graph_version = j.graph_version
                 ORDER BY l.created_at DESC LIMIT 1)
   RETURNING j.id, j.graph_id, j.graph_version;
   ```

4. Consumed `retire` jobs (nothing in `home` queues them again):

   <!-- recovery:retire -->
   ```sql
   UPDATE flow_jobs j SET status = 'pending', attempts = 0, run_after = NULL, error = NULL, updated_at = now()
   WHERE j.type = 'retire' AND j.status = 'failed'
     AND j.error = 'Cannot read properties of undefined (reading ''nodes'')'
     AND j.id = (SELECT l.id FROM flow_jobs l
                 WHERE l.type = 'retire' AND l.graph_id = j.graph_id AND l.graph_version = j.graph_version
                 ORDER BY l.created_at DESC LIMIT 1)
     AND EXISTS (SELECT 1 FROM agents a
                 WHERE a.graph_id = j.graph_id AND a.graph_version = j.graph_version AND a.status <> 'retired')
   RETURNING j.id, j.graph_id, j.graph_version;
   ```

5. Once the engine has processed them, check the results. The first query of step 1 should return no row. This one lists
   agents that should be retired and are not; apart from a deprecated version with a run still in progress, it should be
   empty:

   <!-- recovery:verify -->
   ```sql
   SELECT a.graph_id, a.graph_version, a.name, a.status, a.error
   FROM agents a
   JOIN flow_builder_graph_versions v ON v.graph_id = a.graph_id AND v.version = a.graph_version
   JOIN flow_builder_graphs g ON g.id = a.graph_id
   WHERE a.status <> 'retired' AND (v.status = 'deprecated' OR g.archived_at IS NOT NULL);
   ```

   For a row here with no `retire` job to queue again, see "Retire jobs that used up their attempts" in
   [`../backlog.md`](../backlog.md) or report it.

## Local Postgres

`docker-compose.yml` starts a `postgres:18` container on host port `5433` (mapped from the
container's `5432`, matching `DATABASE_URL` above) for flow-engine's own isolated dev/test use —
not a stand-in for home's real database. See [`learnings/postgres.md`](../learnings/postgres.md)
for a `postgres:18`-specific volume-mount gotcha if you change this file.

```bash
docker compose up -d
npm run db:migrate
```

## Agent container

These configure `agent-container/` (a separate image), not the engine. Declared in
[`agent-container/.env.example`](../../agent-container/.env.example). † also matters to the engine.

| Variable | Required | Default | Set by | Purpose |
|---|---|---|---|---|
| `AGENT_ID` | yes | | Engine | `<name>-v<MAJOR>-<MINOR>-<PATCH>`, `^[a-z][a-z0-9-]{2,62}$` |
| `TENANT_ID` | yes | | Engine | Logs and card |
| `AGENT_DESCRIPTION` | yes | | Engine, from the Agent node | Card description, 1 to 1,000 characters |
| `AGENT_SYSTEM_PROMPT_FILE` | yes | | Engine | File holding the system prompt, not empty. A file only: environment values show in `docker inspect` |
| `A2A_RUN_SECRET_FILE` † | yes | | Engine, new for each container | File holding the one-time secret, at least 32 characters |
| `ANTHROPIC_API_KEY_FILE` | yes | | Engine, from the LLM configuration | File holding the key |
| `ANTHROPIC_BASE_URL` | no | `https://api.anthropic.com` | Engine, from the same LLM configuration | Model endpoint ([design](../superpowers/specs/2026-12-07-agent-container-v1-design.md) §5.2) |
| `ANTHROPIC_MODEL` | yes | | Engine, from the LLM configuration or the node's override | |
| `ANTHROPIC_MAX_TOKENS` | no | `32000` | Engine, from the LLM configuration's maximum output size if set | Includes the model's thinking. Capped at the model's limit when the endpoint reports one |
| `ANTHROPIC_THINKING` | no | unset | Engine, from the Agent node | `adaptive`, `enabled`, `disabled` or `between_tools` ([design](../superpowers/specs/2026-12-07-agent-container-v1-design.md) §5.2) |
| `ANTHROPIC_THINKING_BUDGET_TOKENS` | with `enabled` only | | Engine, from the Agent node | At least 1024 and below `ANTHROPIC_MAX_TOKENS`. Lowered if the model's limit is smaller ([design](../superpowers/specs/2026-12-07-agent-container-v1-design.md) §5.2) |
| `ANTHROPIC_EFFORT` | no | unset | Engine, from the Agent node | `low`, `medium`, `high`, `xhigh` or `max` |
| `MAX_CONTINUATIONS` | no | `2` | Image | Continuations after `max_tokens` |
| `PORT` † | no | `8080` | Image | |
| `PUBLIC_BASE_URL` † | yes | | Engine | Address the caller uses, e.g. `http://agent-<run>-<node>:8080`. `http` is allowed because the network is private to the run. No user name, password, query or fragment: the card publishes it |
| `MAX_INPUT_BYTES` † | no | `1048576` | Image | Whole first message, history included |
| `AGENT_IDLE_TIMEOUT_SEC` † | no | `120` | Image | Exit if no task arrives, and after the task ends |
| `AGENT_MAX_RUN_SEC` † | no | `900` | Engine | Backstop only. The engine sets it longer than the node's own time limit |
| `NUXT_ADD_DEBUG_LOGS` | no | `false` | Engine | Trace logs, workspace convention |

`AGENT_RUN_DIR` (default `./run`) and `AGENT_HOST_PORT` (default `8080`) are read only by
`agent-container/compose.yaml`.

A bad or missing setting ends the process with exit code 78, naming the variable and never its value. All `ANTHROPIC_*`,
`OTEL_*` and `*_PROXY` variables are removed after the settings are read; `NODE_USE_ENV_PROXY`, `--use-env-proxy` and
`NODE_TLS_REJECT_UNAUTHORIZED=0` are refused. For an endpoint with a private certificate authority, mount it and set
`NODE_EXTRA_CA_CERTS`.
