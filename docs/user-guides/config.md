# Configuration

All configuration is supplied via environment variables. Copy `.env.example` to `.env` for local
development.

The variables are validated at boot (`src/config/config.ts`). If a required one is missing or any value is invalid, the
process logs `Invalid configuration: <VARIABLE> <reason>` and exits with code 1. The message never contains the value.
At start it logs the non-secret values (`iamUrl`, `iamClientId`, timeout, attempts).

## Required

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
| `LIFECYCLE_JOB_MAX_ATTEMPTS` | `6` | Attempts of a `publish`, `retire` or `cleanup` job before it ends `failed` (positive integer). The delay after attempt n is `min(2^n x 30 s, 10 min)`: 60, 120, 240, 480, 600 s with the default, about 25 minutes of waiting in all. |
| `PORT` | `4000` | HTTP port of `GET /health`. |
| `NUXT_ADD_DEBUG_LOGS` | off | `true` logs each call to `iam` (method, URL, status; never the token) and the closing of a run's waiting rows. |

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
2. Set the new variables, then deploy flow-engine (it will not start without them). Until step 3 it logs the
   `claim failed: lane=lifecycle` errors described above.
3. Deploy `home` and run `npm run db:migrate-tenants`.
4. Backfill registrar tokens (`home`'s `/admin/tenants/migrate`).

Runs paused on a form and finished by an older engine may have left rows `waiting`; see the one-off statement in
[`../backlog.md`](../backlog.md) (not run automatically).

## Local Postgres

`docker-compose.yml` starts a `postgres:18` container on host port `5433` (mapped from the
container's `5432`, matching `DATABASE_URL` above) for flow-engine's own isolated dev/test use —
not a stand-in for home's real database. See [`learnings/postgres.md`](../learnings/postgres.md)
for a `postgres:18`-specific volume-mount gotcha if you change this file.

```bash
docker compose up -d
npm run db:migrate
```
