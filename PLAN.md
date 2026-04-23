# PLAN

## Goal
Build a production-oriented, modular webhook intake service for GitHub at `dobby-hooks.ramzbank.com`, with durable storage, signature verification, normalized event routing, and a complementary polling path for activity on repositories where direct webhooks cannot be installed.

## Scope
- Localhost-only Bun HTTP service
- GitHub webhook verification and normalization
- SQLite-backed durable event storage
- Hybrid polling for external-repository activity relevant to the user
- Nginx reverse proxy configuration
- systemd service unit and environment file pattern
- Operations and setup documentation

## Delivery Steps
1. Inspect host tooling and current reverse-proxy environment.
2. Scaffold the project with plan, task tracking, and wiki docs.
3. Implement the modular service and durable event store.
4. Add nginx and systemd deployment artifacts.
5. Run local validation checks and document remaining manual setup.
