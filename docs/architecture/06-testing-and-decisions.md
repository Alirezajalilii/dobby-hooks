# 06 — Testing and decisions

## Test strategy

Three tiers:

1. **Pure unit tests** for logic that doesn't touch I/O — HMAC verify, normalize, eligibility filter, stdout parser, session-jsonl parser, stage-C retry harness with mocked Bun.spawn.
2. **Light integration tests** via Bun.spawn mocking — Stage C retry's classification logic, exponential backoff timing (via injected sleep).
3. **Live smoke tests** by firing synthetic webhooks against the running service or opening a real PR on `Alirezajalilii/touran-project`.

No mocking of the openclaw CLI itself at test time — that's exercised by the smoke test. No mocking of the gateway or ollama models.

### Test files

```
src/providers/github/verify.test.ts          # 2 tests, HMAC accept/reject
src/providers/github/normalize.test.ts       # 2 tests, pull_request + push payload shape
src/dispatch/merger.test.ts                  # 10 tests, evaluateEligibility coverage
src/dispatch/resolve.test.ts                 # 12 tests, stages A + B + session picker
src/dispatch/resolve.retry.test.ts           # 5 tests, Stage C retry harness
```

Current: 32 tests, 0 failures, ~53ms total.

### Run tests

```bash
sudo -u dobby bash -lc 'export PATH=/home/dobby/.bun/bin:$PATH; cd /home/dobby/.openclaw/workspace/projects/dobby-hooks && bun test'
```

### Test patterns to reuse

**Mocking `Bun.spawn`** — used in `resolve.retry.test.ts` to simulate `gh pr view` succeed/fail sequences:

```ts
function makeFakeSpawn(responses) {
  let i = 0
  const original = Bun.spawn
  ;(Bun as any).spawn = () => {
    const r = responses[Math.min(i, responses.length - 1)]
    i++
    const makeStream = (s) => new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(s)); c.close() } })
    return {
      stdout: makeStream(r.stdout),
      stderr: makeStream(r.stderr),
      exited: r.crash ? Promise.reject(new Error('timeout')) : Promise.resolve(r.exitCode),
      kill() {},
    }
  }
  return () => { (Bun as any).spawn = original; return i }
}
```

**Injectable `sleep`** — exponential backoff timing without waiting real time:

```ts
const sleepCalls: number[] = []
await resolveFromGitHubVerify({
  ...,
  retryCount: 3,
  backoffMs: 100,
  sleep: async (ms) => { sleepCalls.push(ms) },
})
// then: expect(sleepCalls).toEqual([100, 200])   // exponential backoff confirmed
```

**Session-jsonl fixture files** — `resolve.test.ts::resolveFromSessionJsonl` cases use `mkdtempSync` + `writeFileSync` to build real jsonl fixtures on disk. Test reads them like production code does.

## Integration smoke test procedure

### Prerequisites

- Service is running (`systemctl is-active dobby-hooks.service`)
- Openclaw gateway is reachable (from dobby: `openclaw status` shows `Gateway: … reachable`)
- ollama has both `merger` and `merger-fallback` built (`sudo -u dobby ollama list | grep merger`)
- `touran-project` is accessible via `gh` as dobby

### A — live PR test (most realistic)

1. Pull main: `sudo -u dobby git -C /home/dobby/work/touran-project fetch origin main`
2. New branch: `sudo -u dobby git -C /home/dobby/work/touran-project checkout -b audit/smoketest-$(date +%Y-%m-%d) origin/main`
3. Make an intentionally forbidden diff (triggers Gate 3 reject cleanly): `echo "<!-- smoke test $(date +%F) -->" >> README.md && git add README.md && git commit -m "audit(smoketest): clean — $(date +%Y-%m-%d)"`
4. Push + open PR:
   ```bash
   sudo -u dobby bash -c 'cd /home/dobby/work/touran-project && git push -u origin HEAD'
   TOKEN=$(sudo grep '^GITHUB_TOKEN=' /etc/dobby-hooks/dobby-hooks.env | cut -d= -f2-)
   GH_TOKEN="$TOKEN" gh pr create --repo Alirezajalilii/touran-project --base main --head audit/smoketest-$(date +%Y-%m-%d) --title "audit(smoketest) — $(date +%Y-%m-%d)" --body "smoke test; will be closed"
   ```
