# Agent node execution, first slice: design

2026-12-08, revised 2026-12-09 after review. First slice of phase 4 of `web/docs/agent-master-plan.md`. Covers changes in `flow-engine` and `home`.
Status: draft, for review.

## 1. Intent

An Agent node in a published flow runs: the engine starts an agent container, gives it its system prompt and the
conversation so far, stores the reply in flow state and removes the container. This proves that engine and container
work together before the larger parts (credential broker for containers, State API, pause and resume) are built on top.

**Goals**

- A flow with Agent nodes runs end to end on a Linux server with Docker.
- A second Agent node sees what the first one answered.
- The agent's private key never leaves the engine, and no container gets access to any application.
- Execution is off by default. **Publishing is not:** as soon as `home` deploys, flows with Agent nodes need a prompt
  and a model configuration, and those published earlier must be published again.

**Not in this slice**

- Agent tokens for containers, the State API and its tools, writing state fields other than `messages` and `output`.
- Pause and resume when an agent asks for input (the step fails instead).
- Live streaming of the reply. The engine publishes node output only after the graph step ends, today too.
- Thinking, effort and maximum output settings on the node or the model configuration.
- Storing each step's full record (system text, tools, per-request usage). The conversation keeps every message.
- Egress proxy, stuck-run recovery, several runs at once on one engine.
- Model endpoints on private addresses: only publicly routable ones work.
- A harness image pinned per node: one image for the whole engine.
- Prompt content hashes, and checking at publish that every prompt variable is a state field (container design §8).
- Per-tenant secrets and engine servers dedicated to tenants.
- Other LLM providers. The `llm` node and its fake provider stay as they are.

**Would count as failure:** a key, token, prompt or reply in a log; a container that can be reached by another
container; leftover containers piling up; a run that hangs without ending.

## 2. Approaches

| Decision | Considered | Chosen |
|---|---|---|
| Starting containers | Bash script around `docker`; the `docker` program run without a shell; the Docker Engine API from TypeScript | **Engine API**: no command line, options fixed in code, testable against a fake socket |
| Where Docker access lives | Engine on the shared server; a separate launcher service; the engine on its own server | **Own server**, one or more, each with its own Docker. Compromise does not reach the `home` and `iam` processes |
| Reading the system prompt | A service key; the agent's own `iam` token; an engine identity in `iam` | **The agent's own token**, limited to one agent and tenant |

Records: `web/docs/architecture/next/adrs/`. New: `ADR-agent-container-launcher`, `ADR-agent-engine-servers`,
`ADR-agent-prompt-access`, `ADR-agent-per-tenant-secrets`. Amended by this design: `ADR-agent-run-network-isolation`
(a network per container), `ADR-agent-credential-broker` and `ADR-agent-keys-hkdf-derivation` (the broker's first
piece is a signing module), `ADR-agent-prompt-and-conversation` (authentication, parallel nodes).

## 3. Shape

```mermaid
sequenceDiagram
    participant E as flow-engine
    participant I as iam
    participant H as home
    participant D as Docker (same server)
    participant C as agent container
    E->>E: read the agent row and its model configuration (database)
    E->>I: POST /token with an assertion signed by the agent's key
    I->>H: permission lookup (existing)
    I-->>E: 5-minute token, audience = the tenant's home
    E->>H: GET /api/agent-runtime/prompt (Bearer)
    H-->>E: prompt text and version
    E->>E: fill {{variables}} from flow state
    E->>D: create network, files, container; start
    E->>C: wait for /readyz, then SendMessage with the run secret
    C-->>E: task with result and transcript
    E->>D: remove container and network, delete files
    E->>E: append to messages and output
```

## 4. `home`

### 4.1 Agent node

- The node data gains `llmConfigId` (required to publish) and `model` (optional override). The config panel gets a
  selector of the tenant's model configurations and the override field.
- `promptName` and `promptVersion` already exist. Publishing now requires both and resolves them to a stored prompt:
  the current row first, else the newest matching row of `agent_prompt_history`.
- Publishing requires the publisher to hold `read:llm-configs`, and the configuration's base URL to be `https` or unset.

### 4.2 What publishing records

