# LESSONS_LEARNED

Post-mortem notes from building dobby-hooks and wiring it to the openclaw merger agent. Written for whoever (human or agent) touches this code next.

Full, cross-cutting OpenClaw gotchas live in
`/root/.claude/projects/-opt/memory/reference_openclaw_post_mortem_2026_04_23.md`.
This file is the dobby-hooks-specific subset.

## Never trust CLI exit code alone

`openclaw agent … --json` can exit 0 while the `result.payloads[0].text` field
reads `"⚠️ Agent couldn't generate a response."` — this happens when the model
hits a 503 (or similar) during the final status-block emission turn, AFTER tool
calls have already performed real-world actions (posted a comment, merged a PR).

**Pattern:** reconstruct the outcome from independent sources. See
`src/dispatch/resolve.ts` — the three-stage resolver runs
stdout → session jsonl → GitHub cross-check, first corroborated verdict wins.
Don't revert it.

## Merger sessions bleed across invocations

`--session-id <unique>` on the CLI sets a session KEY, not a filesystem path.
Embedded mode writes to the same canonical jsonl file. Prior history is
visible in the model's context.

For this project, this is OK because the `systemPromptOverride` on the merger
agent is strong enough to anchor behavior against stale history. Don't rely on
session-id uniqueness for isolation if you add a second agent with weaker
anchoring.

## systemd sandbox + openclaw CLI

The dobby-hooks unit needs these `ReadWritePaths=` at minimum:

- `/home/dobby/.openclaw/workspace/projects/dobby-hooks` — the service's own state
- `/home/dobby/.openclaw/identity` — openclaw CLI rotates `device-auth.json` during gateway handshake; EROFS → silent fallback to embedded runner
- `/home/dobby/.openclaw/agents/merger` — session state written by the embedded runtime

Missing the identity path was the cause of the very first embedded-fallback mystery. The CLI told us "gateway closed (1008): connect failed" — but the upstream cause was EROFS on the auth file, not a real gateway refusal.

## Env file regex escapes