5. Watch: `sudo journalctl -u dobby-hooks.service --since "1 min ago" --no-pager -f` — should see: Accepted webhook → Dispatching merger → Merger dispatch finished with `verdict=REJECTED failingGate=3`.
6. Confirm GitHub shows the rejection comment on the PR.
7. Clean up:
   ```bash
   GH_TOKEN="$TOKEN" gh pr close <N> --repo Alirezajalilii/touran-project --delete-branch --comment "smoke test complete"
   sudo -u dobby git -C /home/dobby/work/touran-project checkout main
   sudo -u dobby git -C /home/dobby/work/touran-project branch -D audit/smoketest-$(date +%Y-%m-%d)
   ```

### B — synthetic webhook test (no GitHub side effects)

For when you want to test the intake + dispatch chain without touching GitHub:

1. Craft a payload JSON mirroring GitHub's `pull_request.opened` shape (see earlier `/tmp/synthetic-pr-opened.json` for the template).
2. Sign with HMAC and POST to the local endpoint:
   ```bash
   SECRET=$(sudo grep '^GITHUB_WEBHOOK_SECRET=' /etc/dobby-hooks/dobby-hooks.env | cut -d= -f2-)
   SIG=sha256=$(openssl dgst -sha256 -hmac "$SECRET" /tmp/synth.json | awk '{print $2}')
   curl -s -X POST http://127.0.0.1:8787/webhooks/github \
     -H 'Content-Type: application/json' \
     -H 'X-GitHub-Event: pull_request' \
     -H "X-GitHub-Delivery: smoke-$(date +%s)" \
     -H "X-Hub-Signature-256: $SIG" \
     --data-binary @/tmp/synth.json
   ```
3. Dispatcher picks it up within 15s (or whatever `MERGER_POLL_INTERVAL_SECONDS` is). The merger invocation will call `gh pr view <fake-PR>` on GitHub and fail → verdict is `BLOCKED` with "PR not found" reason. Useful to verify the plumbing without creating a real PR.

### C — sweep smoke test

Verifies the hourly sweep picks up stuck rows. Requires a temporary config override to shorten the sweep interval:

1. Insert an `UNKNOWN` row for a real PR (closed or open) with any SHA:
   ```sql
   INSERT INTO merger_dispatches (normalized_event_id, repo_full_name, pr_number, head_sha, attempted_at, status, verdict, resolved_from, resolution_note)
   VALUES ('manual-test', 'Alirezajalilii/touran-project', <N>, '<sha>', datetime('now'), 'failed', 'UNKNOWN', 'unresolved', '[manual-test] seeded UNKNOWN row');
   ```
2. Reduce sweep interval: `sudo sed -i 's|^MERGER_SWEEP_INTERVAL_SECONDS=.*|MERGER_SWEEP_INTERVAL_SECONDS=30|' /etc/dobby-hooks/dobby-hooks.env`
3. Restart: `sudo systemctl restart dobby-hooks.service`
4. Watch logs: `Merger sweep starting` within ~30s, then either `Sweep recovered verdict from GitHub` or re-invoke + `Merger dispatch finished`.
5. Inspect the row's `resolution_note` to confirm the full audit trail.
6. Restore: `sudo sed -i 's|^MERGER_SWEEP_INTERVAL_SECONDS=.*|MERGER_SWEEP_INTERVAL_SECONDS=3600|' /etc/dobby-hooks/dobby-hooks.env` + restart.

## Architectural decisions + rationale

Each decision answers a question of the form "why this way and not that way". Future contributors: if you think the current design is wrong, know what it's replacing before you rewrite it.

### D1 — Typed verdict columns vs parsing stdout on demand

