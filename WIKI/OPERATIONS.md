# Operations

## Environment
1. Copy `.env.example` to `.env`.
2. Generate a long random value for `GITHUB_WEBHOOK_SECRET`.
3. Set `GITHUB_TOKEN` to a GitHub token with the minimum scopes needed for notifications and repository reads.
4. Set `GITHUB_USERNAME` to the GitHub account that should be tracked.
5. Optionally set `GITHUB_WATCHED_REPOS` for external repositories where commit polling should run.

## Local Run
```bash
cd /root/.openclaw/workspace/projects/dobby-hooks
cp .env.example .env
bun run check
bun run start
```

## Read Pending Events
```bash
bun run events:pending
bun run events:pending --mark-dispatched
curl -s http://127.0.0.1:8787/internal/events/pending?limit=10
```

## systemd Pattern
- Unit template: `deploy/systemd/dobby-hooks.service`
- Expected environment file: `/etc/dobby-hooks/dobby-hooks.env`
- Working directory: `/root/.openclaw/workspace/projects/dobby-hooks`
- Production unit enabled with `systemctl enable --now dobby-hooks`
- Current production env keeps polling disabled until GitHub credentials are supplied

## nginx Pattern
- Nginx template: `deploy/nginx/dobby-hooks.ramzbank.com.conf`
- Publicly proxy only `POST /webhooks/github`
- Keep internal endpoints unproxied
- Site symlink: `/etc/nginx/sites-enabled/dobby-hooks.ramzbank.com`
- Temporary live config is HTTP-only until ACME succeeds. Direct origin checks to `91.98.144.141` work, but public validation through Cloudflare currently returns `523`.
- After DNS or Cloudflare origin routing is fixed, run certbot again and then restore the HTTPS server block.

## GitHub Configuration
For repositories the user controls:
1. Add webhook URL `https://dobby-hooks.ramzbank.com/webhooks/github`
2. Content type `application/json`
3. Secret matches `GITHUB_WEBHOOK_SECRET` from `/etc/dobby-hooks/dobby-hooks.env`
4. Select relevant events such as push, issues, issue_comment, pull_request, pull_request_review, pull_request_review_comment, commit_comment, discussion, and discussion_comment

For repositories the user does not control:
- No webhook installation is possible unless the repository owner installs one.
- Use the polling token flow instead.
- Polling remains disabled until `GITHUB_TOKEN` and `GITHUB_USERNAME` are populated.