New columns on `agents` (migration owned by `home`, applied to every tenant schema): `prompt_id`, `prompt_version`,
`llm_config_id`, `llm_base_url` (null means the default), `llm_model` (the override, else the configuration's model).
A change in any of them queues a registered agent again, like a change of applications does today.

### 4.3 Access to `home`

Publishing adds the tenant's own `home` application (`tenant_config`, `iam_integration.appId`) to every agent's
applications, so `iam` can issue the agent a token for it. The warning "grants only global permissions: its agents
will not be able to log in" goes. The token's scope holds whatever `home` and global permissions the profile grants;
no other `home` route accepts an `iam` access token (some accept `home` API keys as bearer values).

### 4.4 Prompt route

`GET /api/agent-runtime/prompt`, no parameters: **the token says which prompt**, so an agent can read only its own.

- `requireAccessToken` from `nuxt-iam-client`: issuer `NUXT_IAM_ISSUER`, principal `agent` only, audience the
  registered origin of the tenant (`tenantOrigin(slug)`; the tenant is found from the Host as on every route, and the
  audience is never taken from the request). The `tenant_id` claim must equal the tenant's slug.
- The agent row is found by `subject` = the token's `sub`. It must be `registered`, and its flow version `published` or
  `deprecated`.
- Answer: `{ "content": "…", "version": 3 }`. Anything else is 401 or 404 without detail.
- Each call is written to the API access log with the agent as actor. The content is not logged.
- In the permission manifest as ungated, since it checks its own token. With an OpenAPI entry.

### 4.5 Running

`NUXT_AGENT_NODES_ENABLED` (default `false`). Off: running a flow with Agent nodes is refused, as today. On: the run's
engine definition includes them as `{ id, type: 'agent', data: { name, description } }`. An Agent node still cannot be
the entry node. `messages` is reserved: publishing rejects a state field of that name whose type is not `messages`,
and a form field of that name. A flow does not have to declare it; the engine adds it (5.4).

## 5. `flow-engine`

### 5.1 Settings

All in `.env`. Checked at start-up when agent nodes are enabled.

| Variable | Default | Purpose |
|---|---|---|
| `AGENT_NODES_ENABLED` | `false` | Off: an Agent node fails the run with "agent nodes are not enabled" |
| `AGENT_IMAGE` | required | Image to start, by digest or image id |
| `AGENT_DOCKER_SOCKET` | `/var/run/docker.sock` | |
| `AGENT_RUN_DIR` | required | Private folder for the per-container files, best on `tmpfs` |
| `AGENT_ENGINE_INSTANCE` | host name | Name of this engine, on everything it creates. One process per name on a server (5.3) |
| `AGENT_STEP_TIMEOUT_SEC` | `300` | Whole step: token, prompt, container and model |
| `AGENT_MAX_REPLY_BYTES` | `262144` | A longer reply fails the step; it is never cut |
| `AGENT_MEMORY_BYTES` / `AGENT_CPUS` / `AGENT_PIDS_LIMIT` | `536870912` / `1` / `256` | Per container; not yet measured |
| `HOME_TENANT_URL_TEMPLATE` | required | e.g. `https://{tenant}.tryyourideas.com`. Must equal the resource URI `home` registered; `http` only for `localhost` names |
| `IAM_ISSUER` | required | Audience of the login assertion |

The input limit of 1 MB, conversation included, is the container's own default. `IAM_URL` and the secrets already exist. The engine refuses to enable agent nodes when it runs as root.

### 5.2 The node

**Where the step runs.** The graph stays in its worker thread; the agent step runs in the **main thread**, which owns
the database connections, secrets, outbound calls and Docker. In the worker, the node handler calls a port,
`AgentStepPort.run(nodeId, state)`, implemented as a request message to the main thread with a request id and an
answer message back (graph tests fake the port). If the worker ends for any reason, the main thread aborts the run's
steps and removes their containers.

**What the main thread needs to know.** The tenant slug comes from the tenant registry, as for publishing. The flow
version is `flow_jobs.graph_version`, which `home` already sets on both `run` and `resume` jobs. It is read **only for
a job whose definition has Agent nodes**, not added to the claim query: that query avoids newer columns so that an
unmigrated tenant's runs still work. A job without a version cannot have Agent nodes.

**Engine schema.** The engine's hand-kept Drizzle schema gains `llm_configs` and the five new `agents` columns.

**Signing.** One module, the first piece of the credential broker, is the only code that reads the master secret and
derives agent keys. It gives out public keys (registration, which moves behind it) and access tokens, never a private
key. The tenant's secret comes from one function inside it, `tenantSecretFor(tenant)`, so that per-tenant secrets
later change only that.

Steps:

1. Read the `agents` row for (graph, version, node): it must be `registered`. Read its `llm_configs` row: its base URL
   must still equal `llm_base_url`, else the step fails ("republish the flow"). If the row is gone, the step fails with `LLM_CONFIG_MISSING` and the flow must be published again with another configuration (`home` refuses to delete a configuration that live agents use, so this is a leftover case). Decrypt the key.
2. The signing module makes the assertion. Header: `alg EdDSA`, `typ client-authentication+jwt`, `kid` from the row.
   Claims: `iss` and `sub` both the row's `subject`, `aud` = `IAM_ISSUER`, `iat`, `exp` = `iat` + **45 s** (`iam`
   refuses more than 60 s by its own clock), random `jti`.
