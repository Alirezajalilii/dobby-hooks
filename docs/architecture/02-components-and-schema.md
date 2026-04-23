# 02 — Components and schema

## Source tree

```
src/
├── index.ts                        # process entry, wires config → db → server → poller → dispatcher
├── config.ts                       # env → AppConfig with defaults + validation
├── server.ts                       # Bun.serve HTTP; /webhooks/github, /healthz, /internal/events/pending
├── types.ts                        # all shared type declarations
├── core/
│   ├── db.ts                       # DobbyHooksDatabase class, schema migration, query methods
│   ├── env.ts                      # .env file loader for local dev (prod uses systemd EnvironmentFile=)
│   └── logger.ts                   # one-line JSON events to stdout
├── providers/github/
│   ├── verify.ts                   # HMAC-SHA256 sig verification
│   ├── normalize.ts                # GitHub payload → NormalizedEvent[]
│   ├── api.ts                      # GitHub REST helpers used by the poller
│   └── poller.ts                   # background polling loop for repos without webhooks
└── dispatch/
    ├── merger.ts                   # MergerDispatcher class (poll tick + sweep tick + cascades)
    └── resolve.ts                  # three-stage outcome resolver (stdout | session-jsonl | github-verify)
```

## Public API of each module

### `src/config.ts` — `loadConfig(): AppConfig`
Reads env vars, applies defaults, normalizes to typed `AppConfig`. `AppConfig` has three sections: `app` (host/port/db/log), `github` (webhook secret/token/watched repos), `merger` (dispatcher knobs). Throws if a required env is missing.

### `src/core/db.ts` — `class DobbyHooksDatabase`
Wraps a `bun:sqlite` `Database`. Constructor runs migrations via `CREATE TABLE IF NOT EXISTS` + `addColumnIfMissing` helper. Public methods (stable):

| Method | Purpose |
|---|---|
| `insertRawDelivery(record)` | Persist raw webhook delivery for forensics. |
| `insertNormalizedEvent(event)` | INSERT OR IGNORE — dedupes by `event_key`. |
| `getPendingEvents(limit)` | For the `/internal/events/pending` bridge endpoint (currently unused consumer). |
| `markEventsDispatched(ids)` | Marks normalized events dispatched via the bridge. |
| `listPullRequestEventsForRepo(repo, limit)` | Dispatcher's primary query — PR events for the watched repo, newest first. |
| `getCursor(key) / setCursor(key, value)` | Poller's "last seen" cursors. |
| `resetStaleRunningDispatches(note)` | Startup sweep — flips orphaned `status='running'` rows to `failed`. |
| `hasCorroboratedMergerDispatch(repo, pr, sha)` | Idempotency check — returns true only if a corroborated verdict (`MERGED`/`REJECTED`/`BLOCKED`) already exists. |
| `getExistingMergerDispatch(repo, pr, sha)` | Row lookup for resurrection decision. |
| `openMergerDispatchAttempt(params)` | Insert new row OR resurrect non-corroborated row in place. Returns attempt id or null (null = corroborated row exists, skip). |
| `getMergerDispatchById(id)` | Fetch by attempt id (used by sweep). |
| `listSweepCandidates({maxRetries, limit})` | Sweep query — finds stuck rows under the retry cap. |
| `touchSweepAttempt(id)` | Increments `sweep_retry_count`, sets `last_swept_at`. |
| `setDispatchRunning(id)` | Row back to `running` before sweep re-invocation. |
| `completeMergerDispatch(params)` | Final write — typed outcome columns + resolution_note. |

### `src/providers/github/verify.ts` — `verifyGitHubSignature(secret, rawBody, header)`
Returns boolean. Timing-safe compare.

### `src/providers/github/normalize.ts` — `normalizeGitHubWebhookEvent(params)`
Returns `NormalizedEvent[]`. One row per domain event. Pull request events carry `action, number, state, merged, draft, headRef, headSha, baseRef` in the payload. Other event types covered: push, issues, issue_comment, pull_request_review, pull_request_review_comment, commit_comment, discussion, discussion_comment, create, delete, and a catch-all default. Also has `normalizeGitHubNotification` and `normalizeGitHubUserEvent` for the polling path.

### `src/providers/github/poller.ts` — `class GitHubPoller`
Periodic fetch of GitHub notifications + public user events + selected repo commits. Uses `poller_cursors` for "since" tracking. Writes normalized events like webhooks do, with `source='notifications'` / `'user-events'` / `'repo-commits'`. Currently listed in config but merger dispatcher only consumes `source='webhook'` events (implicitly via the `type='github.pull_request.%'` filter).

### `src/server.ts` — `createServer(config, db, logger)`
Returns a `Bun.Server`. Routes:
- `GET /healthz` → `{ok: true, service: 'dobby-hooks'}`
- `GET /internal/events/pending?limit=N&markDispatched=0|1` → returns pending normalized events, optionally marks them
- `POST /webhooks/github` → verify, persist, normalize, respond

