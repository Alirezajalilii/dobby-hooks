# dobby-hooks — Claude Code orientation

GitHub webhook intake service that dispatches qualifying PR events to OpenClaw agents. Runs as the non-root `dobby` user. Currently wires touran audit PRs into the `merger` agent (with GLM-5.1 fallback).

## Read first for ANY dobby-hooks task

**Technical blueprint**: `docs/architecture/README.md` (this project's root). Six documents, read in numeric order for the full picture, or follow the task → file pointer chain at the top of the README.

**Lessons from past sprints**: `LESSONS_LEARNED.md` (project-local, specific to this codebase). Cross-cutting OpenClaw gotchas live one level up in `~/.claude/projects/-opt/memory/reference_openclaw_post_mortem_2026_04_23.md`.

## Runtime topology (canonical — always true, never skip)

- **Unix user**: `dobby` (uid 1004). Never run commands as root that mutate dobby-hooks state.
- **Service unit**: `/etc/systemd/system/dobby-hooks.service`. Restart: `sudo systemctl restart dobby-hooks.service`.
- **Working dir**: `/home/dobby/.openclaw/workspace/projects/dobby-hooks/` — the live tree, what `ExecStart` runs from.
- **Env file**: `/etc/dobby-hooks/dobby-hooks.env` (owned `root:dobby 640`, contains `GITHUB_WEBHOOK_SECRET`, `GITHUB_TOKEN`, all `MERGER_*` knobs).
- **DB**: `/home/dobby/.openclaw/workspace/projects/dobby-hooks/data/dobby-hooks.sqlite` (SQLite WAL mode).
- **Logs**: `journalctl -u dobby-hooks.service`. Structured JSON lines, one event per line.
- **Public URL**: `https://dobby-hooks.alirezajalili.ir/webhooks/github` (Cloudflare → nginx → 127.0.0.1:8787).

## Dependencies (other systems this talks to)

- **openclaw gateway** (user-systemd unit on port 18789) — spawned CLI child talks to it over ws. See `03-runtime-and-integration.md`.
- **GitHub API** via `gh` CLI (`/usr/bin/gh`) — Stage C cross-check during outcome resolution, and by the merger agent itself for PR view/comment/merge. Uses dobby's stored auth at `/home/dobby/.config/gh/hosts.yml`.
- **GitHub webhooks** — repo-level hook on `Alirezajalilii/touran-project` subscribed to `push` + `pull_request`. Verified via `GITHUB_WEBHOOK_SECRET` HMAC.

## Core rules

- **Edit source in `/home/dobby/.openclaw/workspace/projects/dobby-hooks/`**. `/opt/openclaw/workspace/projects/dobby-hooks/` is a one-way hourly snapshot — editing it is lost work.
- **All writes under `/home/dobby/` must end up `dobby:dobby`**. If the tool writes as root, `sudo chown dobby:dobby <path>` afterward.
- **Schema changes** use the `addColumnIfMissing` helper in `src/core/db.ts` (idempotent). Never write manual ALTER TABLE migrations scattered elsewhere.
- **Env file changes** don't take effect until `systemctl restart dobby-hooks.service`. Source code changes = same (Bun loads at startup).
- **`openclaw.json` changes** require gateway restart — see `/opt/openclaw/CLAUDE.md` for the root-invocation prefix.
- **Never trust the openclaw CLI's exit code alone** for agent outcome. Use the three-stage resolver in `src/dispatch/resolve.ts`. Details: `docs/architecture/04-resilience.md`.
- **Don't add `UNIQUE` constraints to new tables** unless you are certain retries for the same key will never be needed. Removing a UNIQUE later means a full table rebuild in SQLite. Lesson from `merger_dispatches` — see `LESSONS_LEARNED.md`.

## Top-level layout

```
dobby-hooks/
├── CLAUDE.md                  # you are here
├── README.md                  # user-facing (how to install/use)
├── PLAN.md                    # original design goal
├── TASKS.md                   # work tracker
├── PROGRESS.md                # short status log
├── LESSONS_LEARNED.md         # project-local gotchas
├── docs/
│   └── architecture/          # the blueprint — six docs, see docs/architecture/README.md
├── src/
│   ├── index.ts               # process entry
│   ├── config.ts              # env → AppConfig
│   ├── server.ts              # Bun.serve webhook endpoint
│   ├── types.ts               # all shared types
│   ├── core/
│   │   ├── db.ts              # SQLite + schema + queries
│   │   ├── env.ts             # .env loader (local dev)
│   │   └── logger.ts          # JSON log lines to stdout
│   ├── providers/github/
│   │   ├── verify.ts          # HMAC signature verification
│   │   ├── normalize.ts       # GitHub payload → NormalizedEvent
│   │   ├── api.ts             # GitHub REST helpers
│   │   └── poller.ts          # background polling loop
│   └── dispatch/
│       ├── merger.ts          # MergerDispatcher — orchestrates primary → fallback → sweep
│       └── resolve.ts         # three-stage outcome resolver (stdout → session → GitHub)
├── deploy/
│   ├── systemd/               # unit file(s)
│   └── nginx/                 # reverse proxy conf
├── scripts/                   # one-off helpers
└── data/                      # SQLite DB + WAL (not checked into repo snapshot)
```

## Common commands

```bash
# Health + current dispatches
curl -s http://127.0.0.1:8787/healthz
sudo -u dobby bash -lc 'export PATH=/home/dobby/.bun/bin:$PATH; cd /home/dobby/.openclaw/workspace/projects/dobby-hooks && bun -e "import {Database} from \"bun:sqlite\"; const db=new Database(\"data/dobby-hooks.sqlite\"); console.log(db.query(\"select id,pr_number,status,verdict,sweep_retry_count from merger_dispatches order by id desc limit 10\").all());"'

# Run tests
sudo -u dobby bash -lc 'export PATH=/home/dobby/.bun/bin:$PATH; cd /home/dobby/.openclaw/workspace/projects/dobby-hooks && bun test'

# Config check (env loaded, merger enabled)
sudo -u dobby bash -lc 'export PATH=/home/dobby/.bun/bin:$PATH; cd /home/dobby/.openclaw/workspace/projects/dobby-hooks && set -a && . /etc/dobby-hooks/dobby-hooks.env && set +a && bun run check'

# Restart
sudo systemctl restart dobby-hooks.service
sudo journalctl -u dobby-hooks.service -n 30 --no-pager
```
