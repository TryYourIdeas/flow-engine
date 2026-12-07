# A2A protocol — what is required to implement it

**Protocol version covered:** A2A **v1.0** (latest released at the time of writing; previous 0.3.0,
0.2.6, 0.1.0). The normative source is `spec/a2a.proto`; the human-readable spec is
<https://a2a-protocol.org/latest/specification/>. If this document and the live spec disagree, the
spec wins.

**Purpose of this document:** a protocol-level checklist of what an A2A implementation must and may
do, **including the optional features**. How flow-engine applies it is in
[`agent-design.md`](agent-design.md).

**Provenance.** Requirements below are tagged:

- **MUST / SHOULD / MAY** — normative language taken from the spec pages read during research
  (specification, "Life of a Task", "Enterprise-ready").
- **[verify]** — taken from secondary guidance and not confirmed in the spec text read; confirm
  against `a2a.proto` before relying on it. Known gaps: the numeric JSON-RPC code of each A2A error
  other than `TaskNotFoundError` (-32001), the exact `SendMessageConfiguration` field set, and the
  precise shape of the security-scheme JSON.

## 1. Mental model

- **MCP** connects an agent to tools/data. **A2A** connects an agent to another agent. An agent
  usually uses both.
- A2A agents are **opaque**: peers see only the Agent Card, Messages, Tasks and Artifacts — never
  each other's prompts, tools, memory or model.
- Three roles: **user**, **A2A client** (acts for the user), **A2A server / remote agent** (does the
  work). One process can be a server to its caller and a client to its delegates.
- Three layers: (1) canonical data model, (2) abstract operations, (3) protocol bindings.

## 2. Conformance levels

| Level | What | Requirement |
|---|---|---|
| Core | Agent Card served; `SendMessage`, `GetTask`, `ListTasks`, `CancelTask` | **MUST** — "all implementations must support the fundamental operations" (spec §3.1) |
| Capability-gated | Streaming (`SendStreamingMessage`, `SubscribeToTask`), push notifications, extended agent card | Optional; each requires its flag in `capabilities` and returns a specific error when absent |
| Optional | Extensions, signed Agent Cards, extra bindings, multi-tenant `tenant` routing, custom bindings | MAY |

An implementation **MUST NOT** advertise a capability it does not implement (and vice versa:
declaring `streaming: true` obliges it to implement streaming).

## 3. Data model

### 3.1 Agent Card (`AgentCard`)

Served by every server (**MUST** be available). Required fields:
`name`, `description`, `supportedInterfaces`, `version`, `capabilities`, `defaultInputModes`,
`defaultOutputModes`, `skills`. Optional: `provider`, `documentationUrl`, `iconUrl`,
`securitySchemes`, `securityRequirements`, `signatures`.

- **`AgentInterface`**: required `url`, `protocolBinding` (open string; core values `JSONRPC`,
  `GRPC`, `HTTP+JSON`), `protocolVersion`; optional `tenant`. The **first** entry is the preferred
  interface. Clients **MUST** set `tenant` to exactly the selected interface's value, or omit it if
  the interface has none.
- **`AgentSkill`**: required `id`, `name`, `description`, `tags`; optional `examples`, `inputModes`,
  `outputModes`, `securityRequirements`.
- **`AgentCapabilities`** (all optional): `streaming`, `pushNotifications`, `extendedAgentCard`,
  `extensions[]` (`AgentExtension`: `uri`, `description`, `required`, `params`).
- **`AgentCardSignature`**: required `protected`, `signature` (base64url); optional `header`.
- **Discovery:** `GET https://{host}/.well-known/agent-card.json` returns the card. Servers
  **SHOULD** send `Cache-Control: max-age` and an `ETag`; clients **SHOULD** use conditional requests.
  Registries and direct configuration are other valid discovery paths.
- **Extended card:** richer card returned by `GetExtendedAgentCard`; requires
  `capabilities.extendedAgentCard: true` and **MUST** require authentication using a scheme declared in
  the public card. Clients **SHOULD** replace their cached card with it for the session.

### 3.2 Message