### `src/dispatch/merger.ts` — `class MergerDispatcher`
- Constructor: captures config, db, logger; precomputes spawn env (stable across ticks).
- `start()`: runs the startup stale-running sweep, logs config, schedules both the poll timer (immediate) and the sweep timer (at interval).
- `stop()`: sets stopped flag, clears timers.
- Internal:
  - `pollTick()` — scans PR events, opens attempts, calls `runDispatchCycle` per eligible event.
  - `sweepTick()` — finds stuck rows, calls `sweepOne` per candidate.
  - `sweepOne(id)` — Stage C pre-check first (cheap, prevents dup comments). If still no evidence, sets running and calls `runDispatchCycle` with `isSweepRetry=true`.
  - `runDispatchCycle(params)` — primary `invokeOnce`, check for model-service-failure markers, optional fallback `invokeOnce`, finalize. Builds the cumulative `ResolutionLog`.
  - `invokeOnce({agentId, ...})` — spawns the openclaw CLI, reads stdout/stderr, calls `resolveOutcome`, returns structured result.
  - `finalizeRow({...})` — single write to DB with full typed outcome + note.
- `evaluateEligibility(event, config)` — exported pure function. Stateless eligibility gate, unit-testable.

### `src/dispatch/resolve.ts` — functional module
- `resolveFromStdout(stdoutText)` → `ResolvedOutcome | null` — Stage A.
- `pickSessionJsonlPath({stdoutText, sessionsDir})` → `string | null` — extracts session UUID from stdout envelope.
- `resolveFromSessionJsonl({sessionJsonlPath, attemptedAt, prNumber, logger})` → `ResolvedOutcome | null` — Stage B.
- `resolveFromGitHubVerifyOnce({...})` → `{outcome, failure}` — single Stage C attempt with structured failure classification.
- `resolveFromGitHubVerify({..., retryCount, backoffMs, sleep})` → `{outcome, attempts}` — Stage C with retry. `sleep` is injectable for tests.
- `verifyWithGitHubOnly({...})` → same as above. Exported for the sweep's pre-check path.
- `resolveOutcome({...})` → `{outcome, stageCAttempts}` — top-level, runs A → B → C, returns the first corroborated verdict or Stage C's result. `stageCAttempts` is the Stage C attempt list (non-null only if C ran).

## Database schema

SQLite. WAL mode. Foreign keys ON.

### Table `raw_deliveries`

Every webhook body, verified or not, stored for forensics.

