# Learnings — running Agent nodes (2026-12-09)

## The agent refuses a model endpoint that is not https

`ANTHROPIC_BASE_URL` must be `https`, so a test double reached through a Docker gateway needs a certificate for that
IP. `test/docker/support/certs.ts` makes a CA per run with the address as a subject alternative name and the test mounts
the CA into the run folder (`NODE_EXTRA_CA_CERTS`); `NODE_TLS_REJECT_UNAUTHORIZED=0` is refused by the image.

## Containers on separate user-defined networks cannot reach each other, but can reach the host

Two networks give isolation between agents for free; reaching the server and private ranges is a firewall matter, which
is why `scripts/check-agent-network.sh` exists and a default Docker host fails it.

## Never copy text you do not control into an error

Model replies, prompts and the rejection reason can quote the system prompt or the conversation. `AgentStepError`
messages are fixed strings plus a code; unknown errors become `INTERNAL`. The no-secret tests in
`agent-step.service.spec.ts` feed marker strings through every failure path and assert they appear in no log line or
error.

## A pipe held by a background process hangs `$(...)`

In `check-agent-network.sh` a command substitution that started a background `node` waited for it to exit (it held
stdout). Write what you need to a file and read it back.

## `to_jsonb` keeps one engine working with tenants at different migration levels

The flow version of a job is read through `to_jsonb(job.*)` and only for jobs with Agent nodes, so a tenant that has
not been migrated yet still runs its other flows; the agent step reports `NOT_MIGRATED` instead of a raw SQL error.
