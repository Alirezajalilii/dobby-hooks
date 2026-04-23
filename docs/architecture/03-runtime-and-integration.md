# 03 — Runtime and integration

## Process topology

Single Bun process, one per host. All logic in-process; no worker threads. Timers orchestrate polling + dispatcher ticks + the hourly sweep.

```
systemd (PID 1)
 └── dobby-hooks.service                (User=dobby, Group=dobby)
      └── bun run src/index.ts          (PID $MAIN)
           ├── Bun.serve on 127.0.0.1:8787     (webhook intake)
           ├── GitHubPoller              (setInterval loop)
           ├── MergerDispatcher.pollTimer      (setTimeout chain, ~15s)
           └── MergerDispatcher.sweepTimer     (setTimeout chain, ~3600s)
                │
                │ per dispatch (sequential, lock-protected):
                ▼
           openclaw CLI child           (spawned per invokeOnce)
            ├── openclaw (parent)
            └── openclaw-agent           (embedded runner; see below)
                │
                │ tool calls:
                ▼
           gh CLI                        (pr view / pr diff / pr comment / pr merge)
```

## Systemd unit

`/etc/systemd/system/dobby-hooks.service`:

```ini
[Unit]
Description=Dobby Hooks webhook intake service
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=dobby
Group=dobby
WorkingDirectory=/home/dobby/.openclaw/workspace/projects/dobby-hooks
EnvironmentFile=/etc/dobby-hooks/dobby-hooks.env
ExecStart=/home/dobby/.bun/bin/bun run src/index.ts
Restart=always
RestartSec=5
TimeoutStopSec=20
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=read-only
ReadWritePaths=/home/dobby/.openclaw/workspace/projects/dobby-hooks /home/dobby/.openclaw/identity /home/dobby/.openclaw/agents/merger
StateDirectory=dobby-hooks
LogsDirectory=dobby-hooks
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
```

### Sandbox settings — every line matters

- `User=dobby` — the dobby-owned openclaw install is the only one this service can meaningfully use. Running as root would invoke root's dead openclaw install.
- `ProtectHome=read-only` — /home is read-only with write exceptions in `ReadWritePaths`. This is what stops arbitrary process from writing to `/home/dobby/.openclaw/` outside the explicit allowlist.
- `ReadWritePaths=` — three entries, all load-bearing:
  - `/home/dobby/.openclaw/workspace/projects/dobby-hooks` — the service's own state (DB, .env in dev, data/).
  - `/home/dobby/.openclaw/identity` — the openclaw CLI rotates `device-auth.json` during gateway handshake. Missing this → EROFS → silent fallback to embedded runner. [Gotcha B1 in the 2026-04-23 post-mortem.]
  - `/home/dobby/.openclaw/agents/merger` — the embedded runner writes session state here.
- `ProtectSystem=strict` — /usr, /etc, /boot read-only. dobby-hooks doesn't need to write outside /home.
- `PrivateTmp=true` — private /tmp per unit. The openclaw CLI uses /tmp for transient scratch; PrivateTmp means cleanup is automatic on stop.
- `NoNewPrivileges=true` — no setuid escapes. Dobby is in the `sudo` and `docker` groups; this stops accidental elevation.
- `Restart=always` + `RestartSec=5` — bounded recovery on crash. The startup stale-running sweep (`resetStaleRunningDispatches` in `db.ts`) handles orphaned rows left by a crash-restart.

### NOT a requirement (and why)

- `ReadWritePaths` does NOT include `/home/dobby/.config/gh` — `gh` only reads its auth config. Token rotation is a manual `gh auth login` process, not triggered by `gh pr view` calls. If we ever start using `gh` for write operations (auth refresh), this must be revisited.
- `ReadWritePaths` does NOT need `/home/dobby/.openclaw/agents/merger-fallback` yet — we verified that `ProtectHome=read-only` doesn't block the openclaw CLI's gateway connect for the fallback agent either (same auth token path as merger). If the fallback agent ever writes distinct state, add it.

## Environment variables

Full list, defaults in `src/config.ts::loadMergerConfig`.

