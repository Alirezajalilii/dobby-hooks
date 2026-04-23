# 05 — Operations

Day-to-day operator reference. Assume you're running as root unless otherwise noted.

## Lifecycle

### Start / stop / restart

```bash
sudo systemctl start dobby-hooks.service
sudo systemctl stop dobby-hooks.service
sudo systemctl restart dobby-hooks.service
sudo systemctl status dobby-hooks.service
```

Restart is required after any change to:
- `/etc/dobby-hooks/dobby-hooks.env`
- source code under `/home/dobby/.openclaw/workspace/projects/dobby-hooks/src/`

NOT required for:
- DB data (reads live updates)
- openclaw.json changes (those need a gateway restart — different command)
- Modelfile edits (those need `ollama create` + update systemPromptOverride + gateway restart)

### Reading logs

```bash
sudo journalctl -u dobby-hooks.service -f              # tail live
sudo journalctl -u dobby-hooks.service -n 200 --no-pager | less
sudo journalctl -u dobby-hooks.service --since "1 hour ago" --no-pager

# Filter to merger dispatch events
sudo journalctl -u dobby-hooks.service --no-pager | grep -E 'Dispatching|dispatch finished|sweep|fallback'

# Filter to webhook arrivals
sudo journalctl -u dobby-hooks.service --no-pager | grep 'Accepted GitHub'
```

### Config check (without restart)

```bash
sudo -u dobby bash -lc '
  export PATH=/home/dobby/.bun/bin:$PATH
  cd /home/dobby/.openclaw/workspace/projects/dobby-hooks
  set -a && . /etc/dobby-hooks/dobby-hooks.env && set +a
  bun run check
'
```

## Inspecting DB state

