# Flow publishing: keys, iam registration and retirement (flow-engine) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Process `home`'s `publish` jobs (derive each agent's key, register it in `iam`, finalise the version), retire a deprecated version's agents when its last run ends, and clean up abandoned publishes, without ever delaying runs.

**Architecture:** A second poll lane in the main process claims only lifecycle jobs (`publish`, `retire`, `cleanup`) and hands them to an `AgentLifecycleService`; the existing lane claims only `run`/`resume`. Keys are derived with HKDF and never stored; `iam` is called with the tenant's registrar token, decrypted with `home`'s tenant-secret format.

**Tech Stack:** NestJS, TypeScript, Drizzle (node-postgres), Postgres 18, Jest (unit and `*.integration.spec.ts`), `node:crypto`, global `fetch`.

**Spec:** `home/docs/superpowers/specs/2026-12-02-flow-publish-agents-design.md` (repository `TryYourIdeas/home`, branch `feat/flow-publish-agents`; read it with `git -C ../home show feat/flow-publish-agents:docs/superpowers/specs/2026-12-02-flow-publish-agents-design.md`), sections 9.3, 9.5-9.8, 9.11, 10.

**Depends on:** `home`'s `feat/flow-publish-agents` (tenant migration 0015 creates every table this plan uses) and `iam`'s `feat/agent-registration-support`. The working tree carries uncommitted `feat/agent-node` design docs (`docs/index.md`, `docs/architecture/A2A-specs.md`, `docs/architecture/agent-design.md`, `docs/backlog/`): never stage them; always `git add` explicit paths.

## Global Constraints

- Branch `feat/flow-publish-agents` (created from `main`). Commits `feat:` / `bugfix:` / `docs:`, trailer `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Push to the `github` remote only (never `production`); never create the PR.
- Tables are owned and migrated by `home`; this repo only mirrors them in `src/db/schema/tenant.ts` (hand-kept, with the header comment). Exact names and statuses: see `home`'s migration 0015 (`flow_builder_graph_versions`, `agents`, `flow_jobs.graph_version|attempts|run_after`, `tenant_config`).
- Version statuses: `draft`, `publishing`, `publish_failed`, `published`, `deprecated`. Agent statuses: `pending`, `registered`, `retiring`, `retired`, `failed`. Lifecycle job types: `publish`, `retire`, `cleanup`, each with `input = { graphId: string, version: number }`.
- Key derivation (D4), exactly: `tenantKey = hkdfSync('sha256', masterSecret(32 bytes from 64 hex), Buffer.alloc(0), 'tenant:' + tenantSlug, 32)`; `seed = hkdfSync('sha256', tenantKey, Buffer.alloc(0), 'agent:' + iamName + ':v' + graphVersion + ':k' + keyVersion, 32)`; Ed25519 private key = PKCS8 DER `302e020100300506032b657004220420 || seed`. The private key exists only in memory during the call; never logged or stored.
- Registrar token: `tenant_config` row `key = 'iam_registrar_token'`, `value.token` = `base64(iv):base64(tag):base64(ciphertext)`, AES-256-GCM, key = `NUXT_TENANT_SECRET_ENCRYPTION_KEY` (64 hex). A fixed test vector produced by `home`'s `encryptSecret` pins the format in both repos.
- `iam` calls: base `IAM_URL`, client `IAM_CLIENT_ID`, `Authorization: Bearer <registrar token>`, timeout `IAM_HTTP_TIMEOUT_MS` (default 10000). Register `POST /api/clients/:clientId/agents` `{ name: iamName, version: '<graphVersion>.0.0', publicKey, applications: app_ids }`; on `409`, `GET /api/clients/:clientId/agents/:agentId` (agentId = `<iamName>-v<graphVersion>-0-0`), and if its `kid` equals ours `PUT .../applications` with `app_ids`; revoke `POST .../agents/:agentId/keys/:kid/revoke` `{ reason: 'flow version retired' }` (`404` counts as done); remove `DELETE .../agents/:agentId` (`404` counts as done).
- Retry: `attempts + 1`, `run_after = now() + min(2^attempts × 30 s, 10 min)`, at most `LIFECYCLE_JOB_MAX_ATTEMPTS` (default 6); after the last failed publish attempt the version becomes `publish_failed` with `publish_error`. Lease: a lifecycle job `running` with `updated_at < now() - 5 minutes` is reclaimable; the worker renews `updated_at` at least every minute while working.
- Config validated at boot (fail fast, exit with a message naming the variable): `DATABASE_URL`, `AGENT_KEY_MASTER_SECRET` (64 hex), `NUXT_TENANT_SECRET_ENCRYPTION_KEY` (64 hex), `IAM_URL` (http(s) URL), `IAM_CLIENT_ID`, `IAM_HTTP_TIMEOUT_MS`, `LIFECYCLE_JOB_MAX_ATTEMPTS`; all in `.env.example` with comments. Secrets never logged.
- No new runtime dependency.

## Review Focus

1. **A slow or hanging `iam`** while a publish runs: runs of every tenant keep being claimed and processed. (Task 5)
2. **A publish retried after the author changed a profile** (`iam` answers `409`): the agent ends `registered` with the new applications. (Task 7)
3. **An engine crash in the middle of a publish**: after the lease, another claim resumes it and registers only what is missing. (Tasks 5, 7)
4. **A deprecated version's run that paused and resumed**: when the resume completes, the original `waiting` row is closed and retirement fires. (Task 6)
5. **A cleanup whose `iam` deletes keep failing**: the version stays `publish_failed` with the error; it never returns to `draft` with agents left in `iam`. (Task 7)

---

### Task 1: Configuration with boot validation

**Files:**
- Create: `src/config/config.ts` (+ `config.spec.ts`)
- Modify: `src/main.ts` (load and validate before Nest starts), `.env.example`

**Interfaces:**
- Produces: `loadConfig(env = process.env): EngineConfig` throwing `ConfigError` naming the variable; `interface EngineConfig { databaseUrl; agentKeyMasterSecret: Buffer; tenantSecretKey: Buffer; iamUrl: string; iamClientId: string; iamHttpTimeoutMs: number; lifecycleMaxAttempts: number }`; a Nest provider `ENGINE_CONFIG`.

- [ ] **Step 1: Write failing tests**: defaults (10000, 6); each missing required variable named in the error; a 63-character hex secret rejected; a non-URL `IAM_URL` rejected; the error text never contains a secret value.
- [ ] **Step 2: Run** `npx jest src/config`. Expected: FAIL.
- [ ] **Step 3: Implement**; document every variable in `.env.example`.
- [ ] **Step 4: Run** the tests, `npm run lint`, `npx tsc --noEmit -p tsconfig.json`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: validate flow-engine configuration at boot`.

