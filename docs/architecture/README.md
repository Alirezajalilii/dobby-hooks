# dobby-hooks architecture

Technical blueprint for the dobby-hooks service. Six documents, each one tight and factual. Read them in order if you're new. Jump directly if you know what you're looking for.

## Contents

| # | Document | What it covers |
|---|---|---|
| 01 | [Overview and flow](01-overview-and-flow.md) | Problem, scope, end-to-end webhook → verdict sequence with ASCII diagram. |
| 02 | [Components and schema](02-components-and-schema.md) | Module-by-module code map. DB tables, columns, indexes, query patterns. |
| 03 | [Runtime and integration](03-runtime-and-integration.md) | Systemd unit, sandbox, dobby user, gateway dependency, CLI child process shape, gh dependency. |
| 04 | [Resilience](04-resilience.md) | Three-stage resolver, Stage C retry, model fallback, hourly sweep, cumulative audit log, idempotency semantics. |
| 05 | [Operations](05-operations.md) | Deploy, restart, inspect, audit, debug. Add a new repo. Add a new agent. |
| 06 | [Testing and decisions](06-testing-and-decisions.md) | Test patterns, integration smoke-test procedure, decision log with rationale. |

## System at a glance

```
┌──────────────┐  webhook (HTTPS)           ┌────────────────────┐
│   GitHub     │ ─────────────────────────▶ │ Cloudflare + nginx │
└──────────────┘  events: push, pull_request└─────────┬──────────┘
                                                      │ proxies POST /webhooks/github
                                                      ▼  to 127.0.0.1:8787
                                       ┌──────────────────────────────┐
                                       │   dobby-hooks (Bun.serve)    │
                                       │                              │
                                       │  1. verify HMAC              │
                                       │  2. insert raw_deliveries    │
                                       │  3. normalize → payload obj  │
                                       │  4. insert normalized_events │
                                       └──────────────┬───────────────┘
                                                      │ (async, every 15s)
                                                      ▼
                                       ┌──────────────────────────────┐
                                       │    MergerDispatcher.tick     │
                                       │  • filter eligibility        │
                                       │  • skip corroborated rows    │
                                       │  • open/resurrect attempt    │
                                       │  • invoke merger CLI         │
                                       │  • resolve outcome (3 stages)│
                                       │  • fallback if primary 503'd │
                                       │  • record verdict            │
                                       └──────────────┬───────────────┘
                                                      │
                          ┌───────────────────────────┼──────────────────────────┐
                          ▼                           ▼                          ▼
                ┌──────────────────┐       ┌───────────────────┐       ┌─────────────────┐
                │ openclaw agent   │       │ Stage C: gh pr    │       │  merger_dispatch│
                │ --agent merger   │       │ view (3× retry    │       │  rows updated   │
                │ (primary)        │       │ with backoff)     │       │  with verdict   │
                └──────────────────┘       └───────────────────┘       └─────────────────┘
                          │ on 503/timeout
                          ▼
                ┌──────────────────┐
                │ openclaw agent   │
                │ --agent merger-  │
                │ fallback (GLM)   │
                └──────────────────┘

                       (separately, every hour)
                                │
                                ▼
                   ┌────────────────────────┐
                   │ MergerDispatcher.sweep │
                   │  • find UNKNOWN rows   │
                   │  • Stage C pre-check   │
                   │  • re-invoke if needed │
                   │  • cap at 5 retries    │
                   └────────────────────────┘
```

## Quick orientation

- If you're **wiring a new repo** into the pipeline → [05-operations](05-operations.md), section "Add a new watched repository"
- If **merger is stuck on a PR** → [05-operations](05-operations.md), section "Debug a stuck PR"
- If you need to **add a new dispatcher** (e.g., for a different agent) → [02-components-and-schema](02-components-and-schema.md) + [04-resilience](04-resilience.md) + [06-testing-and-decisions](06-testing-and-decisions.md)
- If you're **auditing model reliability** (503 frequency, GH auth incidents) → [04-resilience](04-resilience.md), section "Audit queries"
- If you need to **change the merger agent's behavior** → see the Modelfile sync rule at the bottom of [04-resilience](04-resilience.md)

## Documents this complements

- Project root `CLAUDE.md` — entry point + topology rules
- `LESSONS_LEARNED.md` — project-local gotchas, past-sprint post-mortems
- `/opt/openclaw/CLAUDE.md` — cross-cutting OpenClaw orientation
- `~/.claude/projects/-opt/memory/reference_openclaw_post_mortem_2026_04_23.md` — empirical OpenClaw gotchas that apply here too