| Column | Type | Notes |
|---|---|---|
| `id` | TEXT PRIMARY KEY | `<X-GitHub-Delivery>-<epochMs>` (our compound; not GitHub's alone) |
| `provider` | TEXT | `'github'` |
| `source` | TEXT | `'webhook'` for the POST handler |
| `external_id` | TEXT | `X-GitHub-Delivery` from GitHub |
| `event_name` | TEXT | `X-GitHub-Event` header (`push`, `pull_request`, …) |
| `headers_json` | TEXT | JSON-stringified request headers |
| `payload_json` | TEXT | Raw request body |
| `received_at` | TEXT | ISO timestamp |
| `signature_valid` | INTEGER | 0 or 1 |
| `processing_status` | TEXT | `'accepted' | 'rejected' | 'error'` |
| `error_message` | TEXT | Reason when rejected/error |

### Table `normalized_events`

One row per domain event. Pull request events carry their own typed fields in `payload_json`.

| Column | Type | Notes |
|---|---|---|
| `id` | TEXT PRIMARY KEY | UUID generated at normalize time |
| `provider` | TEXT | `'github'` |
| `source` | TEXT | `'webhook' | 'notifications' | 'user-events' | 'repo-commits'` |
| `event_key` | TEXT UNIQUE | Dedupe key. For webhook: `github:webhook:<deliveryId>`. For polled: includes the upstream id. |
| `type` | TEXT | `github.push`, `github.pull_request.opened`, `github.issue.commented`, … |
| `actor_login` | TEXT | GitHub login if available |
| `repo_full_name` | TEXT | `<owner>/<repo>` |
| `subject_title` | TEXT | Human summary |
| `subject_url` | TEXT | html_url |
| `visibility` | TEXT | `'private' | 'public' | 'unknown'` |
| `occurred_at` | TEXT | ISO timestamp |
| `raw_delivery_id` | TEXT | FK to `raw_deliveries.id` (nullable for polled events) |
| `payload_json` | TEXT | Event-specific typed payload. For `pull_request`: `{action, number, state, merged, draft, headRef, headSha, baseRef}` |
| `created_at` | TEXT | Row insert timestamp |
| `dispatched_at` | TEXT | For the bridge endpoint; currently unused |
| `dispatch_status` | TEXT | `'pending' | 'dispatched'` — bridge-endpoint semantics, NOT the merger dispatcher's semantics |

**Indexes:**
- `idx_normalized_events_pending` on `(dispatch_status, occurred_at)` — bridge endpoint
- `idx_normalized_events_pr_lookup` on `(type, repo_full_name, occurred_at)` — dispatcher's poll query

### Table `poller_cursors`

Per-(provider + source) "since" cursor for the polling loop.

| Column | Type | Notes |
|---|---|---|
| `cursor_key` | TEXT PRIMARY KEY | e.g., `github:notifications`, `github:user-events` |
| `cursor_value` | TEXT | Provider-specific value (timestamp, ID, etc.) |
| `updated_at` | TEXT | ISO timestamp |

### Table `merger_dispatches`

One row per attempt. `UNIQUE(repo_full_name, pr_number, head_sha)` is enforced at the DB level; `openMergerDispatchAttempt` handles the resurrect-in-place pattern so retries don't violate it.

| Column | Type | Notes |
|---|---|---|
| `id` | INTEGER PRIMARY KEY AUTOINCREMENT | Attempt id |
| `normalized_event_id` | TEXT NOT NULL | The event that triggered this attempt (or `'sweep-test-evt'`-like sentinel for manual seeds) |
| `repo_full_name` | TEXT NOT NULL | Uniqueness part 1 |
| `pr_number` | INTEGER NOT NULL | Uniqueness part 2 |
| `head_sha` | TEXT NOT NULL | Uniqueness part 3 |
| `attempted_at` | TEXT NOT NULL | ISO timestamp of this attempt's start |
| `completed_at` | TEXT | Set by `completeMergerDispatch` |
| `status` | TEXT NOT NULL | `'running' | 'succeeded' | 'failed' | 'timeout'`. **Succeeded iff verdict corroborated.** |
| `exit_code` | INTEGER | Openclaw CLI exit code (0 doesn't imply success — always check verdict) |
| `stdout` | TEXT | Truncated to 16k chars |
| `stderr` | TEXT | Truncated to 16k chars |
| `verdict` | TEXT | `'MERGED' | 'REJECTED' | 'BLOCKED' | 'NO_ACTION' | 'UNKNOWN'` |
| `failing_gate` | INTEGER | 1–4 when REJECTED |
| `merger_comment_id` | TEXT | GitHub comment id (for REJECTED with a posted comment) |
| `merger_comment_url` | TEXT | Permalink to the comment |
| `merge_commit_sha` | TEXT | Commit SHA on main when MERGED |
| `resolved_from` | TEXT | `'stdout' | 'session-jsonl' | 'github-verify' | 'unresolved'` |
| `resolution_note` | TEXT | Cumulative audit log, ISO-timestamped event lines |
| `sweep_retry_count` | INTEGER NOT NULL DEFAULT 0 | Bounded by `MERGER_SWEEP_MAX_RETRIES` |
| `last_swept_at` | TEXT | ISO timestamp of most recent sweep touch |

**Indexes:**
- `idx_merger_dispatches_lookup` on `(repo_full_name, pr_number, head_sha)` — `hasCorroboratedMergerDispatch` + `getExistingMergerDispatch`

### Idempotency semantics

The `UNIQUE(repo, pr, sha)` constraint is real but deliberately permissive through `openMergerDispatchAttempt`:

- **Corroborated row exists** (`verdict IN (MERGED, REJECTED, BLOCKED)`) → `openMergerDispatchAttempt` returns null → caller skips. Duplicate webhooks for the same PR+SHA after a real verdict do nothing.
- **Non-corroborated row exists** (UNKNOWN, NO_ACTION, or NULL verdict) → `openMergerDispatchAttempt` UPDATEs the row in place: new `normalized_event_id`, new `attempted_at`, status back to `running`, all outcome fields NULLed. Returns the same row's id. Retries reuse the attempt id.
- **No row exists** → INSERT new, return new id.

Trade-off: the prior attempt's stdout/stderr/resolution_note are overwritten on resurrection. Full history survives in `journalctl -u dobby-hooks.service` and in the session jsonl files under `/home/dobby/.openclaw/agents/merger/sessions/`.

**Exception: `resolution_note` on sweep retries is preserved and appended to**, not replaced. See `ResolutionLog` in `merger.ts` — it seeds from the existing note before sweep-time re-invocation.

## Event-key recipes (the UNIQUE on `normalized_events`)

- Webhook: `github:webhook:<deliveryId>` where `deliveryId = <X-GitHub-Delivery>-<epochMs>`
- Notifications poll: `github:notification:<thread.id>`
- User events poll: `github:user-event:<event.id>`
- Repo commits poll: `github:repo-commit:<repo>:<sha>`

Choose uniquely so replays of the same upstream record don't duplicate.
