# Agent node execution in flow-engine Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A published flow with Agent nodes runs in `flow-engine`: each Agent node starts an agent container, gives it its prompt and the conversation, stores the reply in flow state and removes the container.

**Architecture:** The graph stays in its worker thread; the agent step runs in the main thread behind a port (`AgentStepPort`) reached by request/answer messages. The main thread signs a login assertion with the agent's derived key (a signing module that is the only reader of the master secret), gets a 5-minute `iam` token, reads the prompt from `home`, starts one container on its own Docker network through the Docker Engine API, calls it over A2A `SendMessage`, and removes everything on every outcome. The conversation is a state channel `messages` with an append reducer that the engine adds itself.

**Tech Stack:** NestJS 11, TypeScript, Drizzle (hand-kept mirror of `home`'s tables), `@langchain/langgraph`, `node:http` over the Docker unix socket, `node:crypto`, jest (`*.spec.ts` unit, `*.integration.spec.ts` with Postgres on port 5433), Docker for the opt-in Docker tests.

**Spec:** `docs/superpowers/specs/2026-12-08-agent-node-execution-design.md` (sections 5 to 8 are this plan; section 4 is in `home`, merged as PR #67; the copies of its migrations in Task 2 are read from the sibling `home` checkout when present). The container's own contract is `docs/superpowers/specs/2026-12-07-agent-container-v1-design.md` (sections 5.1, 5.3 to 5.6 and 8).

## Global Constraints

- Execution is off by default: `AGENT_NODES_ENABLED=false` means an Agent node fails the run with "agent nodes are not enabled" and Docker is never touched.
- Never in a log line, error message, job `error`, notification or test snapshot: private key, assertion, token, run secret, model key, prompt text, filled prompt, conversation text, reply text, the agent's `REJECTED` reason.
- Step failure fails the run, no retry. Stored errors name the node and a code only.
- One network per container, no published ports. Container options fixed in code: user = engine uid:gid, read-only root filesystem, all capabilities dropped, `no-new-privileges`, default seccomp (never `unconfined`), memory/CPU/pids limits, no restart. Only host path mounted: the container's own 0700 run folder, read-only at `/run/agent`.
- Labels on everything created: `tryyourideas.flow-engine=<instance>`. Run folders: `AGENT_RUN_DIR/<instance>-<random>`.
- Assertion lifetime `exp = iat + 45` seconds; `aud` = `IAM_ISSUER`; `resource` = tenant home URL.
- The engine refuses to enable agent nodes when it runs as root, and when `HOME_TENANT_URL_TEMPLATE` is not `https` (`http` only for a `localhost` host) or lacks `{tenant}`.
- `ANTHROPIC_BASE_URL` is left out of the container environment when `llm_base_url` is null (the container rejects an empty value).
- Reply over `AGENT_MAX_REPLY_BYTES` (262144) fails the step; it is never cut. Response body read up to 8 MB.
- `.output/` is the deploy process's: never stage it. Commit messages: `feat:`, `bugfix:`, `config:`, `docs:`, `refactor:`; end with the `Co-Authored-By` line. Push the branch, never create the PR.
- Existing behaviour that must not change: the runs-lane claim query does not read newer columns; flows without Agent nodes run exactly as before (no `messages` channel, no new reads).

## Review Focus

Inputs and conditions the spec implies but no task's tests would otherwise exercise, most likely first. Each has its test in the task named after it.

1. A flow that pauses at a form and resumes after an Agent node has run: `messages` survives in the checkpoint, the finished Agent node does not run again, no container is left (Task 9, Task 10).
2. A state value or form value containing `</state`, `<STATE`, braces, unicode, or the text `{{other}}`: it must come out inside its tag, escaped, filled once, never re-expanded (Task 4).
3. A reply or notification with multi-byte or escaped characters near the 8,000-byte limit; a `waiting_for_input` with prefilled values too large to notify (Task 5, Task 10).
4. Parallel Agent nodes where one fails while a sibling is mid-run, and the engine restarting with containers left over: every container, network and folder is removed (Task 8, Task 7).
5. Whole failure paths leak nothing: iam answering 401 or 5xx, home answering 404, bad JSON from the container, a container that never becomes ready: no secret or prompt text appears in any log line or stored error (Task 8).

---

## File structure

```
src/graph/agent-step.port.ts             AgentStepPort, ConversationEntry, AgentStepResult (shared by worker and main)
src/graph/graph-definition.types.ts      + AgentNodeData, 'agent' GraphNode
src/graph/graph-interpreter.ts           agent node, messages channel, run input and form entries, token chunks
src/agent-runtime/agent-signer.ts        signing module
src/agent-runtime/home-prompt.client.ts  GET /api/agent-runtime/prompt
src/agent-runtime/prompt-variables.ts    {{name}} filling
src/agent-runtime/conversation.ts        agent view of the conversation, entries
src/agent-runtime/a2a-client.ts          waitReady, sendMessage
src/agent-runtime/launcher/docker-api.ts Engine API over the unix socket
src/agent-runtime/launcher/container-launcher.ts  ContainerLauncherPort and its implementation
src/agent-runtime/launcher/instance-lock.ts
src/agent-runtime/agent-step.service.ts  steps 1 to 6 of design 5.2
src/worker/worker-messages.types.ts      + agent_step request/answer
scripts/check-agent-network.sh           server firewall check
test/docker/                             opt-in tests with the real image
```

---

### Task 1: Settings

**Files:**
- Modify: `src/config/config.ts`, `src/main.ts`, `.env.example`
- Test: `src/config/config.spec.ts`

**Interfaces:**
- Produces: `EngineConfig.agent: AgentConfig | null` (null when `AGENT_NODES_ENABLED` is not `true`).

```ts
export interface AgentConfig {
  image: string; dockerSocket: string; runDir: string; instance: string;
  stepTimeoutSec: number; maxReplyBytes: number;
  memoryBytes: number; cpus: number; pidsLimit: number;
  homeTenantUrlTemplate: string; iamIssuer: string;
}
```
Defaults as design 5.1 (`dockerSocket` `/var/run/docker.sock`, `instance` = `os.hostname()`, timeout 300, reply 262144, memory 536870912, cpus 1, pids 256).

- [ ] **Step 1: Write the failing tests** in `config.spec.ts`: disabled (unset or `false`) gives `agent === null` and does not read the agent settings (`AGENT_IMAGE`, `AGENT_RUN_DIR`, `HOME_TENANT_URL_TEMPLATE`, `IAM_ISSUER`, ...); the existing required `AGENT_KEY_MASTER_SECRET` and its neighbours are still required as today; enabled with every required variable gives the defaults above; each of `AGENT_IMAGE`, `AGENT_RUN_DIR`, `HOME_TENANT_URL_TEMPLATE`, `IAM_ISSUER` missing throws `ConfigError` naming it; template without `{tenant}`, `http://acme.example.com/{tenant}`-style non-https for a non-localhost host, and `AGENT_STEP_TIMEOUT_SEC=0` each throw naming the variable; `http://{tenant}.localhost:3000` is accepted; enabled when `process.getuid() === 0` throws `ConfigError('AGENT_NODES_ENABLED', ...)` (pass the uid as a parameter of an exported `loadAgentConfig(env, uid)` so the test needs no root); no error message contains a supplied value.
- [ ] **Step 2: Run** `npx jest src/config/config.spec.ts`. Expected: FAIL (`agent` missing).
- [ ] **Step 3: Implement** `loadAgentConfig(env, uid = process.getuid?.())` and call it from `loadConfig`. `main.ts` logs `agentNodes=enabled|disabled` and, when enabled, `agentInstance`, `agentImage` (non-secret). Add every variable to `.env.example` with a comment each.
- [ ] **Step 4: Run** `npx jest src/config`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: settings for running agent nodes`.

---

### Task 2: Schema mirror and the job's flow version

**Files:**
- Modify: `src/db/schema/tenant.ts`, `src/db/test/seed.ts`, `src/db/test/migration-sql.ts`, `src/jobs/job-claim.service.ts`
- Create: `src/db/test/sql/0016_agent_runtime.sql` and `src/db/test/sql/0007_add_llm_configs.sql` (byte-for-byte copies of home's files of the same name, for environments without the sibling checkout)
- Test: `src/db/schema/tenant.integration.spec.ts`, `src/jobs/job-claim.service.integration.spec.ts`

**Interfaces:**
- Produces: Drizzle `llmConfigs` (`id`, `name`, `provider`, `baseUrl`, `model`, `encryptedApiKey`); `agents` gains `promptId`, `promptVersion`, `llmConfigId`, `llmBaseUrl`, `llmModel` (all nullable); `JobClaimService.graphVersionOf(schemaName: string, jobId: string): Promise<number | null>`.

- [ ] **Step 1: Write the failing tests.** Schema test: after `seed` creates the tenant tables, inserting an `agents` row with the five new columns and an `llm_configs` row and selecting them back returns the values. Claim test: a `run` job with `graph_version = 4` gives `graphVersionOf(...) === 4`; a job with none gives `null`; a tenant schema **without** the `graph_version` column (drop it in the test) gives `null` instead of throwing (read it through `to_jsonb(job.*) ->> 'graph_version'`, as `finish` does).
- [ ] **Step 2: Run** `npx jest --testRegex '(tenant|job-claim.service)\.integration\.spec\.ts$'`. Expected: FAIL.
- [ ] **Step 3: Implement.** Add the columns and table to the mirror (comment: mirrors home's `llm_configs`; read-only here). Make the seed apply both SQL files (home's when checked out next to this repo, else the checked-in copies, as `readFlowVersionsMigration` does), and add a test that, when the sibling checkout exists, each copy equals home's file, so the copies cannot drift. Implement `graphVersionOf`. **Do not touch the claim query.**
- [ ] **Step 4: Run** the same command plus `npx jest --testRegex '\.integration\.spec\.ts$'`. Expected: PASS, nothing else broken.
- [ ] **Step 5: Commit** `feat: mirror the agent runtime columns and llm_configs`.

---

### Task 3: Signing module

**Files:**
- Create: `src/agent-runtime/agent-signer.ts`
- Modify: `src/agents/agent-lifecycle.service.ts`, its four construction sites in `src/**/*.spec.ts`, `src/app.module.ts`
- Test: `src/agent-runtime/agent-signer.spec.ts`

**Interfaces:**
- Consumes: `deriveAgentKey`, `keyId` from `src/crypto/agent-keys.ts`.
- Produces:

```ts
export interface SigningAgent { tenantSlug: string; iamName: string; graphVersion: number; keyVersion: number; subject: string; kid: string }
export class AgentSigner {
  constructor(master: Buffer, clock?: () => number /* seconds */);
  static fromConfig(config: Pick<EngineConfig, 'agentKeyMasterSecret'>): AgentSigner; // the only way the secret reaches the module
  publicKeyFor(a: Omit<SigningAgent, 'subject' | 'kid'>): { publicJwk: AgentKey['publicJwk']; kid: string };
  accessTokenFor(a: SigningAgent, iam: { url: string; issuer: string; resource: string; timeoutMs: number }, fetchImpl?: typeof fetch): Promise<string>;
}
export class SigningError extends Error { constructor(message: string, readonly status: number | null) }
```
It never returns or stores a private key. `tenantSecretFor(tenantSlug): Buffer` is a private function of this module returning the master secret for now; every derivation goes through it.

- [ ] **Step 1: Write the failing tests.** (a) `publicKeyFor` equals what `deriveAgentKey` + `keyId` give. (b) With a fake `fetchImpl`: the call is `POST {url}/token`, form body with `grant_type=client_credentials`, `client_assertion_type=urn:ietf:params:oauth:client-assertion-type:jwt-bearer`, `client_assertion`, `resource`; the assertion's header is `{alg:'EdDSA', typ:'client-authentication+jwt', kid}`, claims `iss = sub = subject`, `aud = issuer`, `exp - iat = 45`, a random `jti` different on every call, and its signature verifies with the agent's public key (use `crypto.verify`). (c) Returns `access_token` from the JSON answer. (d) 401, 500, a non-JSON body, a body without `access_token`, a timeout and a network error each throw `SigningError` whose message contains no part of the assertion, the token or the answer body. (e) The module is the only non-spec file that calls `deriveAgentKey` or `crypto.sign` with an agent key (assert with a grep over `src/**`, excluding specs and `src/crypto`). `config.ts` defines the secret and the DI factory calls `AgentSigner.fromConfig`; nothing else reads `agentKeyMasterSecret`.
- [ ] **Step 2: Run** `npx jest src/agent-runtime/agent-signer.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `AgentSigner` (Ed25519 `crypto.sign(null, ...)`, base64url segments). Move the lifecycle service's `deriveAgentKey` use behind `publicKeyFor`: its constructor takes an `AgentSigner` instead of reading `config.agentKeyMasterSecret` (drop that key from its `Pick<EngineConfig, ...>`). Update the four construction sites and `AppModule` (`provide: AgentSigner, useFactory: (c) => AgentSigner.fromConfig(c)`).
- [ ] **Step 4: Run** `npx jest` and `npx jest --testRegex 'agent-lifecycle.*\.integration\.spec\.ts$'`. Expected: PASS (registration behaves as before).
- [ ] **Step 5: Commit** `feat: signing module for agent logins`.

---

### Task 4: Prompt client and variables

**Files:**
- Create: `src/agent-runtime/home-prompt.client.ts`, `src/agent-runtime/prompt-variables.ts`
- Test: `src/agent-runtime/home-prompt.client.spec.ts`, `src/agent-runtime/prompt-variables.spec.ts`

**Interfaces:**
- Produces:

```ts
export function fetchAgentPrompt(a: { homeUrl: string; token: string; timeoutMs: number }, fetchImpl?: typeof fetch): Promise<{ content: string; version: number }>;
export class PromptFetchError extends Error { constructor(message: string, readonly status: number | null) }
export function fillVariables(content: string, state: Record<string, unknown>): string;
export class PromptVariableError extends Error { constructor(readonly variable: string) } // message names the variable only
```

- [ ] **Step 1: Write the failing tests.** Client: `GET {homeUrl}/api/agent-runtime/prompt` with `Authorization: Bearer <token>`, `redirect: 'error'`; returns the JSON; 401, 404, 5xx, a redirect, bad JSON and a timeout throw `PromptFetchError` with status and no body text. Variables (container design §8): `{{ name }}`, `{{name}}` and names with `_` and digits become `<state name="name">value</state>`; strings as they are, numbers, booleans, objects and arrays as `JSON.stringify`; `<state`, `</state`, `<STATE`, `</State` inside a value become `&lt;state` etc. in any letter case (`<` only is rewritten); a value containing `{{other}}` is **not** expanded again; the same variable twice is filled twice; text outside braces is untouched; a missing key or `undefined` throws `PromptVariableError('name')` and the message does not contain the value of any other variable; `null` is JSON `null`.
- [ ] **Step 2: Run** both files. Expected: FAIL.
- [ ] **Step 3: Implement** both, one regex pass for the variables.
- [ ] **Step 4: Run** `npx jest src/agent-runtime`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: read an agent's prompt from home and fill its variables`.

---

### Task 5: Conversation and notification chunks

**Files:**
- Create: `src/graph/agent-step.port.ts`, `src/agent-runtime/conversation.ts`
- Test: `src/agent-runtime/conversation.spec.ts`

**Interfaces:**
- Produces (`agent-step.port.ts`):

```ts
export type Block = { type: string; [key: string]: unknown };
export interface ConversationEntry { role: 'user' | 'agent'; name?: string; node?: string; content: Block[] }
export interface AgentStepResult { reply: string; messages: ConversationEntry[] }
export interface AgentStepPort { run(nodeId: string, state: Record<string, unknown>): Promise<AgentStepResult> }
```
- Produces (`conversation.ts`):

```ts
export function runInputEntry(input: unknown): ConversationEntry | null;            // null when blank or not a string
export function formEntry(values: Record<string, unknown>): ConversationEntry;      // user, name 'form', one text block of JSON
export interface AgentView { history: Array<{ role: 'user' | 'agent'; name?: string; content: Block[] }>; message: { text: string; author?: string } }
export function agentView(entries: ConversationEntry[], nodeId: string): AgentView;
export function splitForNotify(nodeId: string, text: string, maxBytes: number): Array<{ kind: 'token'; nodeId: string; token: string }>;
```

- [ ] **Step 1: Write the failing tests** for design 5.4: `runInputEntry('  ')`, `undefined`, `5` give null; `'hi'` gives `{role:'user', name:'run input', content:[{type:'text', text:'hi'}]}`; `formEntry({a:1})` text is `{"a":1}`. `agentView`: own entries (`node === nodeId`) keep role and blocks, `node` and `name` removed; another node's `agent` entry becomes `user` with its `name` and only its text blocks (an entry with none is dropped); other `user` entries keep their name; newest entry a `user` entry not from this node: it is the message (text joined, `author` its name) and the rest is history; newest entry own or from another agent: whole view is history and message `Continue.`; empty view: no history, message `Carry out your instructions.`; a history that would start with an `agent` entry gets a `user` entry `Carry out your instructions.` before it; entries never carry `node` in the output. `splitForNotify`: every chunk's `JSON.stringify` is at most `maxBytes` UTF-8 bytes for text made of ASCII, emoji (4-byte), `\u0000` control characters and quotes/backslashes (escaped); joining the chunks gives the text exactly; no chunk splits a surrogate pair; empty text gives no chunk.
- [ ] **Step 2: Run** `npx jest src/agent-runtime/conversation.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** `splitForNotify` measures the encoded message, not the characters.
- [ ] **Step 4: Run** the file. Expected: PASS.
- [ ] **Step 5: Commit** `feat: the conversation an agent sees`.

---

### Task 6: A2A client

**Files:**
- Create: `src/agent-runtime/a2a-client.ts`
- Test: `src/agent-runtime/a2a-client.spec.ts` (an `http` server on a random local port as the fake container)

**Interfaces:**
- Consumes: `Block`, `ConversationEntry` shapes from Task 5 (the transcript's entries have no `node`).
- Produces:

```ts
export async function waitReady(baseUrl: string, o: { timeoutMs: number; signal: AbortSignal }): Promise<void>; // throws A2aError
export type A2aOutcome =
  | { state: 'completed'; result: string; messages: Array<Omit<ConversationEntry, 'node'>> }
  | { state: 'input_required' } | { state: 'rejected' }
  | { state: 'failed' | 'canceled'; code: string | null };
export async function sendMessage(o: {
  baseUrl: string; secret: string; text: string; author?: string;
  history: AgentView['history']; runId: string; nodeId: string;
  signal: AbortSignal; maxResponseBytes?: number /* 8 MiB */; maxReplyBytes: number;
}): Promise<A2aOutcome>;
export class A2aError extends Error { constructor(message: string, readonly code: string | null) }
```

- [ ] **Step 1: Write the failing tests.** `waitReady`: polls `GET /readyz` until 200; 503 `{"code":"MODEL_AUTH_FAILED"}` throws `A2aError` with that code at once; never ready within `timeoutMs` throws code `NOT_READY`; abort signal stops it. `sendMessage`: sends `POST /a2a` JSON-RPC `SendMessage` with headers `Authorization: Bearer <secret>` and `A2A-Version: 1.0`, params `{message:{role:'ROLE_USER', messageId, parts:[{text}], metadata:{'tryyourideas.com/run':{runId,nodeId}, 'tryyourideas.com/author'?, 'tryyourideas.com/history'? (only when history is not empty)}}}`; `TASK_STATE_COMPLETED` gives `completed` with the `result` artifact text and the `transcript` artifact's `data.messages`; a reply over `maxReplyBytes` throws `A2aError('REPLY_TOO_LARGE')`, never returns a cut text; `TASK_STATE_INPUT_REQUIRED` → `input_required`; `TASK_STATE_REJECTED` → `rejected` and the status message text appears nowhere in the returned value; `TASK_STATE_FAILED` → `failed` with `status.message.metadata['tryyourideas.com/error'].code`; `TASK_STATE_CANCELED` → `canceled`; JSON-RPC `error` object, a non-JSON body, a body over `maxResponseBytes` (stream is cut), HTTP 401, a missing transcript on `COMPLETED` (use empty messages) each behave as specified: errors throw `A2aError` with no body text in the message. `COMPLETED` without a `result` artifact throws `A2aError('BAD_RESPONSE')`.
- [ ] **Step 2: Run** `npx jest src/agent-runtime/a2a-client.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** with `fetch`, reading the body through a size-limited stream reader. Read `agent-container/test/support/a2a.ts` and `agent-container/test/server.test.ts` for the exact message and response shapes.
- [ ] **Step 4: Run** the file. Expected: PASS.
- [ ] **Step 5: Commit** `feat: a client for the agent container's A2A endpoint`.