Required: `messageId`, `role`, `parts`. Optional: `contextId`, `taskId`, `metadata`, `extensions`,
`referenceTaskIds`. `Role` = `ROLE_USER` | `ROLE_AGENT` (`ROLE_UNSPECIFIED` is invalid in practice).

### 3.3 Part

**MUST** contain exactly one of: `text`, `raw` (bytes, base64 in JSON), `url`, `data` (JSON value).
Optional: `metadata`, `filename`, `mediaType`. (v1.0 has no `kind` discriminator.)

### 3.4 Task and TaskStatus

`Task`: required `id` (server-generated), `status`; optional `contextId`, `artifacts`, `history`,
`metadata`. `TaskStatus`: required `state`; optional `message`, `timestamp`.

**States** (`TASK_STATE_*`):

| Kind | States |
|---|---|
| Initial / active | `SUBMITTED`, `WORKING` |
| Interrupted (resumable) | `INPUT_REQUIRED`, `AUTH_REQUIRED` |
| Terminal | `COMPLETED`, `FAILED`, `CANCELED`, `REJECTED` |

A task in a terminal state **cannot be restarted**; sending it a message is an error
(`UnsupportedOperationError`).

### 3.5 Artifact and stream events

- `Artifact`: required `artifactId` (unique within the task), `parts` (≥1); optional `name`,
  `description`, `metadata`, `extensions`.
- `TaskStatusUpdateEvent`: required `taskId`, `contextId`, `status`; optional `metadata`.
- `TaskArtifactUpdateEvent`: required `taskId`, `contextId`, `artifact`; optional `append`,
  `lastChunk`, `metadata`.
- `StreamResponse`: exactly one of `task`, `message`, `statusUpdate`, `artifactUpdate`.
- In v1.0 there is no `final` flag on status events: the stream closing means the task reached a
  terminal (or interrupted) state.

## 4. Operations

| Operation | JSON-RPC / gRPC name | REST | Gating |
|---|---|---|---|
| Send message | `SendMessage` | `POST /message:send` | Core |
| Send streaming message | `SendStreamingMessage` | `POST /message:stream` (SSE) | `streaming` |
| Get task | `GetTask` | `GET /tasks/{id}` | Core |
| List tasks | `ListTasks` | `GET /tasks` | Core |
| Cancel task | `CancelTask` | `POST /tasks/{id}:cancel` | Core |
| Subscribe to task | `SubscribeToTask` | `POST /tasks/{id}:subscribe` (SSE) | `streaming` |
| Create push config | `CreateTaskPushNotificationConfig` | `POST /tasks/{id}/pushNotificationConfigs` | `pushNotifications` |
| Get / List push config | `Get…` / `ListTaskPushNotificationConfigs` | `GET /tasks/{id}/pushNotificationConfigs[/{configId}]` | `pushNotifications` |
| Delete push config | `DeleteTaskPushNotificationConfig` | `DELETE /tasks/{id}/pushNotificationConfigs/{configId}` | `pushNotifications` |
| Get extended card | `GetExtendedAgentCard` | `GET /extendedAgentCard` | `extendedAgentCard` |

Behavioural rules:

- **Reply type.** `SendMessage` returns either a `Message` or a `Task`. Agents are *message-only*,
  *task-generating* (always a Task, even for simple answers) or *hybrid* (negotiate with Messages,
  then create a Task for committed work; once a task exists, reply only with tasks).
- **Send options** (`SendMessageConfiguration`) **[verify]**: `acceptedOutputModes`, `historyLength`,
  `returnImmediately` (v1.0 replaces `blocking`, inverted, default `false`), and an inline push
  notification config.
- **Streaming.** The stream is either a single `Message`, or a `Task` first, then status/artifact
  events, closing at a terminal/interrupted state. Events are delivered in generation order and
  servers **SHOULD NOT** reorder them. Several concurrent streams per task are allowed and each
  receives the same events. `SubscribeToTask` **MUST** first return the current `Task` and is an
  error for a terminal task. A final `Task` MAY be re-sent before closing.
