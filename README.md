# flow-engine

A NestJS worker process that executes the flows queued by `home`'s flow builder, and manages the identities of the
agents in them. It has no UI and no API beyond `GET /health`. It works on `home`'s own Postgres database: it finds
tenants in `public.tenants` and reads and writes each tenant schema, whose tables `home` owns and migrates.

Two independent loops run in the process:

- **runs**: `run` and `resume` jobs, each executed in a `worker_thread`;
- **lifecycle**: `publish`, `retire` and `cleanup` jobs, which derive agent keys and register, revoke and remove agents
  in `iam`. A slow `iam` does not delay runs.

## Run it

```bash
npm install
cp .env.example .env        # then fill in the two secrets, IAM_URL and IAM_CLIENT_ID
docker compose up -d        # local Postgres on localhost:5433
npm run db:migrate
npm run start:dev
```

For a production build run `npm run build`, then `node dist/src/main.js` (the `start:prod` script points at
`dist/main`, which the build does not produce; see [`docs/backlog.md`](docs/backlog.md)).

## Configuration

Validated at boot: the process exits naming the variable that is missing or invalid. Secret values are never logged.

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `DATABASE_URL` | yes | | `home`'s Postgres database |
| `AGENT_KEY_MASTER_SECRET` | yes | | 64 hex characters; agent signing keys are derived from it |
| `AGENT_NODES_ENABLED` | no | `false` | Runs Agent nodes; more `AGENT_*` settings in [`docs/user-guides/config.md`](docs/user-guides/config.md#agent-nodes) |
| `NUXT_TENANT_SECRET_ENCRYPTION_KEY` | yes | | 64 hex characters; the same value as in `home` |
| `IAM_URL` | yes | | `http(s)` base URL of `iam` |
| `IAM_CLIENT_ID` | yes | | `home`'s `iam` client id |
| `IAM_HTTP_TIMEOUT_MS` | no | `10000` | timeout of each call to `iam` |
| `LIFECYCLE_JOB_MAX_ATTEMPTS` | no | `6` | attempts of a publish or cleanup job |
| `LIFECYCLE_RETIRE_MAX_ATTEMPTS` | no | `150` | attempts of a retire job (about 24 hours) |
| `PORT` | no | `4000` | port of `GET /health` |
| `NUXT_ADD_DEBUG_LOGS` | no | off | `true` adds tracing log lines |

Details and deployment order: [`docs/user-guides/config.md`](docs/user-guides/config.md).

## Tests

```bash
npm test                    # unit tests, no database
npm run test:integration    # *.integration.spec.ts, needs a disposable Postgres at DATABASE_URL
npm run test:e2e:agents     # home + iam + flow-engine end to end, see test/e2e/README.md
npm run test:e2e            # everything under test/e2e
```

To run some integration specs only, use `npm run test:integration -- --testPathPatterns <name>`.

## Documentation

Start at [`docs/index.md`](docs/index.md).