---

### Task 7: Launcher and instance lock

**Files:**
- Create: `src/agent-runtime/launcher/docker-api.ts`, `container-launcher.ts`, `instance-lock.ts`
- Test: `src/agent-runtime/launcher/container-launcher.spec.ts`, `instance-lock.spec.ts` (a fake Docker Engine as an `http` server on a temporary unix socket that records requests)

**Interfaces:**
- Consumes: `AgentConfig` (Task 1).
- Produces:

```ts
export interface StartSpec {
  tenant: string; agentId: string; description: string;
  systemPrompt: string; runSecret: string; apiKey: string;
  model: string; baseUrl: string | null; maxRunSec: number; debug: boolean;
  extraFiles?: Record<string, string>; extraEnv?: Record<string, string>; // for tests only, never set by the engine
}
export interface RunningContainer { id: string; name: string; networkId: string; dir: string; address: string /* http://<ip>:8080 */ }
export interface ContainerLauncherPort {
  start(spec: StartSpec): Promise<RunningContainer>;
  stop(c: RunningContainer): Promise<void>;       // removes container, network, folder; each even if another fails; never throws for "not found"
  removeLeftovers(): Promise<void>;               // by label and by folder prefix
}
export class ContainerLauncher implements ContainerLauncherPort { constructor(cfg: AgentConfig, uid?: number, gid?: number) }
export class LauncherError extends Error {}
export function acquireInstanceLock(instance: string): Promise<{ release(): void }>; // throws if the name is taken
```

