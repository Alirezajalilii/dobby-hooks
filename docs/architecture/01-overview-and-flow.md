# 01 — Overview and flow

## What problem this solves

OpenClaw agents are useful but have no native way to react to GitHub events. The touran project needs a coder-auditor agent to emit audit PRs on a daily cron, and a merger agent to evaluate and squash-merge those PRs once the human (or now, this system) has reviewed them.

Before dobby-hooks: merger had to be invoked manually by the human for each PR. That serialized every audit PR behind human attention and defeated the automation intent.

After dobby-hooks: audit PRs fire a webhook, which fires merger, which either squash-merges (all gates pass) or posts a rejection comment (any gate fails). The human stays in the loop as a reviewer of the outcome, not as a trigger for the workflow.

## Scope

**In scope:**
- GitHub webhook intake with HMAC signature verification
- SQLite storage for raw deliveries + normalized events (durable across restarts)
- Supplementary polling for repos where webhooks can't be installed (e.g., third-party repos watched for user activity)
- A dispatcher that spawns `openclaw agent --agent merger` for qualifying PR events
- Three-stage outcome resolution (stdout → session jsonl → GitHub cross-check)
- Retries, fallbacks, and an hourly re-sweep so transient failures don't strand PRs

**Out of scope (deliberately):**
- Notification fan-out (Telegram push, email, etc.) — listed in `TASKS.md` as a future wiring
- Multi-agent orchestration (spawning different agents based on event type) — current design is one dispatcher for merger; new agents = new dispatchers
- Authorization beyond signature verification (no PR-author allow/deny logic, no per-user throttling)
- Running on anything other than this specific host as the `dobby` user

## End-to-end sequence (happy path: audit PR → merge)

1. **coder-auditor cron** runs at 03:31 Asia/Tehran. Produces one audit commit on branch `audit/{module}-{YYYY-MM-DD}`, pushes to `Alirezajalilii/touran-project`, opens a PR targeting `main`.
2. **GitHub** fires two webhooks: `push` (from the branch push) and `pull_request.opened` (from the PR open). Both hit `https://dobby-hooks.alirezajalili.ir/webhooks/github`.
3. **Cloudflare → nginx → 127.0.0.1:8787/webhooks/github**. Nginx terminates TLS; dobby-hooks listens on loopback only.
4. **dobby-hooks `POST /webhooks/github` handler** (`src/server.ts`):
   - Verifies `X-Hub-Signature-256` against the shared secret (`src/providers/github/verify.ts`). Invalid sig → 401, still records to `raw_deliveries` with `processing_status='rejected'` for forensics.
   - Parses JSON body. Invalid JSON → 400, same forensic capture.
   - Inserts the full raw delivery into `raw_deliveries` (headers + payload).
   - Normalizes the payload via `normalizeGitHubWebhookEvent` (`src/providers/github/normalize.ts`): produces 0..N `NormalizedEvent` rows. For `pull_request`, one row with payload fields: `action, number, state, merged, draft, headRef, headSha, baseRef`.
   - Inserts the normalized events (`INSERT OR IGNORE` on `event_key` for idempotent dedupe).
   - Returns `{ok, deliveryId, normalizedEvents}` to GitHub. Webhook delivery is now durable; response time <50ms.
5. **MergerDispatcher poll tick** (`src/dispatch/merger.ts`) runs every `MERGER_POLL_INTERVAL_SECONDS` (default 15). Queries `normalized_events` for PR events against `MERGER_TOURAN_REPO`, most-recent first. For each candidate:
   - **Eligibility filter** (`evaluateEligibility`): action in {opened, reopened, synchronize, ready_for_review}; state=open; not merged; not draft; baseRef=main; headRef matches `MERGER_BRANCH_PATTERN` (default `^audit/.+-[0-9]{4}-[0-9]{2}-[0-9]{2}$`); pr_number and headSha present. Non-eligible → debug log, skip.
   - **Idempotency** (`hasCorroboratedMergerDispatch`): a row with `verdict IN ('MERGED','REJECTED','BLOCKED')` for (repo, pr_number, head_sha) → skip. Non-corroborated rows (UNKNOWN, NO_ACTION, NULL) are retry-eligible.
   - **Open attempt** (`openMergerDispatchAttempt`): either inserts a new `merger_dispatches` row with `status='running'`, or resurrects an existing non-corroborated row in place (resets fields, reuses id). Returns attempt id.
   - **Run dispatch cycle** (`runDispatchCycle`).
6. **Dispatch cycle: primary invocation** (`invokeOnce` with `agentId='merger'`):
   - Spawns `openclaw agent --agent merger --session-id <key> --message "#<N>" --json --thinking medium --timeout 300` with a controlled env (PATH, HOME, USER, LOGNAME, SHELL, LANG, TMPDIR, XDG_RUNTIME_DIR).
   - CLI talks to dobby's user-systemd openclaw gateway (`ws://127.0.0.1:18789`). In practice today the CLI currently falls back to embedded runner — correctness is identical but uses ~1 GB RAM for ~90s. See 03-runtime-and-integration.md for detail.
   - Merger agent receives the user message `#<N>`. Its Modelfile-baked SYSTEM prompt (copied verbatim into `agents.list[].systemPromptOverride`) tells it to gate this PR against four gates:
     1. **Shape** — branch name + commit format + exactly one commit + base=main.
     2. **CI** — `mergeable: MERGEABLE`, `mergeStateStatus: CLEAN`, all `statusCheckRollup` entries `SUCCESS`. Vacuously true when no CI configured.
     3. **Diff scope** — only module-owned files changed; forbidden paths (README, docs, .github, Dockerfile, etc.) absent.
     4. **Wiki invariants** — audit_ledger row added, domain frontmatter date updated, gaps resolved.
   - Merger calls `gh pr view`, `gh pr diff`, `gh pr comment`, `gh pr merge` as needed. Each tool call is logged in its session jsonl file.
   - CLI exits with a JSON envelope on stdout.