### Task 2: Crypto: agent keys and the tenant secret format

**Files:**
- Create: `src/crypto/agent-keys.ts` (+ spec), `src/crypto/tenant-secret.ts` (+ spec)

**Interfaces:**
- Produces: `deriveAgentKey(input: { master: Buffer; tenantSlug: string; iamName: string; graphVersion: number; keyVersion: number }): { privateKey: KeyObject; publicJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string } }`; `decryptTenantSecret(value: string, key: Buffer): string` (throws on a bad tag or format).

- [ ] **Step 1: Write failing tests**: same inputs → same `x`; changing tenant, name, version or key version changes `x`; the derived key signs and the JWK verifies (`node:crypto` `sign`/`verify` with `null`); the JWK has no `d`; `decryptTenantSecret` decrypts the fixed vector (generate it once by running `home`'s `encryptSecret` with a fixed 64-hex key and plaintext, and paste key, plaintext and ciphertext as constants; the same constants go into a `home` test, see `home`'s plan Task 5) and rejects a tampered ciphertext.
- [ ] **Step 2: Run**. Expected: FAIL.
- [ ] **Step 3: Implement** exactly as Global Constraints say.
- [ ] **Step 4: Run** tests, lint, type check. Expected: PASS.
- [ ] **Step 5: Commit** `feat: derive agent keys and read tenant secrets`.

### Task 3: Mirror home's new tables