**Decision:** denormalize the verdict into typed columns (`verdict`, `failing_gate`, `merger_comment_id`, `merge_commit_sha`) at write time.

**Alternatives considered:** keep `stdout` as the only source, parse on every read; use a structured-text format in `resolution_note`.

**Why this way:** stdout can be malformed/missing (the very problem that drove this design). If the outcome lives only in stdout, every reader re-implements the parse, and readers disagree when stdout is weird. Columns have one canonical resolution at write time, readers just SELECT. Schema is slightly fatter; complexity is way lower.

### D2 — Dispatcher-side reconstruction vs agent-side retry/wrap

**Decision:** handle model failures in the dispatcher (our code). The agent is a prompt; it has no "try/catch" that we control.

**Alternatives considered:** prompt-engineer the agent to self-retry; rely on openclaw's internal retry; wrap the model call in custom ollama middleware.

**Why this way:** the agent layer is inside a model's token stream. When Moonshot returns 503, there is nothing to "catch" in our process — the API didn't return data. Even if the prompt tells the model to retry, the retry depends on the same upstream that just failed. The only layer where we have real control is the dispatcher: we see CLI stdout/stderr and can reconstruct the outcome from independent evidence (session jsonl, GitHub API). Three-stage resolver is the natural shape of that design.

### D3 — Separate fallback AGENT (merger-fallback) vs openclaw's global model fallbacks

**Decision:** build a second ollama agent with the same `systemPromptOverride` but a different base model.

**Alternatives considered:** rely on openclaw's `defaults.model.fallbacks[]` (currently lists `ollama/flash` + `openai/gpt-5.4`); add `ollama/merger-fallback` to that global list.

**Why this way:** the global fallbacks list is per-run, not per-agent. When merger's primary fails and openclaw falls back, it picks up the NEXT model in the list — which is `flash`, a generic chat model with no gating behavior. Flash sees the user message `#47` and responds with "Hey, who am I?" because it doesn't know what a merger is. A dedicated fallback agent preserves the gating behavior while swapping the base model. Doubles the Modelfile sync burden (see the sync rule), but that's the right trade.

### D4 — Session-id is per-PR+SHA, knowing it doesn't guarantee isolation

**Decision:** pass `--session-id <agent>-<repoSlug>-<pr>-<sha12>` on every invocation.

**Alternatives considered:** use the default canonical session key; don't pass `--session-id` at all.

**Why this way:** session-id is primarily documentation — makes the mapping between a dispatch attempt and a session visible in logs and simplifies forensic lookups. In embedded mode (current reality) it doesn't enforce file-level isolation; the canonical session jsonl is still shared. When we eventually fix the gateway-vs-embedded issue, session-id will start enforcing isolation for free. Cost: zero. Benefit now: observability. Benefit later: automatic isolation.

### D5 — `UNIQUE(repo, pr, sha)` with in-place resurrection vs append-only attempt log

**Decision:** UNIQUE constraint + resurrect non-corroborated rows by UPDATE in place.

**Alternatives considered:** drop the UNIQUE and make every attempt a new row; keep UNIQUE and DELETE+INSERT on retry; keep UNIQUE and fail the second attempt.

**Why this way:** history is preserved in logs + session jsonl files; the DB row represents "latest attempt for this (repo, pr, sha)". Querying latest is cheap — single-row lookup on the UNIQUE index. An append-only log would require `ORDER BY id DESC LIMIT 1` to get latest, and the UNIQUE guarantee of "at most one real outcome per (repo, pr, sha)" would have to be enforced in application code. The `resolution_note` carry-forward across resurrections keeps the human-readable audit visible. **Regret:** removing the UNIQUE later requires a full table rebuild — see `LESSONS_LEARNED.md`. If starting over, would probably go append-only.

### D6 — Sweep re-verification via Stage C first, then re-invoke

**Decision:** on every sweep tick, run Stage C against GitHub FIRST; only re-invoke merger if Stage C can't find evidence.

**Alternatives considered:** just re-invoke merger unconditionally on sweep.