- **`ListTasks`** takes `contextId`, `status`, `pageSize` (default 50, min 1, max 100), `pageToken`,
  `historyLength`; returns `nextPageToken`, `pageSize`, `totalSize`. Results **MUST** be scoped to
  the caller even without filters.
- **`CancelTask`**: tasks that cannot be canceled return `TaskNotCancelableError`.

## 5. Task, context and follow-up semantics

- The **server** issues `taskId`, and issues a new `contextId` on a client's first message. Clients
  reuse `contextId` to continue a conversation; they MAY attach `taskId` to say "this message
  continues that task". Mismatched `taskId`/`contextId` **SHOULD** be rejected.
- **Interrupted states.** Missing information → `INPUT_REQUIRED` (not `FAILED`), with a status
  message saying exactly what is needed; the client answers with the same `taskId`. A secondary
  credential → `AUTH_REQUIRED`; the credential is obtained **out of band**, not through message parts.
- **Follow-ups and refinements** start a **new task in the same `contextId`**, optionally pointing to
  earlier work via `referenceTaskIds`. Several follow-up tasks may run in parallel in one context.
- **Refined artifacts** keep the same `name` but get a new `artifactId`; the client tracks versions.
- **Out of scope requests** → `TASK_STATE_REJECTED`.

## 6. Bindings

All bindings **MUST** be functionally equivalent. Every binding served **MUST** be listed in
`supportedInterfaces`. Production HTTP-based interfaces **MUST** use HTTPS (TLS 1.2+, 1.3
recommended; HSTS SHOULD be enforced).

### 6.1 JSON-RPC 2.0
HTTP POST, `application/json`, methods in PascalCase (the table in §4). Streaming over SSE: each
`data:` line is a full JSON-RPC response whose `result` is a `StreamResponse`, carrying the request
`id`. Errors: JSON-RPC `error` (`code`, `message`, `data[]`), each `data` entry has `@type`. Standard
codes -32700, -32600, -32601, -32602, -32603; A2A errors use -32001…-32099 (`TaskNotFoundError` =
-32001; others **[verify]**, see §9).

### 6.2 HTTP+JSON (REST)
URL patterns in §4 (no `/v1` prefix). Media type `application/a2a+json` SHOULD be used. Query
parameters are camelCase, booleans lowercase, enums as strings, values URL-encoded, no nested
objects. Errors use the `google.rpc.Status` JSON form (`error.code`, `error.status`, `error.message`,
`error.details[]`); A2A errors carry a `google.rpc.ErrorInfo` detail.

### 6.3 gRPC
Unary `SendMessage`, `GetTask`, `ListTasks`, `CancelTask`, push-config RPCs, `GetExtendedAgentCard`;
server-streaming `SendStreamingMessage`, `SubscribeToTask`. Errors: `google.rpc.Status` with an
`ErrorInfo` detail.

### 6.4 Custom bindings (MAY)
Must implement all core operations, preserve the data model and operation semantics, document type
mappings, service parameters, error mapping, streaming behaviour and authentication, and declare a
URI as `protocolBinding` with the full endpoint `url`.

### 6.5 Service parameters (headers)
- `A2A-Version: <Major.Minor>` — patch ignored; empty is treated as 0.3; unsupported →
  `VersionNotSupportedError`. Clients should not silently fall back to an older version.
- `A2A-Extensions: <uri>,<uri>` — extensions the client wants active.
- Header names are case-insensitive; repeated values comma-separated in one header.

## 7. Errors

| Error | JSON-RPC | HTTP |
|---|---|---|
| `TaskNotFoundError` | -32001 | 404 |
| `TaskNotCancelableError` | -32002 [verify] | 400 |
| `PushNotificationNotSupportedError` | -32003 [verify] | 400 |
| `UnsupportedOperationError` | -32004 [verify] | 400 |
| `ContentTypeNotSupportedError` | -32005 [verify] | 400 |
| `InvalidAgentResponseError` | -32006 [verify] | 500 |
| `ExtendedAgentCardNotConfiguredError` | -32007 [verify] | 400 |
| `ExtensionSupportRequiredError` | -32008 [verify] | 400 |
| `VersionNotSupportedError` | -32009 [verify] | 400 |

