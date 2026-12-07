# Learnings — agent lifecycle jobs (2026-12-06)

## A 404 does not prove that `iam` has nothing

A mis-pathed `IAM_URL` or a proxy also answers 404. Treating any 404 on revoke or delete as "already done" would mark
agents retired while their keys stay live. `src/iam/registrar-client.ts` accepts only `iam`'s own body
(`data.message` = `Agent not found.` or `Key not found.`). These two strings are therefore a contract with `iam`.
`iam` also answers `Agent not found.` for another tenant's agent (see the backlog).

## Record what you are about to create or destroy before calling out

The answer of an HTTP call can be lost after it took effect. So `agents.kid` is written before registering (cleanup and
retire can still find the agent), and a `registered` row goes back to `pending` before its delete (a retried publish
does not skip an agent that is gone).

## Retries need ownership, not only a lease timeout

Another instance may take a job over while the first one is still running. `src/agents/job-lease.ts` uses
`flow_jobs.updated_at` as a fence: every write happens in a transaction that first moves it from the value this owner
wrote last. The value is kept as text because a JavaScript `Date` drops Postgres microseconds, and `clock_timestamp()`
is used because `now()` is the same for a whole transaction. A tenant db handle is not kept across an `iam` call: the
pool cache may close it meanwhile.

## Count the attempt when the job is taken

Counting only handled failures lets a job that crashes the process, or cannot save its outcome, be reclaimed forever.

## Two runs ending at once can both miss "the last run"

Each transaction still sees the other run as `running`. `enqueueRetireIfIdle` locks the version row first and counts in
a later statement. Lock the graph row before the version row, as `home` does, and use `FOR NO KEY UPDATE` so the
foreign key check of an insert is not blocked.

## `iam` answers requests before its tables exist

On a fresh database an HTTP readiness check is not enough; the end-to-end harness also waits for the schema.