All DB inspection uses inline `bun -e` scripts (sqlite3 CLI isn't installed). Template:

```bash
sudo -u dobby bash -lc "
  export PATH=/home/dobby/.bun/bin:\$PATH
  bun -e '
    import {Database} from \"bun:sqlite\";
    const db = new Database(\"/home/dobby/.openclaw/workspace/projects/dobby-hooks/data/dobby-hooks.sqlite\");
    console.log(db.query(\"SELECT … FROM … WHERE …\").all());
  '
"
```

### Canned queries

**Latest 10 dispatches:**
```sql
SELECT id, pr_number, substr(head_sha,1,8) AS sha, status, verdict, failing_gate, resolved_from, sweep_retry_count
FROM merger_dispatches ORDER BY id DESC LIMIT 10;
```

**Stuck dispatches (UNKNOWN not exhausted):**
```sql
SELECT id, pr_number, head_sha, sweep_retry_count, last_swept_at
FROM merger_dispatches
WHERE verdict IN ('UNKNOWN','NO_ACTION') AND sweep_retry_count < 5
ORDER BY id ASC;
```

**Cumulative audit log for one row:**
```sql
SELECT resolution_note FROM merger_dispatches WHERE id = ?;
```

**503/fallback incidents in the last day:**
```sql
SELECT id, pr_number, attempted_at
FROM merger_dispatches
WHERE attempted_at >= datetime('now','-1 day')
  AND resolution_note LIKE '%fallback_triggered%';
```

**GitHub auth incidents:**
```sql
SELECT id, pr_number, attempted_at, resolution_note
FROM merger_dispatches
WHERE resolution_note LIKE '%GH_AUTH_FAILURE%'
ORDER BY id DESC LIMIT 20;
```

## Debug a stuck PR

A PR isn't getting merged/rejected despite firing webhooks. Follow in order:

### 1. Is the webhook landing?

```bash
sudo journalctl -u dobby-hooks.service --since "10 min ago" --no-pager | grep -E 'Accepted GitHub.*<repo-name>'
```

If no hits → webhook isn't arriving.
- Check GitHub webhook events subscription:
  ```bash
  TOKEN=$(sudo grep '^GITHUB_TOKEN=' /etc/dobby-hooks/dobby-hooks.env | cut -d= -f2-)
  GH_TOKEN="$TOKEN" gh api /repos/<owner>/<repo>/hooks --jq '.[] | {id, events, config_url: .config.url, active}'
  ```
  `pull_request` must be in `events`. Patch with:
  ```bash
  GH_TOKEN="$TOKEN" gh api -X PATCH /repos/<owner>/<repo>/hooks/<id> -F 'events[]=push' -F 'events[]=pull_request'
  ```
- Check webhook deliveries page on GitHub (Settings → Webhooks → Recent Deliveries) for 4xx/5xx responses.
- Check nginx access log: `sudo tail /var/log/nginx/access.log | grep dobby-hooks`

### 2. Is the event eligible?

Pull the normalized payload for the most recent PR event:

```sql
SELECT id, type, repo_full_name, subject_title, payload_json
FROM normalized_events
WHERE repo_full_name = '<owner>/<repo>' AND type LIKE 'github.pull_request.%'
ORDER BY occurred_at DESC LIMIT 3;
```

Check `payload_json` against the eligibility filter in `04-resilience.md` / `02-components-and-schema.md::evaluateEligibility`:
- `action` in {opened, reopened, synchronize, ready_for_review}
- `state` = `open`
- `merged` = false
- `draft` = false
- `baseRef` = `main`
- `headRef` matches `^audit/.+-[0-9]{4}-[0-9]{2}-[0-9]{2}$`

### 3. Did the dispatcher attempt it?

```sql
SELECT * FROM merger_dispatches
WHERE repo_full_name = '<owner>/<repo>' AND pr_number = <N>
ORDER BY id DESC LIMIT 5;
```

- No row → dispatcher skipped it (eligibility failed). Check logs.
- Row with `status='running'` for more than ~5 minutes → likely orphan. `systemctl restart dobby-hooks.service` will sweep it.
- Row with `verdict='UNKNOWN'` and `sweep_retry_count=5` → stranded past the cap. See below.

### 4. Is merger actually being invoked?

```bash
sudo journalctl -u dobby-hooks.service --since "1 hour ago" --no-pager | grep -E 'Dispatching merger|dispatch finished'
```

Corresponding process:
```bash
pstree -p $(pgrep -f 'bun run src/index.ts' | head -1)
```

During a dispatch you should see `openclaw` + `openclaw-agent` children. If none, dispatch isn't firing — go back to step 2.

### 5. Force a re-attempt on a stranded row

A row at `verdict='UNKNOWN', sweep_retry_count=5` will not retry until you reset:

```bash
sudo -u dobby bash -lc "
  export PATH=/home/dobby/.bun/bin:\$PATH
  bun -e '
    import {Database} from \"bun:sqlite\";
    const db = new Database(\"/home/dobby/.openclaw/workspace/projects/dobby-hooks/data/dobby-hooks.sqlite\");
    db.query(\"UPDATE merger_dispatches SET sweep_retry_count = 0, verdict = NULL, status = \\\"failed\\\" WHERE id = ?\").run(<ROW_ID>);
  '
"
```

Next sweep tick will pick it up.

## Add a new watched repository

Adding a repo to have its PRs considered by the merger dispatcher:

1. **Add the webhook on GitHub.** Settings → Webhooks → Add webhook. URL: `https://dobby-hooks.alirezajalili.ir/webhooks/github`. Secret: the value of `GITHUB_WEBHOOK_SECRET` in `/etc/dobby-hooks/dobby-hooks.env`. Events: `push` + `pull_request`. Content type: `application/json`.
2. **Verify subscription** with `gh api /repos/<owner>/<repo>/hooks --jq '.[].events'`.
3. **Update `MERGER_TOURAN_REPO`** in `/etc/dobby-hooks/dobby-hooks.env` — currently takes exactly one repo. If you need multiple repos, you'd need to extend config + dispatcher to handle a CSV (not done yet — file a follow-up).
4. `sudo systemctl restart dobby-hooks.service`
5. Verify: open a test PR matching the audit branch pattern, watch logs.

## Add a new agent (beyond merger / merger-fallback)

Full procedure (also referenced from `/opt/openclaw/CLAUDE.md`):

1. **Write the Modelfile** at `/opt/openclaw/modelfiles/current/dobby-agents/Modelfile.<name>` with `FROM <base>`, `PARAMETER …`, and the full `SYSTEM """…"""` block describing the agent's behavior.
2. **Build the ollama image**: `sudo -u dobby ollama create <name> -f <path>`.
3. **Register in `openclaw.json`** (three places):
   - `models.providers.ollama.models[]` — catalog entry.
   - `agents.defaults.models["ollama/<name>"]` — param overrides.
   - `agents.list[]` — agent entry with id/name/workspace/agentDir/model/thinkingDefault/**systemPromptOverride copied from the Modelfile SYSTEM block**.
4. **Create the workspace dir** at `/home/dobby/.openclaw/workspace/<name>/` with:
   - `IDENTITY.md` (agent-specific content)
   - `.openclaw/workspace-state.json` with `bootstrapSeededAt` and `bootstrapCompletedAt` timestamps (suppresses the runtime's bootstrap prelude).
5. **Create the agent dir** at `/home/dobby/.openclaw/agents/<name>/agent/` with `auth-profiles.json` + `models.json` copied from an existing agent.
6. **Restart gateway** — see `/opt/openclaw/CLAUDE.md` for the root invocation prefix.
7. **Verify**: `sudo -u dobby openclaw agents list` should show the new agent.
8. **If the new agent should be wired to a webhook event**: add a new dispatcher in `src/dispatch/<name>.ts`, register it in `src/index.ts`. See `06-testing-and-decisions.md` for the extension pattern.

## Rotate `GITHUB_WEBHOOK_SECRET`

1. Generate a new 64-char random secret: `openssl rand -hex 32`
2. Update the webhook on GitHub (Settings → Webhooks → Edit → Secret).
3. Update `/etc/dobby-hooks/dobby-hooks.env` — `GITHUB_WEBHOOK_SECRET=<new>`.
4. `sudo systemctl restart dobby-hooks.service`.
5. Trigger a test webhook (PR comment, small push) and verify `Accepted GitHub webhook` log line appears.

There's a brief window where old webhooks in flight get rejected (invalid signature). Acceptable.

## Rotate `GITHUB_TOKEN`

1. Generate a new PAT on GitHub with scopes: `repo`, `read:org`.
2. Update `/etc/dobby-hooks/dobby-hooks.env` — `GITHUB_TOKEN=<new>`.
3. Update dobby's `gh` auth: `sudo -u dobby gh auth login --with-token <<< <new_token>`. This writes to `/home/dobby/.config/gh/hosts.yml`.
4. `sudo systemctl restart dobby-hooks.service`.
5. Verify Stage C still works by forcing a dispatch with a known eligible PR, watching `resolution_note` for no `GH_AUTH_FAILURE` entries.

## Backups

The DB at `data/dobby-hooks.sqlite` is the durable state. Back it up with SQLite's `.backup` command or a cold file copy if the service is stopped:

```bash
sudo systemctl stop dobby-hooks.service
sudo -u dobby cp /home/dobby/.openclaw/workspace/projects/dobby-hooks/data/dobby-hooks.sqlite* /tmp/dobby-hooks-backup-$(date +%Y%m%d)/
sudo systemctl start dobby-hooks.service
```

Or online via WAL:

```bash
sudo -u dobby bash -lc "
  export PATH=/home/dobby/.bun/bin:\$PATH
  bun -e '
    import {Database} from \"bun:sqlite\";
    const db = new Database(\"/home/dobby/.openclaw/workspace/projects/dobby-hooks/data/dobby-hooks.sqlite\");
    db.exec(\"VACUUM INTO \\\"/tmp/dobby-hooks-$(date +%Y%m%d).sqlite\\\"\");
  '
"
```

## Upgrading dobby's openclaw CLI

After `sudo -u dobby npm i -g openclaw@<new-version>`:

1. Run `sudo -u dobby openclaw status` to confirm the CLI boots. If `Cannot find module 'X'` (feishu/nostr/etc channel SDKs), the install is incomplete — rerun the install; npm pulls deps.
2. Upstream breaking changes: check that merger agent still works via `sudo -u dobby openclaw agent --agent merger --message "#<known-pr>" --json --timeout 60`.
3. Restart dobby-hooks: `sudo systemctl restart dobby-hooks.service`.