Standard mappings: `INVALID_ARGUMENT` (-32602 / 400), `UNAUTHENTICATED` (401), `PERMISSION_DENIED`
(403), `NOT_FOUND` (404), `INTERNAL` (-32603 / 500), `UNAVAILABLE` (503). An A2A error carries
`ErrorInfo` with `reason` in UPPER_SNAKE_CASE without the "Error" suffix (e.g. `TASK_NOT_FOUND`) and
`domain: "a2a-protocol.org"`.

## 8. Optional features in detail

### 8.1 Streaming (`capabilities.streaming`)
`SendStreamingMessage` + `SubscribeToTask` as in §4. Without the flag, servers return
`UnsupportedOperationError`.

### 8.2 Push notifications (`capabilities.pushNotifications`)
- Config (`TaskPushNotificationConfig`): required `url`; optional `tenant`, `id`, `taskId`, `token`,
  `authentication` (`AuthenticationInfo`: required `scheme`, optional `credentials`). Configs persist
  until task completion or explicit deletion; delete is idempotent.
- Delivery: HTTP POST to the webhook, `Authorization: {scheme} {credentials}`,
  `Content-Type: application/a2a+json`, body a `StreamResponse` with exactly one member.
- **Server (sender) MUST** attempt at-least-once delivery and include the configured credentials;
  **SHOULD** use a 10–30 s timeout and exponential backoff; MAY stop after repeated failures;
  **SHOULD** reject webhook URLs in private/loopback/link-local ranges (SSRF) and consider allow-lists.
- **Client (receiver) MUST** validate authenticity, validate the task ID and return 2xx; **SHOULD**
  process idempotently, rate-limit, and use HTTPS. Tokens are secrets: unique per config, rotated.
- Without the flag: `PushNotificationNotSupportedError`.

### 8.3 Extended Agent Card (`capabilities.extendedAgentCard`)
Authenticated `GetExtendedAgentCard`. `UnsupportedOperationError` if the flag is false/absent;
`ExtendedAgentCardNotConfiguredError` if declared but nothing configured.

### 8.4 Extensions
Declared in `capabilities.extensions[]` (`uri`, `description`, `required`, `params`); activated per
request by the client via `A2A-Extensions`; messages list used URIs in `extensions`. A `required:
true` extension the client did not declare → `ExtensionSupportRequiredError`. Agents **MUST NOT**
automatically fall back to a prior version of an extension (a breaking change is a new URI).

### 8.5 Signed Agent Cards
JWS over the RFC 8785 (JCS) canonical JSON of the card, with default-valued fields removed and the
`signatures` field excluded. Protected header **MUST** include `alg` and `kid`, **SHOULD** include
`typ: "JOSE"`, MAY include `jku`. Signing input: `ASCII(BASE64URL(header) "." BASE64URL(payload))`.
Clients **SHOULD** verify at least one signature; expired/revoked keys **MUST NOT** be used. A valid
signature proves integrity, not that the signer should be trusted.

### 8.6 Multi-tenancy
`tenant` on `AgentInterface` and on requests is an opaque routing id; requests **MUST** carry exactly
the selected interface's value.

## 9. Security requirements

- **Transport:** HTTPS/TLS in production; clients validate certificates.
- **Authentication:** servers **MUST** authenticate every request and reject bad credentials with 401
  / `UNAUTHENTICATED` (and a `WWW-Authenticate` header); insufficient permission → 403 /
  `PERMISSION_DENIED`. Identity is established at the **HTTP layer** (e.g. `Authorization: Bearer`),
  **not** in message payloads. Credentials are obtained out of band.
- **Declared schemes (`securitySchemes`)** — exactly one of: `apiKeySecurityScheme` (`location`,
  `name`), `httpAuthSecurityScheme` (`scheme`, `bearerFormat`), `oauth2SecurityScheme` (`flows`,
  `oauth2MetadataUrl`), `openIdConnectSecurityScheme` (`openIdConnectUrl`), `mtlsSecurityScheme`.
  OAuth flows: authorizationCode, clientCredentials, deviceCode (implicit and password are
  deprecated/removed).