**Why this way:** merger isn't idempotent on its own — running it twice on the same PR where it already posted a rejection comment would post a second comment (merger doesn't check for existing comments before posting). Stage C pre-check is cheap (one `gh pr view` round-trip) and finds the prior action if it exists. Prevents duplicate comments under the exact failure mode this resilience layer is built for: "merger acted, but couldn't report."

### D7 — 5-hour sweep retry cap

**Decision:** `MERGER_SWEEP_MAX_RETRIES=5` with `MERGER_SWEEP_INTERVAL_SECONDS=3600`.

**Alternatives considered:** unbounded retries; shorter cap (1 or 2); longer interval (e.g., 6 hours).

**Why this way:** most provider outages last <1 hour, and 5 attempts over 5 hours is more than enough headroom. Cap-and-require-manual-reset is cheaper than debug-a-thrashing-system. If the cap is hit, it's a signal that automated recovery isn't cutting it — operator attention is warranted. The 0-to-cap-count persists across service restarts (DB-backed), so flapping the service doesn't reset the budget.

### D8 — Why Bun, not Node

**Decision:** Bun runtime + `bun:sqlite`.

**Why:** sub-second cold start, built-in SQLite, built-in test runner (`bun test`), `Bun.spawn` with timeout. No TypeScript build step. A Node equivalent would be ~3-4 dependencies (better-sqlite3, vitest, etc.) and a build pipeline. dobby-hooks is a small service; this is the right scale for Bun.

### D9 — Why SQLite, not Postgres

**Decision:** SQLite with WAL.

**Why:** single-writer, low throughput (dozens to hundreds of events/day), no need for network state. A Postgres dep would add ops burden for no gain. WAL mode means readers don't block the writer; the dispatcher can query while the webhook handler is inserting.

### D10 — Why resolution_note as a cumulative text log instead of a separate events table

**Decision:** a single `TEXT` column with newline-delimited timestamped events.

**Alternatives considered:** a `resolution_events(dispatch_id FK, timestamp, event, kv_json)` table.

**Why this way:** the audit log is only ever read as a bundle ("tell me everything that happened to row X"). A separate table means every read is a JOIN. Timestamped lines in a TEXT column give the same information without the join, are trivially inspectable in operator CLI, and survive intact through resurrections. Cost: the string grows across retries; we cap stdout at 16k chars but resolution_note is unbounded — hasn't been an issue yet (longest seen ~2 KB), add a truncation if it ever is.

### D11 — Three-stage resolution, not two and not four

**Decision:** stdout → session-jsonl → github-verify.

**Why three:**
- Stage A (stdout) is the agent's own report. When it works, it's canonical and cheap.
- Stage B (session jsonl) is the agent's tool-call ledger. Catches "agent acted, but couldn't report."
- Stage C (GitHub) is the independent source of truth. Catches "agent acted, and session jsonl is missing/corrupted/weird."

**Why not four:** no reasonable fourth source. A webhook-originated "here's what happened" event from GitHub would need another full intake path.

**Why not two (skip B):** many outages will corrupt GitHub access temporarily (token rotation, rate limit burst). Stage B is available offline — just reads a file — and often resolves the verdict without even needing Stage C. Keeping B means fewer Stage C calls in the aggregate.

## What's not tested yet (honest gaps)

- **Fallback cascade end-to-end.** The primary-fails → fallback-succeeds → fallback's verdict persists path exists in code and is covered by unit tests (`modelServiceFailureDetected`, stdout parsing, log accumulation), but has not been exercised by a real primary 503 in production. The first real 503 will be the first end-to-end test.
- **GH auth failure recovery.** The retry harness is unit-tested with mocked spawns. A real GitHub token expiry scenario has not been reproduced in prod.
- **Concurrent webhooks arriving for different PRs.** The dispatcher serializes via the single `this.running` lock; webhooks just pile up in the DB and get processed in order. Works in principle; no load test.
- **Service restart during a fallback invocation mid-cascade.** Orphan sweep handles it but the resolution_note will show an incomplete cascade — the row will get resurrected on the next webhook or sweep.