**Files:**
- Modify: `src/db/schema/tenant.ts` (`graphVersions`, `agents`, `tenantConfig`, `flowJobs` new columns and `type` enum `['run','resume','publish','retire','cleanup']`), `src/jobs/job.types.ts`
- Modify: `src/db/test/seed.ts` (helpers to create the 0015 tables in the test schema from `home`'s SQL: read `../home/server/db/migrations/tenant/0015_flow_versions_agents.sql` when present, else a copy under `src/db/test/sql/`; the copy is checked in and must match)

- [ ] **Step 1: Write a failing integration spec** that inserts and reads a version, an agent and a `tenant_config` row through the mirror.
- [ ] **Step 2: Run** `npm run test:integration -- schema`. Expected: FAIL.
- [ ] **Step 3: Implement** the mirror and the seed helper.
- [ ] **Step 4: Run**. Expected: PASS.
- [ ] **Step 5: Commit** `feat: mirror flow versions, agents and tenant config`.

### Task 4: The iam registrar client

**Files:**
- Create: `src/iam/registrar-client.ts` (+ spec)

**Interfaces:**
- Produces: `class IamRegistrarClient` with `registerAgent(token, { name, version, publicKey, applications }): Promise<{ agentId: string; subject: string; kid: string; created: boolean }>`, `getAgent(token, agentId): Promise<{ agentId; subject; kid: string | null; applications: string[] } | null>`, `setApplications(token, agentId, applications): Promise<void>`, `revokeKey(token, agentId, kid, reason): Promise<'revoked' | 'already'>`, `removeAgent(token, agentId): Promise<'removed' | 'absent'>`; `class IamCallError extends Error { status: number | null; transient: boolean }` (network, timeout, 5xx and 429 are transient; 4xx other than handled ones are not).

- [ ] **Step 1: Write failing tests** with a stubbed `fetch`: URL, method, headers (bearer token, JSON), body; response mapping; `409` surfaced as `IamCallError` status 409; timeout → transient; the token never appears in an error message.
- [ ] **Step 2: Run**. Expected: FAIL.
- [ ] **Step 3: Implement** with `AbortSignal.timeout(config.iamHttpTimeoutMs)`.
- [ ] **Step 4: Run** tests, lint, type check. Expected: PASS.
- [ ] **Step 5: Commit** `feat: add the iam registrar client`.

### Task 5: Two job lanes, dispatch by type, leases

**Files:**
- Modify: `src/jobs/job-claim.service.ts` (+ integration spec), `src/orchestrator/execution-orchestrator.service.ts` (+ spec), `src/app.module.ts` (second loop)
- Create: `src/agents/agent-lifecycle.service.ts` (skeleton with `process(job)`; full behaviour in Task 7)

**Interfaces:**
- Produces: `claimNext(schemaName, lane: 'runs' | 'lifecycle'): Promise<ClaimedJob | null>` — `runs` claims `type IN ('run','resume')` as today; `lifecycle` claims `type IN ('publish','retire','cleanup') AND (run_after IS NULL OR run_after <= now())`, or a `running` lifecycle job whose `updated_at` is older than 5 minutes (lease reclaim); `renewLease(schemaName, jobId)`; `reschedule(schemaName, jobId, attempts, runAfter, error)`.
- `processNext()` (runs lane) only dispatches `run`/`resume` to workers; `processNextLifecycle()` dispatches to `AgentLifecycleService`, one job at a time per instance, round-robin over tenants like today.

- [ ] **Step 1: Write failing tests**: the runs lane never claims a lifecycle job and vice versa; `run_after` in the future is not claimed; a stale `running` lifecycle job is reclaimed, a fresh one is not; with a lifecycle job blocked on a never-resolving `iam` stub, a `run` job in another tenant is still claimed and processed (Review Focus 1); dispatch by type never builds a worker input for lifecycle jobs.
- [ ] **Step 2: Run** `npm test` and `npm run test:integration`. Expected: FAIL.
- [ ] **Step 3: Implement**; the second loop mirrors `pollLoop` (same error logging, 1 s idle delay) and stops on shutdown.
- [ ] **Step 4: Run** all unit and integration tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat: run lifecycle jobs in their own lane`.

### Task 6: Run identity, completion and the retirement trigger

**Files:**
- Modify: `src/jobs/job-claim.service.ts` (`complete`/`fail` close earlier rows), `src/orchestrator/execution-orchestrator.service.ts` (+ specs)

**Interfaces:**
- Produces: `complete(schemaName, jobId)` and `fail(schemaName, jobId, error)` additionally, in the same transaction, set every other row with the same `run_id` and status `waiting` to the same terminal status; then, if the job's `graph_version` belongs to a `deprecated` version and no row of that version is `pending`/`running`/`waiting`, insert a `retire` job `{ graphId, version }` unless one is already `pending`/`running` for it.

- [ ] **Step 1: Write failing integration specs**: run v1 → waiting → resume completes → original row `completed`, no row of the run left `waiting` (Review Focus 4); v1 deprecated with one paused run → after the resume completes, exactly one `retire` job exists; a second completion does not add another; a `fail` behaves the same; a run of a `published` version never enqueues `retire`.
- [ ] **Step 2: Run**. Expected: FAIL.
- [ ] **Step 3: Implement**.
- [ ] **Step 4: Run**. Expected: PASS.
- [ ] **Step 5: Commit** `bugfix: close a run's earlier rows and trigger retirement when it ends`.

### Task 7: The lifecycle service: publish, retire, cleanup

**Files:**
- Modify: `src/agents/agent-lifecycle.service.ts` (+ unit spec with stubbed client, + integration spec with a local stub `iam` HTTP server)

**Interfaces:**
- Consumes: Tasks 1-6.
- Behaviour, `publish`: read the registrar token (missing → non-transient failure "no registrar token"); for each agent of the version not `registered`: derive, register (or `409` → `getAgent` → same `kid` → `setApplications`; different `kid` → non-transient), store `agent_id`, `subject`, `kid`, `public_jwk`, `status='registered'`, `registered_at`; renew the lease between agents; when all are registered, one transaction: version `published` (`published_at`, `published_by` from the version's existing value or the job's `user_id`), previous `published` → `deprecated`, job `completed`, and enqueue `retire` for the deprecated version if it has no run in progress. A transient error reschedules; a non-transient error or the last attempt sets the agent `error`, the version `publish_failed` with `publish_error` (agent name and reason), the job `failed`.
- `cleanup` (abandon): for each agent with an `agent_id`, `removeAgent`; when all are gone, delete the version's `agents` rows and set the version `draft` with `publish_error = null`; failures reschedule, and after the last attempt the version stays `publish_failed` with the error (Review Focus 5).
- `retire`: set agents `retiring`, `revokeKey` each (`already` counts), set `retired` with `retired_at`; failures reschedule.

- [ ] **Step 1: Write failing tests**: full publish against the stub `iam` (requests and stored values); partial failure then retry registers only the missing agents (Review Focus 3); `409` with the same `kid` → `PUT applications` → registered (Review Focus 2); `409` with a different `kid` → `publish_failed`; a non-transient `iam` 400 → `publish_failed` naming the agent; publish with a previously published version → it becomes `deprecated` and, with no runs in progress, a `retire` job is queued; cleanup success → draft and no agents; cleanup with a failing delete after the last attempt → still `publish_failed` with the error (Review Focus 5); retire revokes and marks `retired`; no log line or error contains the token or private key.
- [ ] **Step 2: Run** unit and integration specs. Expected: FAIL.
- [ ] **Step 3: Implement**.
- [ ] **Step 4: Run** all tests, lint, type check. Expected: PASS.
- [ ] **Step 5: Commit** `feat: publish, retire and clean up flow agents`.

### Task 8: End-to-end across home, iam and flow-engine

**Files:**
- Create: `test/e2e/flow-publish.e2e-spec.ts`, `test/e2e/README.md` (how to run), `package.json` script `test:e2e:agents`

**Interfaces:**
- Harness: a throwaway Postgres 18 container (one database for `home` + flow-engine, one for `iam`, as `iam`'s e2e does; never a shared instance; never print passwords); starts `iam` (`../iam`, `npm run dev` on a free port), `home` (`../home`, migrated and with one provisioned tenant whose slug is 3-63 characters) and flow-engine (this repo) with the variables above; a test signer derives an agent key with the same master secret and logs in to `iam` as the broker would.

- [ ] **Step 1: Write the spec** with these scenarios (spec section 14, "End to end"): an existing flow still runs after the migration; create a flow with two Agent nodes and publish v1 → both agents registered in `iam`, version `published`; an agent logs in to `iam` (test signer) and gets exactly its profile's permission keys for the app; edit → v2 draft; publish v2 while a paused v1 run exists → v1 `deprecated`, the v1 run still resumable; resume and finish it → v1 agents `retired` and refused by `iam`; a publisher lacking a profile permission → `403`; stop `iam` during a publish → `publish_failed` after the attempts (use `LIFECYCLE_JOB_MAX_ATTEMPTS=2` and a short backoff override for the test), start it, **Retry** → `published`.
- [ ] **Step 2: Run** `npm run test:e2e:agents`. Expected: PASS (fix only harness problems here; real defects go back to the owning task with a failing test first).
- [ ] **Step 3: Commit** `test: cover flow publishing end to end`.

### Task 9: Documentation, workspace docs, push

**Files:**
- Modify (this repo): `README.md` (replace the Nest boilerplate with how to run the engine and its variables), `docs/user-guides/config.md`, `docs/user-guides/manual.md` (publish/retire/cleanup lifecycle with a mermaid sequence), `docs/changes.md`, `docs/learnings/` (new file for anything surprising)
- Modify (repository `web/docs`, branch `docs/flow-publish-agents` from its `main`, own PR): amend `architecture/next/adrs/ADR-agent-creation-via-token-exchange.md` (D2: creation through publish in `home`, no token exchange) and `ADR-agent-credential-broker.md` (D14: one shared `agents` table), add `architecture/next/adrs/ADR-flow-versioning-and-publishing.md`, update `agent-master-plan.md` (reverse the "token exchange moves to the engine phase" line, phase 1b scope, lookup contract `app=<appId>` and tenant header) and `architecture/next/adrs/index.md`

- [ ] **Step 1: Write the docs.**
- [ ] **Step 2: Run** `npm run lint`, type check, `npm test`, `npm run test:integration`, `npm run test:e2e:agents`. Report failures by name.
- [ ] **Step 3: Commit** in each repository; push flow-engine `git push -u github feat/flow-publish-agents` and give `https://github.com/TryYourIdeas/flow-engine/compare/main...feat/flow-publish-agents`; push `web/docs` `docs/flow-publish-agents` to its `origin` and give its compare URL (check the remote with `git -C ../docs remote -v`).
