# Architecture

## Overview
`dobby-hooks` is a modular event-ingestion service designed for safe internet exposure through nginx while keeping the application itself bound to `127.0.0.1`.

## Components
- **Bun HTTP service**: receives GitHub webhooks and exposes local-only operational endpoints.
- **GitHub webhook module**: validates `X-Hub-Signature-256`, stores raw deliveries, normalizes supported events, and persists them.
- **GitHub polling module**: fills the gap for repositories where webhooks cannot be installed.
- **SQLite store**: keeps raw deliveries, normalized events, and poller cursors.
- **nginx reverse proxy**: exposes only the webhook endpoint publicly.
- **systemd unit**: runs the service as a long-lived process.

## Public Surface
Public nginx route:
- `POST /webhooks/github`

Local application routes on `127.0.0.1:8787`:
- `GET /healthz`
- `GET /internal/events/pending`

The nginx config intentionally does not proxy the internal bridge endpoint.

## Event Flow
1. GitHub sends a webhook to nginx.
2. nginx forwards only the webhook path to `127.0.0.1:8787`.
3. The app verifies the webhook signature.
4. The raw delivery is stored.
5. The payload is normalized into one or more internal events.
6. Normalized events remain pending until consumed by a downstream bridge or script.

## Hybrid Model for External Repositories
GitHub webhooks cannot be installed on repositories the user does not control. The implemented complementary path is:
- **Notifications API polling** for threads involving the authenticated account.
- **Public user events polling** for public activity emitted by the authenticated username.
- **Selected repo commit polling** for repositories explicitly listed in `GITHUB_WATCHED_REPOS`.

This is the standard practical compromise. It improves coverage, but it does not create omniscient visibility into all third-party repository activity.