7. **Outcome resolution** (`resolveOutcome` in `src/dispatch/resolve.ts`):
   - **Stage A — stdout parse.** Look for `MERGE_STATUS: (MERGED|REJECTED|BLOCKED)` in `result.meta.finalAssistantVisibleText`. Extract failing gate + merge SHA if present. Skip if text contains "Agent couldn't generate a response".
   - **Stage B — session jsonl replay.** If A didn't resolve, open the session file (path from `result.meta.agentMeta.sessionId`), scan tool-call history for `gh pr merge N` (→ MERGED) or `gh pr comment N --body "REJECTED: Gate K ..."` (→ REJECTED, extract gate + comment URL from tool result). Time-filter by `attemptedAt`.
   - **Stage C — GitHub cross-check with retry.** If still unresolved, run `gh pr view N --json state,mergedAt,mergeCommit,headRefOid,comments` up to 3 times with exponential backoff (30s/60s/120s). MERGED if state=MERGED + mergedAt >= attemptedAt. REJECTED if a comment newer than attemptedAt matches a gate-rejection body. NO_ACTION if head SHA matches and no merger-attributable action. UNKNOWN if head drifted. On all-retries-failed: UNKNOWN with `GH_AUTH_FAILURE` or `GH_VERIFY_FAILURE` prefix based on dominant failure class.
   - Always returns a `ResolvedOutcome` (verdict, failingGate, mergerCommentId/Url, mergeCommitSha, resolvedFrom, note) + optional Stage C attempt list.
8. **Fallback cascade.** If the primary outcome is non-corroborated AND stdout/stderr contains model-service-failure markers (`Agent couldn't generate a response`, 503/502/504, `Service Unavailable`, `request timed out`, `ECONNRESET`/`ETIMEDOUT`/`ENOTFOUND`), spawn `openclaw agent --agent merger-fallback` (GLM-5.1 twin of merger) and run the full 3-stage resolver on its output. Fallback's verdict wins.
9. **Finalize row.** `completeMergerDispatch` writes the final row with typed columns (verdict, failing_gate, merger_comment_id/url, merge_commit_sha, resolved_from) plus the cumulative `resolution_note` audit log. `status` is `succeeded` iff verdict is corroborated; else `failed` (or `timeout` if the process timed out AND the verdict is non-corroborated).
10. **Next webhook for the same PR+SHA** is skipped (corroborated). Next webhook for a NEW head_sha (force-push, new commit) inserts a fresh attempt. Next webhook for the same PR+SHA after an UNKNOWN verdict resurrects the row and re-attempts.

## End-to-end sequence (sad path: primary 503 storm)

Same as happy path up to step 6. Then:

- Primary CLI exits with `result.payloads[0].text = "⚠️ Agent couldn't generate a response"` and `exit_code: 0` — meaning kimi-k2.6:cloud returned 503 during the final turn after tool calls already happened (or didn't).
- Stage A parse fails (text marker detected). Stage B replays session jsonl — if merger had already posted a rejection comment or merged before the 503, Stage B recovers the verdict. Otherwise Stage B returns null.
- Stage C queries GitHub. If merger did act before the 503, GitHub shows it — Stage C recovers. Otherwise Stage C returns NO_ACTION (PR unchanged).
- Fallback trigger fires (503 marker present, verdict non-corroborated). `openclaw agent --agent merger-fallback` runs. merger-fallback uses GLM-5.1 for the gating logic — independent of kimi's availability. Assuming GLM succeeds, it emits a proper status block + posts a comment or merges. Three-stage resolver runs on fallback's output. Fallback's verdict becomes the row's verdict.
- `resolution_note` captures the full story: `invoke_primary`, `primary_resolved verdict=UNKNOWN`, `fallback_triggered marker=503`, `fallback_resolved verdict=REJECTED`.

## End-to-end sequence (stranded case: sweep recovers)

If the primary cascade AND the fallback both produce UNKNOWN for reasons that later clear (e.g., Moonshot AND ZhipuAI are both temporarily down, or GH auth was briefly broken), the row stays at `verdict=UNKNOWN, status=failed, sweep_retry_count=0` — no new webhook event fires for this PR+SHA.

- **Hourly sweep** (`sweepTick`) picks up the row because `verdict='UNKNOWN' AND status!='running' AND sweep_retry_count<5`.
- **Stage C pre-check** (cheap, just GitHub; no model call). If the PR now shows a merger-authored comment or merge from the earlier run that we couldn't see before, verdict is recovered. Row updated, sweep done. **This is the key duplicate-comment guard: we never re-invoke the model if its prior action is visible on GitHub.**
- **If no evidence**: sweep re-invokes merger (full primary → fallback cascade). Increments `sweep_retry_count`. Caps at 5 retries = 5-hour window. After cap, row stays UNKNOWN and requires a new webhook event or manual DB surgery to retry again.
