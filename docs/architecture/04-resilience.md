# 04 — Resilience

Four interconnected mechanisms. The design decisions are in `06-testing-and-decisions.md`; this document is the operating reference.

## The three-stage resolver

Primary and fallback invocations both flow through the same resolver. First corroborated verdict wins.

### Stage A — parse the CLI stdout

`resolveFromStdout(stdoutText)` in `src/dispatch/resolve.ts`.

1. JSON.parse the envelope (openclaw CLI's `--json` output).
2. Look at `result.meta.finalAssistantVisibleText` (preferred) or `result.payloads[0].text` (fallback).
3. Reject the text if it contains `"Agent couldn't generate a response"` — that marker means the final turn died; the text is not a real status block.
4. Match `MERGE_STATUS:\s*(MERGED|REJECTED|BLOCKED)` — returns null if not found.
5. If found: extract `GATE_([1-4])_[A-Z_]+:\s*❌` (first failing gate) and `MERGE_SHA:\s*([0-9a-f]{7,40})` (for MERGED).
6. Return `ResolvedOutcome` with `resolvedFrom='stdout'`, `failingGate` and `mergeCommitSha` set where applicable.

**Why Stage A is first**: fastest, no I/O, no network, no subprocess. Happy path hits here.

### Stage B — replay the session jsonl

`resolveFromSessionJsonl(params)`.

1. Read the jsonl file at `<sessionsDir>/<sessionId>.jsonl`. Each line is a JSON message produced by the openclaw agent runtime.
2. Parse line-by-line, building a list of `{timestamp, command, toolResult, exitCode}` for every `exec` tool call whose `timestamp >= attemptedAt` (time-filter prevents old attempts in the same file from polluting).
3. Walk in reverse chronological order. For each successful (exitCode=0) `exec`:
   - Command matches `gh pr merge <N>` → MERGED. Try to extract the merge SHA from a *following* `gh pr view` tool result.
   - Command matches `gh pr comment <N>` with body starting `REJECTED: Gate K` → REJECTED with gate K. Extract the comment URL from the tool result (gh prints it on success as `https://github.com/…/pull/N#issuecomment-<id>`).
4. Return null if no recognizable action is found.

**Why Stage B matters**: when the final turn dies from 503, the prior tool calls (which are real, already happened on GitHub) are still recorded in the session jsonl. Stage B recovers the verdict from the agent's own ledger.

### Stage C — cross-check GitHub

Two-function split: `resolveFromGitHubVerifyOnce` (single attempt, structured failure classification) and `resolveFromGitHubVerify` (retry wrapper).

**Single attempt flow:**
1. Spawn `gh pr view <N> --repo <repo> --json state,mergedAt,mergeCommit,headRefOid,comments`.
2. If proc crashes / exits non-zero → classify the stderr: auth (401/403/bad credentials/token expired) / transient (5xx/network/timeout) / parse (exit 0 but non-JSON stdout) / timeout.
3. If JSON parses: state=MERGED + mergedAt >= attemptedAt → MERGED (with mergeCommit.oid). If any comment created after attemptedAt matches a rejection body → REJECTED (with comment id + url). Head SHA still matches attempt + no actions visible → NO_ACTION. Head drifted → UNKNOWN.
4. Return `{outcome, failure}`; exactly one is non-null.

**Retry wrapper:**
1. Try up to `retryCount` times (default 3).
2. On success (outcome non-null), return immediately.
3. On failure, exponential backoff: `backoffMs * 2^(attempt-1)`. Default 30s → 60s → 120s.
4. After all attempts fail: UNKNOWN, with `resolution_note` prefixed by one of:
   - `GH_AUTH_FAILURE (N attempts); last=<msg>` if ≥ ceil(N/2) attempts were `auth` class.
   - `GH_VERIFY_FAILURE (N attempts); last=<msg>` otherwise.
5. Return `{outcome, attempts}` — attempts is the full per-attempt audit trail.

**Why Stage C is last**: most expensive (network + subprocess). Only run if A and B both failed. The retry adds latency on hot paths — worth it for correctness of the outcome column.

## Model fallback (merger → merger-fallback)

Two ollama images, both built from the dobby-agents Modelfiles:

| Model | Base | File |
|---|---|---|
| `merger` | `kimi-k2.6:cloud` (Moonshot) | `Modelfile.merger` |
| `merger-fallback` | `glm-5.1:cloud` (ZhipuAI) | `Modelfile.merger-fallback` |

Both share the exact same `SYSTEM """…"""` block. Modelfile.merger-fallback has a header comment noting the sync requirement.

Both have registrations in `openclaw.json`:
- `models.providers.ollama.models[]` — catalog entries (id, contextWindow, maxTokens, reasoning).
- `agents.defaults.models[]` — per-model param overrides (temperature=0.2, etc.).
- `agents.list[]` — agent entries (`merger` and `merger-fallback`) with identical `systemPromptOverride` pointing at the same SYSTEM text.

### Fallback trigger

In `runDispatchCycle` (`merger.ts`), after primary invocation's outcome is known:

1. Primary verdict corroborated → no fallback needed.
2. Primary verdict non-corroborated → check stdout + stderr for markers via `modelServiceFailureDetected`:
   - `Agent couldn't generate a response` (regex /Agent couldn'?t generate a response/i)
   - `\b503\b` (and 502, 504, case-insensitive)
   - `Service (Temporarily )?Unavailable`
   - `request timed out`
   - `ECONNRESET | ETIMEDOUT | ENOTFOUND`
3. Marker present → spawn `openclaw agent --agent merger-fallback` with same args shape. Run full three-stage resolver on its output.
4. Fallback's verdict is what we persist. Primary's stdout/stderr are discarded from DB (fallback's go in); primary's journey remains in `resolution_note`.

### Why a separate AGENT (not just a separate model)

openclaw's `defaults.model.fallbacks[]` is global, not per-agent. Falling back to `ollama/flash` (current global fallback) would invoke the generic chat model, not merger's specific gating logic — it'd greet the user instead of judging the PR. A separate AGENT with the same `systemPromptOverride` keeps the gating behavior while swapping the base model. [Decision D3 in 06-testing-and-decisions.md.]

### Modelfile sync rule (load-bearing)

If merger's gating rules change:

1. Edit both `Modelfile.merger` AND `Modelfile.merger-fallback` — same edit.
2. Rebuild both ollama images: `ollama create merger -f <path>` + `ollama create merger-fallback -f <path>`.
3. Update both `systemPromptOverride` entries in `openclaw.json` (same text).
4. Restart gateway.

Skipping any of these four = the two models diverge = same PR judged differently depending on which model ran = real bug.

## Hourly re-sweep

`sweepTick` in `MergerDispatcher`. Runs every `MERGER_SWEEP_INTERVAL_SECONDS` (default 3600).

### Candidate query

```sql
SELECT id, pr_number, repo_full_name, head_sha, sweep_retry_count
FROM merger_dispatches
WHERE verdict IN ('UNKNOWN', 'NO_ACTION')
  AND status != 'running'
  AND sweep_retry_count < <MERGER_SWEEP_MAX_RETRIES>
ORDER BY COALESCE(last_swept_at, attempted_at) ASC
LIMIT <MERGER_SWEEP_BATCH_LIMIT>
```

### Per-candidate flow (`sweepOne`)

1. **Increment `sweep_retry_count`, set `last_swept_at`**. This happens BEFORE the work so that if we crash mid-sweep, the startup sweep flips the row to `failed` and the next sweep skips it until the cap resets (or operator intervention).
2. **Stage C pre-check** via `verifyWithGitHubOnly`. Same retry semantics as the main flow (3 attempts, 30s/60s/120s backoff).
   - If GitHub now shows merger's action (comment or merge) from a prior run we couldn't resolve before → recover verdict. Finalize row. Done. **No model call.**
3. **If no evidence** → set row back to `running`, invoke full primary → fallback cascade (same as a fresh webhook-triggered dispatch).

### Why Stage C pre-check is critical

The scenario: merger's first run posted a `REJECTED: Gate 3 — README.md` comment successfully, but then kimi returned 503 on the status-block emission turn. Primary's Stage A said "couldn't generate"; Stage B timing didn't find the comment (edge case); Stage C had a transient failure. Row persisted as UNKNOWN.

If the sweep just re-invoked merger without the pre-check, merger would re-evaluate the PR, hit Gate 3 again, and post a **second** rejection comment. The pre-check finds the first comment on GitHub now, corroborates REJECTED, and recovers the verdict — no duplicate.

### Retry cap

`MERGER_SWEEP_MAX_RETRIES=5` with `MERGER_SWEEP_INTERVAL_SECONDS=3600` gives a 5-hour retry window. After cap, rows stay UNKNOWN until:
- A new webhook event fires for this PR+SHA (e.g., synchronize) — resurrects the attempt (new open, sweep_retry_count reset to 0 on resurrection? **No** — the reset clause in `openMergerDispatchAttempt` does NOT reset `sweep_retry_count`. Intentional: a PR that's exhausted its sweep budget shouldn't get 5 more attempts just because GitHub sent another webhook. If you want to force a retry, manually SET `sweep_retry_count=0` in the DB.)
- Manual DB intervention: `UPDATE merger_dispatches SET sweep_retry_count=0, verdict=NULL WHERE id=?`.

## Cumulative audit log (`resolution_note`)

`ResolutionLog` class in `merger.ts`. Append-only, ISO-timestamped. Seeds from existing note (preserved on sweep retries).

### Event taxonomy

Every event line is `[<iso-timestamp>] <event_name> <key>=<value> <key>=<value> …`.

| Event | When emitted | Fields |
|---|---|---|
| `sweep_start` | Top of `sweepOne` | `sweep_retry_count`, `max_retries`, `prior_verdict` |
| `sweep_stage_c_attempt` | Each Stage C attempt during pre-check | `n`, `kind`, `msg` |
| `sweep_recovered_from_stage_c` | Stage C pre-check resolved a verdict | `verdict`, `gate`, `comment_url`, `merge_sha` |
| `sweep_reinvoke` | Stage C pre-check didn't resolve; re-invoking | `reason` |
| `invoke_primary` | Fresh webhook dispatch starting primary | `agent` |
| `sweep_invoke_primary` | Sweep-triggered primary invocation | `agent` |
| `primary_resolved` | Primary invocation resolver returned | `verdict`, `resolved_from`, `gate`, `exit`, `timed_out` |
| `primary_stage_c_attempt` | Each Stage C attempt during primary's resolver | `n`, `kind`, `msg` |
| `skip_fallback` | Primary non-corroborated but no 503 markers | `reason` |
| `fallback_triggered` | 503 markers detected, invoking fallback | `marker`, `fallback_agent` |
| `fallback_resolved` | Fallback invocation resolver returned | `verdict`, `resolved_from`, `gate`, `exit`, `timed_out` |
| `fallback_stage_c_attempt` | Each Stage C attempt during fallback's resolver | `n`, `kind`, `msg` |
| `primary_note` / `fallback_note` | Freeform note text from the resolved outcome | — |

### Audit queries (operator tools)

```sql
-- Every primary 503 incident
SELECT id, pr_number, attempted_at, verdict
FROM merger_dispatches
WHERE resolution_note LIKE '%fallback_triggered%';

-- Every GH auth incident
SELECT id, pr_number, attempted_at, resolution_note
FROM merger_dispatches
WHERE resolution_note LIKE '%GH_AUTH_FAILURE%';

-- Rows stranded at UNKNOWN (sweep cap hit)
SELECT id, pr_number, head_sha, sweep_retry_count, last_swept_at
FROM merger_dispatches
WHERE verdict = 'UNKNOWN' AND sweep_retry_count >= 5;

-- Currently-running dispatches (orphan check)
SELECT id, pr_number, attempted_at, last_swept_at
FROM merger_dispatches
WHERE status = 'running';

-- Time-to-resolve distribution
SELECT
  strftime('%Y-%m-%d %H', attempted_at) AS hour,
  COUNT(*) AS attempts,
  SUM(CASE WHEN verdict IN ('MERGED','REJECTED','BLOCKED') THEN 1 ELSE 0 END) AS corroborated,
  AVG(julianday(completed_at) - julianday(attempted_at)) * 86400 AS avg_seconds
FROM merger_dispatches
WHERE completed_at IS NOT NULL
GROUP BY hour
ORDER BY hour DESC LIMIT 24;
```

## Idempotency semantics

- **On webhook / poll tick**: `hasCorroboratedMergerDispatch(repo, pr, sha)` gates new attempts. Corroborated (MERGED/REJECTED/BLOCKED) → skip. Non-corroborated (UNKNOWN/NO_ACTION/NULL) → `openMergerDispatchAttempt` resurrects the row in place.
- **On sweep tick**: `listSweepCandidates` filters to `verdict IN ('UNKNOWN','NO_ACTION') AND status != 'running' AND sweep_retry_count < cap`. Already-running rows are skipped (lock prevents concurrent sweep entry anyway).
- **Corroborated verdicts NEVER retry**. If merger merged a PR, we never attempt to merge it again. If merger rejected with a comment, we never post another.

## Orphan safety net

The `resetStaleRunningDispatches(note)` query runs on dispatcher start. Flips all `status='running'` rows to `'failed'`, appends a note. Any crash or restart that leaves a row mid-flight is cleanly marked failed; the next webhook or sweep tick is free to re-attempt (because `verdict` is still null).

Why this matters: without it, a single crash during a dispatch would permanently leave `status='running'` and the row would block every future dispatch for its (repo, pr, sha) under the old UNIQUE semantics. With the resurrection-in-place pattern, the startup sweep is also critical: a NULL-verdict row wouldn't be blocking, but the `openMergerDispatchAttempt` resurrection would see `status='running'` and the subsequent UPDATE would... actually, look at the code — `openMergerDispatchAttempt` doesn't check `status`, only `verdict`. So a row stuck at `status='running'` with `verdict=NULL` would be cheerfully resurrected anyway. The orphan sweep is still valuable for audit clarity, less for correctness. [Design nuance worth knowing if you debug orphans.]