### Core service
| Var | Default | Meaning |
|---|---|---|
| `HOST` | `127.0.0.1` | HTTP bind address — always loopback |
| `PORT` | `8787` | HTTP port |
| `DB_PATH` | `data/dobby-hooks.sqlite` | Relative to WorkingDirectory |
| `LOG_LEVEL` | `info` | `debug | info | warn | error` |
| `PENDING_EVENTS_DEFAULT_LIMIT` | `25` | For `/internal/events/pending` |

### GitHub
| Var | Default | Meaning |
|---|---|---|
| `GITHUB_WEBHOOK_SECRET` | (required) | HMAC-SHA256 shared secret with GitHub. 64-char random. |
| `GITHUB_TOKEN` | — | PAT used by the poller (and available to `gh` via env fallback). |
| `GITHUB_USERNAME` | — | Account name for user-events polling |
| `GITHUB_WEBHOOK_PATH` | `/webhooks/github` | Public-facing path |
| `GITHUB_ENABLE_POLLING` | `true` | Toggle background polling loop |
| `GITHUB_WATCHED_REPOS` | (empty) | CSV of `owner/repo` to poll commits for |
| `GITHUB_POLL_INTERVAL_SECONDS` | `300` | Polling cadence |

### Merger dispatcher
| Var | Default | Meaning |
|---|---|---|
| `MERGER_ENABLED` | `false` | Master switch. False = dispatcher is idle. |
| `MERGER_TOURAN_REPO` | `''` | Required when enabled. `owner/repo` of the target. |
| `MERGER_BASE_BRANCH` | `main` | Only PRs targeting this branch are dispatched |
| `MERGER_BRANCH_PATTERN` | `^audit/.+-[0-9]{4}-[0-9]{2}-[0-9]{2}$` | Regex for eligible head branches. **Use `[0-9]` not `\d` — systemd eats backslashes.** |
| `MERGER_AGENT_ID` | `merger` | Primary agent id in `agents.list[]` |
| `MERGER_AGENT_ID_FALLBACK` | `merger-fallback` | Fallback agent id |
| `MERGER_THINKING` | `medium` | Thinking level passed to `openclaw agent --thinking` |
| `MERGER_AGENT_TIMEOUT_SECONDS` | `300` | Passed to `openclaw agent --timeout` (server-side turn budget) |
| `MERGER_PROCESS_TIMEOUT_SECONDS` | `360` | Bun.spawn process timeout — must be > agent timeout |
| `MERGER_POLL_INTERVAL_SECONDS` | `15` | How often the dispatcher's poll tick runs |
| `MERGER_POLL_BATCH_LIMIT` | `10` | Max eligible events per tick |
| `MERGER_STAGE_C_RETRY_COUNT` | `3` | GH cross-check attempts |
| `MERGER_STAGE_C_RETRY_BACKOFF_MS` | `30000` | Initial backoff (doubled per attempt) |
| `MERGER_SWEEP_INTERVAL_SECONDS` | `3600` | Hourly sweep cadence |
| `MERGER_SWEEP_MAX_RETRIES` | `5` | Cap per row before stranding |
| `MERGER_SWEEP_BATCH_LIMIT` | `10` | Max sweep candidates per tick |
| `OPENCLAW_BIN` | `/home/dobby/.nvm/versions/node/v25.9.0/bin/openclaw` | Absolute path to openclaw CLI |
| `GH_BIN` | `/usr/bin/gh` | Absolute path to gh CLI |
| `MERGER_SESSIONS_DIR` | `/home/dobby/.openclaw/agents/merger/sessions` | Where Stage B looks for session jsonl files |

## Spawned openclaw CLI child

Per `invokeOnce` in `merger.ts`, the dispatcher spawns:

```
$OPENCLAW_BIN agent \
  --agent <merger|merger-fallback> \
  --session-id <agentId>-<repoSlug>-<pr>-<sha12> \
  --message "#<PR>" \
  --json \
  --thinking <level> \
  --timeout <agentTimeoutSeconds>
```