3. It requests the token: `POST {IAM_URL}/token`, form encoded, with `grant_type=client_credentials`,
   `client_assertion_type=urn:ietf:params:oauth:client-assertion-type:jwt-bearer`, `client_assertion`, and
   `resource` = the tenant's home URL.
4. Fetch the prompt. Its version must equal `prompt_version`.
5. Fill the variables as the container design §8 says: `{{name}}` (letters, digits, `_`, spaces allowed inside the
   braces) becomes `<state name="name">value</state>`; text as it is, other types as JSON; `<state` and `</state`
   inside a value get their `<` written as `&lt;`, in any letter case; one pass. A variable with no value fails the step.
6. Start the container (5.3), call it (5.4), remove it.

The private key, token, prompt and model key stay in memory, except for the files of 5.3.

### 5.3 Launcher

`ContainerLauncherPort { start(spec): Promise<RunningContainer>; stop(handle): Promise<void>; removeLeftovers() }`,
implemented over the Engine API on the Unix socket. The engine reaches containers by their network address, so it and
rootful Docker must run on the same Linux host (not Docker Desktop, not rootless Docker).

- **One network per container** (stricter than one per run; amends D13). A normal bridge network, so a public model
  endpoint is reachable. No published ports.
- Files `system-prompt`, `run-secret`, `api-key` (0600) in a new 0700 folder `AGENT_RUN_DIR/<instance>-<random>`, one
  per container, mounted read-only at `/run/agent`. This is the only host path mounted.
- Fixed options: user = the engine's uid and gid (so it can read the files), read-only root filesystem, all
  capabilities dropped, `no-new-privileges`, default seccomp, the memory, CPU and process limits, no restart.
- Environment, and nothing else from the node (container design §5.1):

  | Variable | Value |
  |---|---|
  | `AGENT_ID` | `<iam_name>-v<graph_version>-0-0` |
  | `TENANT_ID` | the slug |
  | `AGENT_DESCRIPTION` | the node's description |
  | `AGENT_SYSTEM_PROMPT_FILE`, `A2A_RUN_SECRET_FILE`, `ANTHROPIC_API_KEY_FILE` | the three files under `/run/agent` |
  | `ANTHROPIC_MODEL` | `llm_model` |
  | `ANTHROPIC_BASE_URL` | `llm_base_url`. **Left out when null**: the container refuses an empty value |
  | `PUBLIC_BASE_URL` | `http://<container name>:8080` |
  | `AGENT_MAX_RUN_SEC` | the step timeout plus 60 |
  | `NUXT_ADD_DEBUG_LOGS` | as the engine's |
- Ready: `GET /readyz` at the container's address on its network, up to 30 s. `MODEL_AUTH_FAILED` fails at once.
- `stop` removes container, network and folder, each even if another fails. It runs on every outcome.
- Everything carries the label `tryyourideas.flow-engine=<instance>`.
- **One process per instance name on a server.** Before anything else the engine takes a lock for its name, one the
  operating system releases when the process ends; if the name is taken it does not start. Holding the lock, it removes
  the containers and networks with its label and the folders with its name prefix. Two engines on one server need
  different names.
- Flow data only ever fills values in the request body.

### 5.4 Calling the agent

A small JSON-RPC client in the engine (my call; no SDK dependency): `SendMessage` with `A2A-Version: 1.0` and the run
secret (32 random bytes). It calls the container's network address, never the URL on the card. The response body is
read up to 8 MB.

**The conversation.** For a definition with Agent nodes, the interpreter adds the state channel `messages` itself, with
an **append** reducer (today every field but `output` is replaced on write). Entries are written by:

- the run input, if it is not blank: put in the initial state when the run starts (`user`, name "run input");
- a form node: returns one entry with its submitted values as JSON (`user`, name "form"), besides the values;
- an agent node: returns the step's messages, with every block and their roles, marked with the node.

The replies of an `llm` node are not added: its provider is still a placeholder.

For an agent node, build its view of the conversation:

- its own earlier entries keep their roles and blocks;
- from other nodes, only the text of their `agent` entries, as `user` with the node's agent name;
- everything else as it is, with its name.

The newest entry, if it is a `user` entry not written by this node, is the new message, and the rest is the history.
Otherwise the whole view is the history and the message is "Continue.". With an empty view the message is "Carry out your
instructions." and there is no history. A history that would start with an `agent` entry gets that same sentence as a
`user` entry before it. Entries and message follow the container design §5.5.