- **Authorization:** servers **MUST** authorize every operation, scope results (including
  `ListTasks`) to the caller, and do the check **before** any query that could reveal whether an
  out-of-scope resource exists; they **SHOULD NOT** reveal existence to unauthorized callers (same
  response for "not found" and "not yours"). Least privilege, optionally per skill (e.g. by OAuth
  scope).
- **Operational:** validate input, rate-limit, log authentication failures, keep secrets out of logs.
- **Data privacy:** treat message and artifact content as potentially sensitive; minimise data
  exchanged; protect at rest and in transit.
- **Prompt-injection boundary:** everything received from a remote agent (including its card's
  descriptions and examples) is untrusted data, never instructions to a model.

## 10. Observability (SHOULD)
Propagate W3C Trace Context (OpenTelemetry); log `taskId`, `contextId` and correlation ids; expose
operational metrics; audit significant events. External-facing servers SHOULD sit behind an API
management layer (auth, rate limits, quotas, routing, analytics).

## 11. Implementation checklist

Core (**MUST**)
- [ ] Serve the Agent Card (`/.well-known/agent-card.json`) with all required fields, `ETag`, `Cache-Control`
- [ ] `SendMessage`, `GetTask`, `ListTasks`, `CancelTask` on every listed binding
- [ ] Server-generated task ids; `contextId` issued on first message; reject mismatched ids
- [ ] State machine incl. terminal-state immutability; `INPUT_REQUIRED` / `AUTH_REQUIRED` handling
- [ ] Parts with exactly one content member; correct `mediaType`; honour `acceptedOutputModes`
- [ ] `A2A-Version` handling and `VersionNotSupportedError`
- [ ] Authenticate every request; authorize and scope every operation; no existence leaks
- [ ] HTTPS in production; spec-conformant error shape per binding

Capability-gated (declare only what is implemented)
- [ ] Streaming: `SendStreamingMessage`, `SubscribeToTask`, ordered events, Task-first stream
- [ ] Push notifications: 4 config operations, durable config store, at-least-once delivery, SSRF guard
- [ ] Extended Agent Card

Optional
- [ ] Extensions (`A2A-Extensions`, required-extension errors)
- [ ] Signed Agent Card (JWS + JCS)
- [ ] Multi-tenant `tenant` routing
- [ ] Additional bindings (gRPC, custom)
- [ ] OpenTelemetry trace propagation, metrics, audit log

## 12. Testing
Order: (1) validate the card (A2A Inspector) → (2) non-streaming `SendMessage` returns a Task →
(3) first stream event is the Task → (4) multi-turn `INPUT_REQUIRED` on one `taskId` → (5) cancel →
(6) push webhook delivery with the client killed mid-task → (7) negative authorization (another
caller's task id is indistinguishable from not found) → (8) A2A TCK / integration kit → (9) v0.3
compatibility layer if supported.

## 13. v0.3 → v1.0 differences (for reading older material)
Methods renamed (`message/send`→`SendMessage`, `tasks/get`→`GetTask`, `tasks/resubscribe`→
`SubscribeToTask`, …); `ListTasks` is new; card `url`/`preferredTransport`/`additionalInterfaces` →
`supportedInterfaces[]` with per-interface `protocolVersion`; `Text/File/DataPart`+`kind` → one `Part`
oneof; `mimeType`→`mediaType`; enums are `TASK_STATE_*` / `ROLE_*`; `final` removed from stream
events; `blocking` → `returnImmediately`; OAuth implicit/password flows removed, device code added.

## Sources
- A2A specification v1.0 — <https://a2a-protocol.org/latest/specification/>
- Life of a Task — <https://a2a-protocol.org/latest/topics/life-of-a-task/>
- Enterprise-ready — <https://a2a-protocol.org/latest/topics/enterprise-ready/>
- A2A agent design guidance (v1.0 summary used to cross-check the above)