with env (controlled, NOT inherited from parent except for `LANG`):

```
PATH              = <dirname(openclawBin)>:/usr/bin:/bin
HOME              = /home/dobby
USER              = dobby
LOGNAME           = dobby
SHELL             = /bin/bash
LANG              = <inherited>
TMPDIR            = /tmp
XDG_RUNTIME_DIR   = /run/user/1004
```

Each env var is there for a reason:
- `PATH` — the openclaw CLI is `#!/usr/bin/env node`. Without `node` on PATH: `env: 'node': No such file or directory`.
- `HOME` — the CLI reads `~/.openclaw/openclaw.json` and `~/.openclaw/identity/device-auth.json`. Wrong HOME = wrong install.
- `USER` / `LOGNAME` — the CLI logs agent activity with user attribution.
- `XDG_RUNTIME_DIR` — some plugins inspect this even though the gateway path is TCP. Include defensively.

**Why not inherit parent's env?** The systemd unit inherits almost nothing (by design). Inheriting `process.env` wholesale would pass secrets we don't need (e.g., `GITHUB_WEBHOOK_SECRET`). Explicit allowlist is the principle.

### `--session-id` semantics

Is a session KEY (used for routing) not a filesystem path. The actual jsonl file under `sessionsDir` is named by the runtime-internal UUID, not our computed key. To find the file for a specific invocation, parse `result.meta.agentMeta.sessionId` out of the CLI stdout JSON. [Gotcha A3 in the post-mortem.]

### Timeout handling

`Bun.spawn({timeout: ms})` — when the timeout fires, Bun kills the child and `proc.exited` rejects. Our code catches that and sets `timedOut=true`. Subsequent status computation: if corroborated verdict was still resolved (e.g., from session jsonl or GitHub cross-check), we keep `status='succeeded'`; otherwise `status='timeout'`.

## Openclaw gateway dependency

- **Location**: dobby's user-systemd unit at `~/.config/systemd/user/openclaw-gateway.service`.
- **Listen**: `ws://127.0.0.1:18789` (loopback only).
- **Config**: `/home/dobby/.openclaw/openclaw.json`.
- **Restart** (from root): see `/opt/openclaw/CLAUDE.md` or `feedback_openclaw_gateway_restart.md` in memory. Short version:
  ```
  sudo -u dobby env \
    PATH=/home/dobby/.nvm/versions/node/v25.9.0/bin:/usr/bin:/bin \
    XDG_RUNTIME_DIR=/run/user/$(id -u dobby) \
    DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$(id -u dobby)/bus \
    /home/dobby/.nvm/versions/node/v25.9.0/bin/openclaw gateway restart
  ```

### Embedded fallback quirk

When the openclaw CLI is spawned by `Bun.spawn` from this service, it currently falls back to `runner: embedded` — ignoring the gateway even though the gateway is reachable from an equivalent `systemd-run` sandbox. Correctness is identical; RAM ~1 GB / wall time ~90s per invocation instead of the gateway's near-zero. Root cause unidentified. Known caveat, not blocking.

## `gh` CLI dependency

Stage C cross-checks and the merger agent itself both shell out to `gh`. Auth lives at `/home/dobby/.config/gh/hosts.yml` (under `ProtectHome=read-only`, readable, not writable — and we don't need writes for read operations). The auth user is `Alirezajalilii`; merger-authored comments appear as that user on PRs.

**Scopes required:** `repo`, `read:org`. Current token has `admin:public_key, gist, read:org, repo` — sufficient.

## Nginx + Cloudflare (front door)

- **Cloudflare** terminates the public TLS for `dobby-hooks.alirezajalili.ir`, proxies to origin.
- **nginx** on origin: `deploy/nginx/dobby-hooks.ramzbank.com.conf`. Matches `location = /webhooks/github` only and proxies `POST` to `127.0.0.1:8787`. Other paths return 404 at the nginx layer.
- TLS cert via Certbot (webroot mode).
- **Pending**: Cloudflare edge rules sometimes challenge POSTs to the webhook path before origin. Listed in `TASKS.md`.
