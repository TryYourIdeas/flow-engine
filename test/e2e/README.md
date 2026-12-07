# Flow publishing, end to end

`flow-publish.e2e-spec.ts` runs the scenarios of the flow publishing spec (section 14, "End to end")
against a real Postgres, `iam`, `home` and flow-engine.

```bash
npm run test:e2e:agents
```

It takes about two minutes, one of them the real retry backoff of a failed publish.

## Requirements

- Docker, with `postgres:18-alpine3.22` (or set `E2E_POSTGRES_IMAGE`).
- `../home` and `../iam` checked out with the publishing changes and their dependencies installed
  (`E2E_HOME_DIR` and `E2E_IAM_DIR` point elsewhere). The test does not change tracked files there;
  `nuxt dev` writes their ignored `.nuxt` and `.data` directories, so stop your own dev servers of
  those projects first.

`npx jest --config ./test/jest-e2e.json --testPathPatterns harness-postgres` checks, with a stand-in
`docker`, that the harness removes its container and connects nowhere when the container cannot be used.

## What the harness does

- Starts a Postgres container of its own (`flow-e2e-<random>`, random password, free loopback port)
  with one database for `home` and flow-engine and one for `iam`.
- Starts `iam` and `home` with `nuxt dev`, and flow-engine compiled into `.tmp/e2e-dist`, on free
  ports. `LIFECYCLE_JOB_MAX_ATTEMPTS` is 2.
- Provisions tenant `acme` with `home`'s own script, and creates tenant `legacyco` migrated only up
  to the migration before 0015, with a flow, then migrates it with `db:migrate-tenants`.
- Removes the processes, the container and the build when it ends.

## Isolation

Each process gets an environment built from scratch: nothing from your shell, every name found in the
project's `.env` set to empty and then to a throwaway value where needed, and Nuxt pointed at an
empty dotenv file. `support/no-egress.cjs` is preloaded into every process and refuses connections
that leave the machine; the run prints what it refused. `iam`'s mail service is a local stand-in, and
the test fails if it is called. Values of secrets are blanked in the logs.

## Diagnosing

The run prints the directory of the service logs (`flow-e2e-*` under `TMPDIR`). The scenarios build
on each other: look at the first failure.

A run that is interrupted (for example with Ctrl-C) cannot clean up. Remove what is left with
`docker ps --filter name=flow-e2e-` and `docker rm -f -v <name>`, and stop the `nuxt dev` and
`.tmp/e2e-dist` processes.

## What is not covered as a user would do it

- `home` answers `422` when asked to run a version with Agent nodes (they run in a later phase), so
  the paused run of v1 is queued directly in `flow_jobs`, as the run route would queue it, with the
  agent nodes left out of the engine definition. The test asserts the `422` first. Pausing, resuming
  through `home`'s inbox route, deprecation and retirement are real.
- Users sign in with `home`'s test login (`ALLOW_TENANT_TEST_LOGIN`), not through `iam` SSO.
- `iam`'s client applications (`home`, `billing`) are inserted into its database, not created on its
  admin pages.
- The user interface is not driven; the scenarios use the HTTP APIs.
