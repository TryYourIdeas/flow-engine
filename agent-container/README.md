# Agent container

Runs one agent step of a flow with Claude, called over A2A v1.0. `flow-engine` starts one container per step and is its
only caller. It is a package of its own: no engine code, and the engine imports nothing from it.

The contract is [the design](../docs/superpowers/specs/2026-12-07-agent-container-v1-design.md): settings (§5.1), model
endpoint (§5.2), protocol (§5.3), what it receives (§5.5) and returns (§5.6).

## Build and run

```bash
docker build -t agent-container .

docker run --rm --read-only -p 8080:8080 \
  -v "$PWD/run/system-prompt:/run/agent/system-prompt:ro" \
  -v "$PWD/run/run-secret:/run/agent/run-secret:ro" \
  -v "$PWD/run/api-key:/run/agent/api-key:ro" \
  -e AGENT_ID=reconciler-v1-0-0 -e TENANT_ID=acme -e AGENT_DESCRIPTION="Reconciles invoices" \
  -e AGENT_SYSTEM_PROMPT_FILE=/run/agent/system-prompt \
  -e A2A_RUN_SECRET_FILE=/run/agent/run-secret \
  -e ANTHROPIC_API_KEY_FILE=/run/agent/api-key \
  -e ANTHROPIC_MODEL=claude-sonnet-5-5 \
  -e PUBLIC_BASE_URL=http://localhost:8080 \
  agent-container
```

Run these from `agent-container/`; its `run/` folder is ignored by git and the image build. The three files must be readable by the image's user, `node` (uid 1000). The run secret needs at least 32 characters
(`openssl rand -hex 32`). The image holds no settings and no secrets. All settings are in [`.env.example`](.env.example).

## Or with Compose

[`compose.yaml`](compose.yaml) starts one agent with the same hardening. Copy `.env.example` to `.env`, set the values,
put `system-prompt`, `run-secret` and `api-key` in `run/` (or the folder named by `AGENT_RUN_DIR`), then:

```bash
docker compose up --build
```

The agent is on `127.0.0.1:8080` (`AGENT_HOST_PORT`), so set `PUBLIC_BASE_URL` to the address your client uses. It runs
one task and exits after `AGENT_IDLE_TIMEOUT_SEC`; start it again for the next one. Docker reports its health from
`/healthz`.

## Call it

```bash
curl -s http://localhost:8080/a2a \
  -H "Authorization: Bearer $(cat run/run-secret)" -H 'A2A-Version: 1.0' -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"SendMessage","params":{"message":{"role":"ROLE_USER","messageId":"1","parts":[{"text":"Hello"}]}}}'
```

- Wait for `GET /readyz` to answer 200 first.
- One task per container. After `TASK_STATE_INPUT_REQUIRED`, start a new container and send the conversation in
  `metadata["tryyourideas.com/history"]`.
- Only the `result` artifact of a `TASK_STATE_COMPLETED` task is an answer. The `transcript` artifact holds the prompt
  and all content: store it as sensitive data.
- A failure carries `status.message.metadata["tryyourideas.com/error"] = { code, retryable }`.
- The process exits 0 after `AGENT_IDLE_TIMEOUT_SEC` without work, and 78 for a bad setting.

## Develop

```bash
npm install
npm test            # unit, process and acceptance tests, against a fake https endpoint (needs openssl and git)
npm run typecheck
npm run test:docker # builds the image, runs it, and runs each scenario with Compose
```

`test:docker` mounts files from the system's temporary folder, so the Docker daemon must be able to see that folder
(it will not with a remote daemon, or in a CI job that only shares its workspace).

`ANTHROPIC_API_KEY_FILE=run/api-key npm run check:real-api` checks against the real API that cut-off responses are
accepted back, and whether an assistant turn may end in thinking (`CHECK_ONLY=trailing` for that alone,
`CHECK_THINKING=enabled` with `ANTHROPIC_MODEL` for older models).
**It sends paid requests.** `INCONCLUSIVE` means the response was not cut off in a way that got sent back, so that case is still unchecked.
