# flow-engine docs

Map of this project's documentation. See the top-level `web/CLAUDE.md` for cross-project
conventions this doc set follows.

## User guides

- [`user-guides/config.md`](user-guides/config.md) — environment variables.
- [`user-guides/features.md`](user-guides/features.md) — what the engine does.
- [`user-guides/manual.md`](user-guides/manual.md) — running it locally, job lifecycle diagram.

- [`learnings/agent-node-engine.md`](learnings/agent-node-engine.md) — running Agent nodes: lessons.

## Agent container

- [`../agent-container/README.md`](../agent-container/README.md) — build, run and call the agent image.
- [`superpowers/specs/2026-12-07-agent-container-v1-design.md`](superpowers/specs/2026-12-07-agent-container-v1-design.md) — its contract.

## Project history and status

- [`changes.md`](changes.md) — running changelog, newest first.
- [`backlog.md`](backlog.md) — work deliberately deferred, with value/consequence.
- [`known-issues/index.md`](known-issues/index.md) — live gaps in the shipped system.
- [`learnings/`](learnings/) — bugs/gotchas hit during implementation, for the next engineer.

## Architecture

- [`architecture/business-architecture.md`](architecture/business-architecture.md) — purpose,
  capability, actors, process flow.
- [`architecture/data-architecture.md`](architecture/data-architecture.md) — the `jobs` table,
  access patterns, ephemeral progress data.
- [`architecture/application-architecture.md`](architecture/application-architecture.md) —
  component overview, layers, concurrency model.
- [`architecture/technology-architecture.md`](architecture/technology-architecture.md) — stack,
  runtime, local infrastructure.
- [`architecture/A2A-specs.md`](architecture/A2A-specs.md) — what the A2A v1.0 protocol requires,
  including optional features (draft, Agent Node work).
- [`architecture/agent-design.md`](architecture/agent-design.md) — draft A2A interface for Agent nodes:
  engine ↔ containerised harness, state API, prompts, identity, Docker contract.
- [`architecture/ADR/`](architecture/ADR/) — architectural decisions made in this repo, numbered
  sequentially.
