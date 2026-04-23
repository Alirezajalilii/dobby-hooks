# Decisions

## Stack Choice
- **Bun + TypeScript** was selected because Bun is already installed on the host and provides a built-in SQLite driver (`bun:sqlite`) with no extra dependency bootstrap.

## Persistence
- **SQLite** is used for durability and simplicity. It is sufficient for webhook volume at this stage and easy to back up.

## Security Posture
- The service binds to `127.0.0.1` only.
- nginx is expected to expose only the webhook route publicly.
- GitHub webhook verification is mandatory.
- Secrets are read from environment variables.
- No public admin endpoint is exposed.

## External Repository Coverage
- Webhooks are used where repository control exists.
- Polling is used where webhooks cannot be installed.
- Notifications API plus repo-specific commit polling is more honest and reliable than pretending GitHub offers universal third-party webhooks.

## Notification Delivery
- Direct Telegram push was not hard-wired because no stable documented bridge contract was available in this task context.
- Instead, pending normalized events are persisted durably and exposed through a localhost-only bridge endpoint plus a CLI helper.
