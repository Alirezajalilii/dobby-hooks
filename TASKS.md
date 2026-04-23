# TASKS

## Current Status
- [x] Inspect host runtime, nginx presence, and available stack
- [x] Create project scaffold under `projects/dobby-hooks`
- [x] Implement localhost-only Bun webhook service
- [x] Add GitHub webhook signature verification
- [x] Add SQLite durable storage for raw and normalized events
- [x] Add hybrid polling for GitHub notifications, public user events, and selected repo commits
- [x] Add internal pending-event bridge endpoint and CLI helper
- [x] Add nginx and systemd deployment artifacts
- [x] Install production env file and enable production service
- [x] Enable GitHub polling credentials in production env
- [x] Issue Let's Encrypt certificate for `dobby-hooks.ramzbank.com`
- [x] Enable nginx HTTPS reverse proxy for `dobby-hooks.ramzbank.com`
- [x] Configure real GitHub webhook on `Alirezajalilii/touran-project` (push events already landing as of 2026-04-23)
- [x] Wire touran audit PRs into `openclaw agent --agent merger` via the merger dispatcher (2026-04-23)
- [x] Structured outcome resolution for merger dispatches: three-stage resolver (stdout → session jsonl → GitHub cross-check), typed DB columns (`verdict`, `failing_gate`, `merger_comment_id/url`, `merge_commit_sha`, `resolved_from`, `resolution_note`); retries on `NO_ACTION`/`UNKNOWN` verdicts, blocks on `MERGED`/`REJECTED`/`BLOCKED` (2026-04-23)
- [x] Resilience layer — Stage C retry (3 attempts, exponential backoff, GH_AUTH_FAILURE vs GH_VERIFY_FAILURE classification), hourly sweep with Stage C pre-check (no duplicate-comment risk), model fallback to `merger-fallback` (GLM-5.1 twin of merger) on primary model-service failures, cumulative `resolution_note` audit log with timestamps for every retry/fallback/sweep event (2026-04-23)
- [ ] Wire pending events into a notification consumer if Telegram push is desired
- [ ] Review Cloudflare edge rules because public HTTPS requests to the webhook path are currently challenged before reaching origin
- [ ] Investigate why `openclaw agent` spawned from dobby-hooks falls back to embedded runner even though the gateway is reachable from the same sandbox (works via `systemd-run`, fails via Bun.spawn). Correctness unaffected, efficiency only.

## Validation
- [x] Start service locally with temporary test `.env`
- [x] Run local unit tests with `bun test`
- [x] Run synthetic webhook delivery against localhost
- [x] Enable nginx site and reload nginx
- [x] Restart `dobby-hooks` and confirm polling starts with supplied credentials
- [x] Run `bun run src/index.ts --check-config` with production env
- [x] Issue TLS certificate with Certbot webroot flow
- [x] Run `nginx -t`
- [x] Reload nginx successfully
- [ ] Run a real GitHub webhook delivery test from GitHub