- [ ] **Step 1: Write the failing tests** against the fake Engine: `start` creates a network (bridge, labelled) then a container whose create request body contains **exactly** the options of design 5.3: `User`, `ReadonlyRootfs`, `CapDrop ['ALL']`, `SecurityOpt ['no-new-privileges']` and no seccomp override, `Memory`, `NanoCpus`, `PidsLimit`, no restart policy, no `PortBindings`, one bind `<dir>:/run/agent:ro` and nothing else mounted, the label, the environment table of 5.3 (values as given there; `ANTHROPIC_BASE_URL` absent when `baseUrl` is null; `AGENT_MAX_RUN_SEC` = given; `NUXT_ADD_DEBUG_LOGS` as given; `PUBLIC_BASE_URL` = `http://<name>:8080`; the three `*_FILE` variables point under `/run/agent`), and environment carries **no** key, secret or prompt text. The run folder is `AGENT_RUN_DIR/<instance>-<random>`, mode 0700, with `system-prompt`, `run-secret`, `api-key` mode 0600 holding the values, plus `extraFiles`; the returned `address` is the container's IP on its network from the inspect answer. `stop` issues removal of container, network and then deletes the folder, and still removes the folder and network when the container removal fails, and ignores "not found". If creating the container fails after the network and folder exist, `start` removes both before throwing. `removeLeftovers` removes every container and network with the label (forced) and every folder in `AGENT_RUN_DIR` starting with `<instance>-`, and nothing else. Lock: acquiring the same name twice in one process fails the second time with a message naming the instance; after `release()` it succeeds; a different name succeeds; a child process holding the name that is killed frees it.
- [ ] **Step 2: Run** `npx jest src/agent-runtime/launcher`. Expected: FAIL.
- [ ] **Step 3: Implement.** `docker-api.ts` is a thin JSON client over `node:http` with `socketPath` and a fixed API version prefix (`/v1.43`); no `docker` binary is ever run. Read `agent-container/compose.yaml` for the user, read-only root and capability options only. There is **no tmpfs** (ADR-agent-container-launcher: the image writes no files); if the Docker test shows the image needs scratch space, that is a design change to record, not something to add here. The lock listens on a Linux abstract unix socket named `\0flow-engine-<instance>`, which the operating system frees when the process ends.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat: start and remove agent containers through the Docker Engine API`.

---

### Task 8: The agent step

**Files:**
- Create: `src/agent-runtime/agent-step.service.ts`
- Test: `src/agent-runtime/agent-step.service.spec.ts` (fakes for tenant registry, tenant db reads, signer, prompt client, launcher, A2A functions, clock), `src/agent-runtime/agent-step.service.integration.spec.ts` (real tenant schema for the two reads)

**Interfaces:**
- Consumes: Tasks 1 to 7.
- Produces:

```ts
export interface StepContext { schemaName: string; jobId: string; runId: string; graphId: string; graphVersion: number }
export class AgentStepError extends Error { constructor(message: string, readonly code: string) }
export class AgentStepService {
  constructor(deps: { config: EngineConfig; tenantDb: TenantDbFactory; registry: TenantRegistryService; signer: AgentSigner; launcher: ContainerLauncherPort; http?: { fetch?: typeof fetch; waitReady?: typeof waitReady; sendMessage?: typeof sendMessage } });
  run(ctx: StepContext, nodeId: string, state: Record<string, unknown>, signal: AbortSignal): Promise<AgentStepResult>;
}
```
`config.agent === null` makes `run` throw `AgentStepError('agent nodes are not enabled', 'DISABLED')` before any other work.

- [ ] **Step 1: Write the failing tests.**
  - Happy path: with the fakes, `run` returns `{reply, messages}` where every returned entry has `node = nodeId` and agent-role entries have `name` = the agent row's `name`; the call order is read rows → token → prompt → fill → start → ready → send → stop; the container receives the filled prompt, the decrypted model key (key encrypted with `encryptTenantSecret` test helper in the spec using the same AES-GCM format), `llm_model`, `llm_base_url`, `AGENT_ID` = `<iam_name>-v<graph_version>-0-0`, and the history/message from `agentView`; the reply text is the `result`.
  - Each failure throws `AgentStepError` with the stated code, after `stop` ran exactly once: agent row missing or not `registered` (`AGENT_NOT_REGISTERED`); `llm_configs` row gone (`LLM_CONFIG_MISSING`); its base URL differs from `llm_base_url` (`REPUBLISH_REQUIRED`); decrypt failure (`LLM_KEY_UNREADABLE`); signer failure (`LOGIN_FAILED`, with status); prompt failure (`PROMPT_FETCH_FAILED`); prompt `version` ≠ `prompt_version` (`PROMPT_VERSION_MISMATCH`); missing variable (`PROMPT_VARIABLE`, message names the variable); not ready (`NOT_READY`) and `MODEL_AUTH_FAILED` at once; outcomes `input_required` (`INPUT_REQUIRED`, message "the agent asked for input, which is not supported yet"), `rejected` (`AGENT_REJECTED`), `failed`/`canceled` (the container's code or `FAILED`/`CANCELED`), `A2aError` (its code); timeout via `AGENT_STEP_TIMEOUT_SEC` (`STEP_TIMEOUT`, fake clock or a 1 s config); external abort of `signal` (`ABORTED`).
  - Cleanup: `stop` runs on every outcome above, including the abort while `start` is still in progress (the container started afterwards is stopped too).
  - Logging (Review Focus 5): run every failure above with a `Logger` spy; the joined log lines and every thrown message contain none of: the key, assertion/token text, the run secret, the prompt text, the filled prompt, the reply, the rejection reason, conversation text. Logged: run id, node id, agent id, container id, the image (`AGENT_IMAGE`, not secret), duration, outcome, and on failure the failing call with its status. Trace lines only when `NUXT_ADD_DEBUG_LOGS=true` (a test shows they are absent when it is not).
  - Integration: the agent row and `llm_configs` row are read from a real tenant schema; an unmigrated schema (no `llm_base_url` column) fails with `AgentStepError` code `NOT_MIGRATED`, not a raw SQL error.
- [ ] **Step 2: Run** both files. Expected: FAIL.
- [ ] **Step 3: Implement** design 5.2 steps 1 to 6. `signal` is combined with `AbortSignal.timeout(stepTimeoutSec * 1000)`. The slug comes from `registry.findSlug(schemaName)`. The model key is decrypted with `decryptTenantSecret(row.encryptedApiKey, config.tenantSecretKey)`; the run secret is `crypto.randomBytes(32).toString('hex')`. The home URL is the template with `{tenant}` replaced by the slug. `AGENT_MAX_RUN_SEC` is `stepTimeoutSec + 60`. `stop` is in a `finally` that also covers a `start` that resolves after the abort.
- [ ] **Step 4: Run** `npx jest src/agent-runtime` and the integration file. Expected: PASS.
- [ ] **Step 5: Commit** `feat: run one agent step`.

---

### Task 9: The Agent node in the graph

**Files:**
- Modify: `src/graph/graph-definition.types.ts`, `src/graph/graph-interpreter.ts`
- Test: `src/graph/graph-interpreter.spec.ts`

**Interfaces:**
- Consumes: `AgentStepPort`, `ConversationEntry`, `runInputEntry`, `formEntry`, `splitForNotify` (Task 5).
- Produces: `GraphNode` gains `{ id: string; type: 'agent'; data: { name: string; description: string } }`; `new GraphInterpreter(llm, checkpointer, agentStep?: AgentStepPort)`.

Rules (design 5.4): only a definition that contains an `agent` node gets the `messages` channel, with an append reducer and default `[]`; it replaces any declared `messages` field. Start: the run input entry (if any) is in the initial state. A form node adds `messages: [formEntry(values)]` **only when the definition has an Agent node** (`hasAgents` is passed to the form handler as to `buildStateAnnotation`); otherwise it returns exactly the resume values as today. An agent node calls `agentStep.run(node.id, state)`, returns `{ output: reply, messages }`, and pushes `token` events from `splitForNotify(node.id, reply, 6000)`. No port: throws `Error('agent nodes are not enabled')`. Flows without Agent nodes behave exactly as before.

- [ ] **Step 1: Write the failing tests** with a fake `AgentStepPort` and the in-memory `MemorySaver`: (a) the end-to-end two-agent case: A then B; B's port call receives a state whose `messages` holds the run input and A's entries, so `agentView` for B shows A's text as a `user` entry named after A; `output` is `replyA + replyB`; (b) parallel A and B after one node: each port call sees the same `messages` (neither sees the sibling's reply), and the final `messages` and `output` order is identical across 20 repeated runs with the fake resolving in random order; (c) run input blank: `messages` starts empty; (d) form node between agents: pauses with `interrupted`, resume continues, the form entry is in `messages`, the agent node that already ran is **not** called again on resume (Review Focus 1) and `messages` kept A's entries; (e) a flow without Agent nodes: no `messages` key in the final state, form node result unchanged, llm node unchanged; (f) no port: the run rejects with `agent nodes are not enabled`; (g) the port rejecting makes `run` reject with that error; (h) an agent node as entry node is still rejected as today (`entryNodeId` rule unchanged); (i) a reply over 6000 bytes yields several `token` events that join to the reply, each within the 8,000-byte notification limit once JSON-encoded in a `WorkerMessage`.
- [ ] **Step 2: Run** `npx jest src/graph/graph-interpreter.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Extend `buildStateAnnotation(fields, hasAgents)` and `buildNodeHandler`; start input becomes `{ input, ...(entry ? { messages: [entry] } : {}) }` only when `hasAgents`.
- [ ] **Step 4: Run** `npx jest src/graph`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: Agent nodes and the conversation in the graph`.

---

### Task 10: Worker bridge, orchestrator, progress and start-up

**Files:**
- Modify: `src/worker/worker-messages.types.ts`, `src/worker/graph-execution.worker.ts`, `src/worker/worker-runner.service.ts`, `src/orchestrator/execution-orchestrator.service.ts`, `src/progress/progress-publisher.service.ts`, `src/app.module.ts`, `src/main.ts`
- Test: `src/worker/worker-runner.service.integration.spec.ts`, `src/worker/worker-runner.service.spec.ts` (new), `src/orchestrator/execution-orchestrator.service.spec.ts`, `src/progress/progress-publisher.service.spec.ts`, `src/progress/progress-publisher.service.integration.spec.ts`

**Interfaces:**
- Consumes: `AgentStepService.run`, `JobClaimService.graphVersionOf`, `ContainerLauncher`, `acquireInstanceLock`.
- Produces: worker messages `{ kind: 'agent_step'; requestId: string; nodeId: string; state: Record<string, unknown> }` (worker → main) and `{ kind: 'agent_step_result'; requestId: string; ok: true; result: AgentStepResult } | { kind: 'agent_step_result'; requestId: string; ok: false; message: string; code: string }` (main → worker); `WorkerData` gains `graphVersion: number | null` and `jobId: string`; `WorkerRunnerService` constructor takes an optional `AgentStepService` (so existing tests still construct it without one).

- [ ] **Step 1: Write the failing tests.**
  - Runner (unit, with a fake worker or a tiny worker script, whichever the existing integration spec uses): an `agent_step` message calls `AgentStepService.run` with a context built from the worker data and answers with `agent_step_result` for the same `requestId`; two requests in flight are answered independently; an `AgentStepError` answers `ok:false` with its message and code; when the worker ends (done, error, exit, terminate) the signal given to every in-flight step is aborted and the runner waits for those steps to finish (containers stopped) before it ends.
  - Runner integration: a real worker with a fake `AgentStepService` runs a definition with two Agent nodes in sequence and returns `token` and `done` messages; a job whose first agent step fails ends with an `error` message naming the node and the code, not the message text of the container.
  - Orchestrator: a run or resume job whose definition has an Agent node reads `graphVersionOf` and passes it; a job whose definition has none does not call `graphVersionOf` (assert it is not called); an agent job with a null version fails with `agent nodes need a published flow version`; the worker's error message is stored as the job `error` unchanged.
  - Progress: a `token` or `error` message is published whole; `error` text is cut to 1,000 characters; a `waiting_for_input` whose JSON exceeds 7,800 bytes is published with every `fields[].value` removed (Review Focus 3); publishing works on a clone, never on the object the orchestrator passes to the inbox task writer, which still holds the values (assert the task writer received them); smaller ones unchanged. Integration: a real `pg_notify` with a 7,900-byte `waiting_for_input` is delivered without the values and a normal one with them.
  - Start-up (unit, `AppModule` pieces or a small `AgentRuntimeBootstrap` provider): with `agent === null` nothing is created and the launcher/lock are never touched; with it enabled the lock is acquired first, then `removeLeftovers()` runs, and a taken lock fails start-up with a message naming the instance.
- [ ] **Step 2: Run** `npx jest src/worker src/orchestrator src/progress` and the integration regex for those files. Expected: FAIL.
- [ ] **Step 3: Implement.** The worker builds an `AgentStepPort` whose `run` posts `agent_step` and resolves from `agent_step_result` messages (a `Map` of pending requests; rejects all of them if the thread is told to exit). `WorkerRunnerService` keeps one `AbortController` per `run`, aborts it in `finally`, and awaits the in-flight steps. `AppModule` provides `AgentSigner`, `ContainerLauncher` (only when enabled; otherwise a launcher that throws), `AgentStepService`, and a bootstrap provider for lock plus `removeLeftovers`.
- [ ] **Step 4: Run** `npx jest` and `npx jest --testRegex '\.integration\.spec\.ts$'`. Expected: all PASS.
- [ ] **Step 5: Commit** `feat: run agent steps for the graph worker`.

---

### Task 11: Docker tests with the real image

**Files:**
- Create: `test/docker/agent-step.docker.spec.ts`, `test/docker/support/fake-anthropic.ts`, `test/docker/support/certs.ts`, `test/jest-docker.json`
- Modify: `package.json` (`test:docker` script)

**Interfaces:**
- Consumes: `ContainerLauncher`, `AgentStepService` pieces, `waitReady`, `sendMessage`.
- Produces: `npm run test:docker` (needs Docker and `AGENT_TEST_IMAGE`, default `agent-container:compose-test`); never part of `npm test`.

- [ ] **Step 1: Write the tests.** Support files: model them on `agent-container/test/support/fake-anthropic.ts` and `certs.ts` (read them first; same endpoints and test certificate approach) and keep them in this repo. The fake listens on all addresses; the test mounts its CA into the run folder through `extraFiles` and sets `NODE_EXTRA_CA_CERTS` through `extraEnv`, and reaches the fake through the network gateway address. Scenarios: (a) start → `waitReady` → `sendMessage` returns `completed` with the fake's scripted reply and a transcript; (b) `docker inspect` of the running container shows the options of design 5.3 (user, read-only root, `CapDrop ALL`, `no-new-privileges`, limits, one read-only bind, label, no port bindings, no secret in `Config.Env`); (c) after `stop` no container, network or run folder with the label or prefix is left; (d) `removeLeftovers` after killing a started container's owner removes it; (e) two containers started together on their own networks cannot reach each other (regression guard: a connection from one to the other's address fails or times out) while the engine can reach both; (f) a model key rejected by the fake makes `waitReady` fail with `MODEL_AUTH_FAILED`; (g) a scripted `request_input` ends `input_required`.
- [ ] **Step 2: Run** `npm run test:docker`. Expected: FAIL first on missing support, then on each scenario as written. Note in the ledger when Docker is unavailable and which scenarios could not run.
- [ ] **Step 3: Fix** whatever the real image shows (launcher options, readiness timing). Anything that changes the design goes in the ledger as a ruling.
- [ ] **Step 4: Run** `npm run test:docker` and `npm test`. Expected: PASS; `npm test` does not include Docker tests.
- [ ] **Step 5: Commit** `feat: tests of the launcher against the real agent image`.

---

### Task 12: Firewall check script, user guides and the rest of the docs

**Files:**
- Create: `scripts/check-agent-network.sh`
- Modify: `docs/user-guides/config.md`, `docs/user-guides/manual.md`, `docs/user-guides/features.md`, `docs/changes.md`, `docs/backlog.md`, `docs/learnings/` (new file or existing topic), `docs/known-issues/`, `docs/index.md`, `README.md`, `.env.example`
- Create: `test/scripts/check-agent-network.spec.ts` (jest, Docker-guarded as in Task 11)

**Interfaces:**
- Produces: `scripts/check-agent-network.sh <image> <database-host:port>`; exit 0 only when every check passes, each check printed as `PASS`/`FAIL <what>`.

- [ ] **Step 1: Write the test.** `bash -n` passes. Run against a developer machine's Docker with no firewall rules, with a local listener standing in for the database: the script exits non-zero and prints `FAIL` for "server reachable from a container" and "database reachable from a container", which are reachable by default (that shows the script can fail). The metadata, public-address and name-resolution lines depend on the machine and are not asserted. Skipped with a message when Docker is unavailable.
- [ ] **Step 2: Run** it. Expected: FAIL (no script).
- [ ] **Step 3: Implement the script** (design section 6): create a new network like the launcher's; from a container on it (`--entrypoint node` with `-e`, no extra tools) check that connections to the network gateway (the server), to the database host:port, to `169.254.169.254:80` and to a private-range address fail; that a public address on 443 and name resolution work; and that the server can reach a listener started in a container on that network. Remove everything it created, also on failure (`trap`).
- [ ] **Step 4: Write the docs.** `config.md`: every `AGENT_*`, `HOME_TENANT_URL_TEMPLATE`, `IAM_ISSUER` row with default and when required, and the start-up refusals. `manual.md`: the deploy order (migrate tenants **before** the new `home` starts, deploy `home`, deploy this engine; `home`'s `config.md` says the same since home#67 merged) and the server set-up of design section 6 in order (server with Docker, non-root engine user in the Docker group, private TLS database with its own user and the missing access to `agent_prompts` and `agent_prompt_history`, firewall rules by direction, running `check-agent-network.sh`, address pools, image loaded, no cloud role), per-tenant `home` app resource URI check, switching on `NUXT_AGENT_NODES_ENABLED` in `home` and `AGENT_NODES_ENABLED` here **together**, the deploy order (migrate tenants, deploy `home`, deploy this engine), how a run with Agent nodes behaves and what each failure code means. `features.md`, `changes.md`, `index.md`. `backlog.md`: the "Agent execution:" entries from the design commit already cover prompt hashes, image pinning, private endpoints, several runs, thinking/effort and per-tenant secrets; link them from the manual rather than copying, and add only what is missing (stuck-run recovery of a run whose engine died, if no entry names it). No entry for a launcher on a separate server: the design rejected it (ADR-agent-engine-servers). `known-issues`: design section 7 limits. `learnings`: anything surprising met during the work.
- [ ] **Step 5: Run** `npm run lint`, `npm run build`, `npm test`, `npx jest --testRegex '\.integration\.spec\.ts$'`; confirm `git status -- .output` is clean. Commit `feat: check the agent network rules; document running agent nodes`.

---

## After the last task

By hand, with the engine, `home`, `iam` and the image against a fake model endpoint (design section 8): publish a flow with two Agent nodes, run it, check that the second agent's answer reflects the first, that no container, network or run folder is left, and that logs hold no secret. Record the result in the PR description. Then switch on `NUXT_AGENT_NODES_ENABLED` and `AGENT_NODES_ENABLED` together on a test server only after `check-agent-network.sh` passes there.