`MERGER_BRANCH_PATTERN=^audit/.+-\d{4}-\d{2}-\d{2}$` **does not work** when
loaded via systemd `EnvironmentFile=`. Systemd strips the `\` and the regex
becomes `^audit/.+-d{4}-d{2}-d{2}$` — literal `d`, not a digit class.

Use `[0-9]` instead. Verified config values with
`cat /proc/<pid>/environ | tr '\0' '\n' | grep MERGER_`.

## SQLite UNIQUE is hard to back out

The `merger_dispatches` table originally had `UNIQUE(repo, pr, sha)`. When we
later wanted retries for `NO_ACTION`/`UNKNOWN` verdicts, we couldn't just
`INSERT` a new attempt — the UNIQUE blocks it. Workaround: `UPDATE` the row in
place (`openMergerDispatchAttempt` in `src/core/db.ts`).

This overwrites the prior attempt's stdout/stderr in the DB. Full history
survives in the journal logs + the session jsonl, but not in the DB row.
Acceptable trade; don't be surprised when you're debugging and the DB row
only shows the latest attempt.

If you add a similar table in the future, think twice about the UNIQUE. A
sequence of attempts against the same key is a very common pattern; an
append-only history (`id AUTOINCREMENT`, no UNIQUE on the logical key) with
a "latest corroborated outcome" query is almost always the right shape.

## GitHub webhook event subscription

The repo webhook on `Alirezajalilii/touran-project` originally only subscribed
to `push`. Opening a PR delivered nothing — `pull_request` events weren't
subscribed. The dispatcher ran fine against synthetic webhooks, and we almost
shipped before realizing real PRs wouldn't fire it.

**Before declaring the feature live, run:**

```bash
gh api /repos/<owner>/<repo>/hooks --jq '.[] | {id, events, config_url: .config.url}'
```

Ensure `pull_request` (and `check_suite` / `workflow_run` if you add CI gates)
is in the `events` array. Patch with:

```bash
gh api -X PATCH /repos/<owner>/<repo>/hooks/<id> -F 'events[]=push' -F 'events[]=pull_request'
```

## Orphan `running` rows

If the service restarts (or crashes, or is killed by a 360s process timeout)
mid-invocation, the `merger_dispatches` row for the in-flight attempt stays at
`status=running` forever. With the old schema, any subsequent webhook for the
same PR+SHA would see the row exist and skip — one transient crash
permanently bricks merger for that PR.

`MergerDispatcher.start()` now calls `resetStaleRunningDispatches()` as its
first action, flipping all `status=running` rows to `failed` with a note.
Don't remove this.

## Before changing merger's Modelfile, rebuild the ollama image

The Modelfile at `/opt/openclaw/modelfiles/current/dobby-agents/Modelfile.merger`
is the source-of-truth documentation. Runtime behavior comes from the built
ollama image. Edits to the Modelfile need `ollama create merger -f <path>` to
take effect. We did NOT auto-rebuild after the 2026-04-23 Modelfile edit —
the `systemPromptOverride` in `openclaw.json` is the load-bearing copy of the
prompt right now. If you edit the Modelfile to fix something, also:

1. Rebuild the ollama image, AND
2. Update `agents.list[].systemPromptOverride` in `/home/dobby/.openclaw/openclaw.json`
   (they must stay in sync or behavior diverges).

## Resilience layer (added 2026-04-23)

Three interconnected mechanisms; they're designed as a system, not a bag of features. If you edit one, understand the other two first.

### 1. Stage C retry with backoff

`resolveFromGitHubVerify` makes up to `MERGER_STAGE_C_RETRY_COUNT` (default 3) `gh pr view` attempts with exponential backoff (default initial 30s → 60s → 120s). Each attempt's error is classified:

- `auth` — 401/403/Bad credentials/token expired → drives `GH_AUTH_FAILURE`
- `transient` — 5xx/network/timeout → drives `GH_VERIFY_FAILURE`
- `parse` — gh exited 0 but stdout wasn't JSON
- `timeout` — proc.exited rejected (Bun's process timeout fired)

If all attempts fail: verdict=UNKNOWN, `resolution_note` is prefixed with either `GH_AUTH_FAILURE (N attempts); last=<msg>` or `GH_VERIFY_FAILURE (N attempts); last=<msg>` based on whether auth errors dominated. The row's typed columns stay null; the audit is in the note.

The `sleep` parameter is injected to let unit tests skip real delays. Keep it injectable.

### 2. Fallback to `merger-fallback` (GLM-5.1 twin)

Separate ollama model built from `/opt/openclaw/modelfiles/current/dobby-agents/Modelfile.merger-fallback` (same SYSTEM block as `Modelfile.merger`, different `FROM`). Registered in `openclaw.json` as `ollama/merger-fallback` model + `merger-fallback` agent (mirroring merger's entry with the same `systemPromptOverride`).

Trigger condition (in `modelServiceFailureDetected()` in `src/dispatch/merger.ts`): primary invocation returned non-corroborated verdict AND stdout/stderr contain any of: "Agent couldn't generate a response", "503"/"502"/"504", "Service Unavailable", "request timed out", "ECONNRESET"/"ETIMEDOUT"/"ENOTFOUND".

When triggered, dispatcher spawns a second `openclaw agent --agent merger-fallback` invocation and runs the full 3-stage resolver on it. Whichever verdict comes back is persisted. The primary's stdout/stderr are discarded in favor of fallback's (latest model attempt wins for forensics).

**Critical:** Modelfile.merger and Modelfile.merger-fallback share a SYSTEM block that MUST stay in sync. If you change merger's gating behavior, update BOTH Modelfiles AND rebuild BOTH ollama images AND update BOTH `agents.list[].systemPromptOverride` entries. A drift between merger and merger-fallback = verdicts that differ based on which model ran = real bug.

### 3. Hourly sweep for stuck rows

Background task in `MergerDispatcher` runs every `MERGER_SWEEP_INTERVAL_SECONDS` (default 3600). Finds rows where `verdict IN ('UNKNOWN', 'NO_ACTION') AND status != 'running' AND sweep_retry_count < MERGER_SWEEP_MAX_RETRIES` (default 5 = 5-hour retry window), ordered by oldest-swept first.

For each candidate, `sweepOne()` runs this flow:
1. Increment `sweep_retry_count`, set `last_swept_at`
2. **Pre-check: Stage C only** (via `verifyWithGitHubOnly`). If GitHub now shows a merger-authored comment or merge matching the attempt → recover verdict from there, skip re-invocation. This is the duplicate-comment guard.
3. Otherwise: set status back to `running`, re-invoke merger (full primary→fallback cascade).

Poll tick and sweep tick share one lock (`this.running`) — they never run concurrently. Lock is a busy-wait with 250ms polls; acceptable given the low frequency.

### 4. Cumulative `resolution_note` audit log

`ResolutionLog` in `src/dispatch/merger.ts` is an append-only builder. Every attempt seeds from the existing note in the DB row (preserves history across sweep retries). Events have ISO timestamps and `key=value` fields. Logged events include: `sweep_start`, `sweep_stage_c_attempt`, `sweep_recovered_from_stage_c`, `sweep_reinvoke`, `invoke_primary`, `primary_resolved`, `primary_stage_c_attempt`, `skip_fallback`, `fallback_triggered`, `fallback_resolved`, `fallback_stage_c_attempt`.

To audit model reliability over time, `SELECT resolution_note FROM merger_dispatches WHERE resolution_note LIKE '%fallback_triggered%'` gives every case where primary 503'd. `...LIKE '%GH_AUTH_FAILURE%'` gives gh-token incidents.

### New env knobs

- `MERGER_AGENT_ID_FALLBACK` (default `merger-fallback`)
- `MERGER_STAGE_C_RETRY_COUNT` (default 3)
- `MERGER_STAGE_C_RETRY_BACKOFF_MS` (default 30000 — initial, doubled each attempt)
- `MERGER_SWEEP_INTERVAL_SECONDS` (default 3600)
- `MERGER_SWEEP_MAX_RETRIES` (default 5)
- `MERGER_SWEEP_BATCH_LIMIT` (default 10)

### New DB columns

- `sweep_retry_count INTEGER NOT NULL DEFAULT 0` — bounded by `MERGER_SWEEP_MAX_RETRIES`
- `last_swept_at TEXT` — ISO timestamp of most recent sweep touch

## Known caveats that are NOT bugs

- **Embedded runner, not gateway**: Bun.spawn'd CLI falls back to embedded
  even when the gateway is reachable from identical `systemd-run` sandbox.
  ~1 GB RAM + ~90s per invocation. Correctness unaffected. Root cause not
  identified. Do not "fix" this without first verifying you have a reproducible
  way to make it use the gateway.
- **Gate 2 vacuous without CI**: touran has no CI pipeline, so merger's Gate 2
  check (`statusCheckRollup[] all SUCCESS`) is vacuously true. The safety net
  is Gate 1 (shape) + Gate 3 (scope) + Gate 4 (wiki invariants). If CI is
  ever added, Gate 2 will automatically start mattering again — no code
  change needed.
- **Moonshot 503s**: the 503s from `kimi-k2.6:cloud` are provider flakiness,
  not a merger bug. The resolver handles them. If the 503 rate becomes
  structurally high (regular, not occasional), escalate to swapping merger's
  `FROM` line to a different base model. Not a dobby-hooks concern.