**Parallel Agent nodes are allowed.** Each sees the conversation as it was when its step began, not its siblings'
replies. Their entries and `output` are appended in the graph library's order, which is the same every time for the
same flow and does not depend on which finished first. Every container started for a run is removed when the run ends,
including a sibling still running when one fails.

**What comes back**

| Task state | Step |
|---|---|
| `COMPLETED` | The `result` text is appended to `output`; the transcript's messages to `messages` |
| `INPUT_REQUIRED` | Fails: "the agent asked for input, which is not supported yet" |
| `REJECTED` | Fails with `AGENT_REJECTED`. The agent's reason is model text that can quote the prompt or conversation, so it is neither stored nor logged |
| `FAILED`, `CANCELED`, timeout, bad response | Fails with the container's error code, or the engine's |

A failed step fails the run, with no retry, as run jobs do today. Errors stored on the job name the step and a code;
they hold no secret, prompt or conversation.

### 5.5 Progress

PostgreSQL notifications carry about 8,000 bytes. The reply is published as several `token` messages, each small enough
after JSON encoding. Reusing `token`, which means model output as it arrives, is deliberate: `home`'s run view already
reads it, and here it carries the finished reply in pieces. A `waiting_for_input` message too large to notify is sent without the field values; the inbox
task keeps them.

### 5.6 Logs

Run, node, agent id, container id, duration, outcome, exit code and, on failure, which call failed with its status.
Debug lines behind `NUXT_ADD_DEBUG_LOGS`. Never the values listed in "would count as failure".

## 6. Server set-up (before switching it on)

Documented in the user guide; the code cannot enforce them.

- A server for the engine with Docker, the engine running as a non-root user allowed to use Docker.
- PostgreSQL reachable privately with TLS. A database user for the engine with only what it uses: no access to
  `agent_prompts` or `agent_prompt_history`.
- **Firewall rules for agent networks,** by direction:
  - blocked: connections **started by a container** to the server itself, private address ranges (the database
    included), link-local addresses and the cloud metadata service;
  - allowed: connections started by the engine to a container, and their replies; name resolution; public addresses.

  The model configuration's URL is chosen by a flow designer, so without these rules it can point inside. It follows
  that a model endpoint on a private address does not work in this slice.
- A script run on the server after setting the rules, which checks from a container on a new agent network that the
  server, the database and the metadata service are unreachable, that a public address and name resolution work, and
  that the server can reach the container.
- Enough Docker address pools; the image loaded; no cloud role attached to the server.
- Tenants and flows: `home` must be registered in `iam` with a resource URI for the tenant. Flows with Agent nodes
  published before this change must be published again.

`home`'s engine health check assumes one engine address. With more than one engine it needs a change first.

## 7. Known limits

- A model configuration deleted by other means, or whose base URL was changed, fails every run of the flows that use it until they are published again.

- One run at a time per engine: a step can hold the others for up to 5 minutes.
- A run whose engine dies stays `running` (existing known issue). Its containers are removed when the engine restarts.
- A compromised engine server still holds the database login, the tenant secret key and the agent master secret.
- Rootful Docker: access to the socket is root on that server.
- The conversation grows with every step; over 1 MB the container refuses it and the step fails.

## 8. Tests

- Engine unit tests against a fake Docker socket, fake `iam`, fake `home` and a fake A2A server: each outcome of 5.4,
  each failure of 5.2, cleanup after every one of them, and no secret in any log line.
- Engine graph and worker tests: the append reducer, parallel Agent nodes, the three writers of `messages`, the
  worker-to-main request and cleanup when the worker dies.
- Docker tests: the real image against the fake Anthropic endpoint, checking the options of 5.3, that the engine can
  reach the container, that nothing is left behind, and (a regression guard) that two containers cannot reach each
  other. The firewall rules depend on the server and are checked there by the script of section 6.
- `home`: publish validation and recorded columns, the prompt route's refusals (wrong tenant, audience, principal,
  retired agent), the run switch, component tests for the new fields.
- End to end by hand: `iam` + `home` + engine + image with a fake model endpoint.

## 9. Order of work

1. `home`: migration, node settings, publishing, prompt route (deploy first: the engine reads the new columns).
2. `flow-engine`:
   - data and plumbing: schema additions, reading `graph_version`, the worker-to-main request;
   - signing module, token and prompt client;
   - launcher and instance lock, A2A client;
   - agent node, `messages`, progress;
   - the firewall check script and server documentation.
3. Server set-up, check, then switch on.

## 10. Left to the builder

Module and file layout, how the instance lock is taken, the HTTP client used for the socket, the Docker API version to ask for, test fixtures, wording
of error messages.
