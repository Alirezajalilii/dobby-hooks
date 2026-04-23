import { describe, expect, test } from 'bun:test'
import { normalizeGitHubWebhookEvent } from './normalize'

describe('normalizeGitHubWebhookEvent', () => {
  test('normalizes pull_request payloads with head/base refs and head sha', () => {
    const events = normalizeGitHubWebhookEvent({
      eventName: 'pull_request',
      deliveryId: 'delivery-pr-1',
      receivedAt: '2026-04-23T00:00:00.000Z',
      payload: {
        action: 'opened',
        repository: { full_name: 'aj/repo', private: true, html_url: 'https://github.com/aj/repo' },
        sender: { login: 'aj' },
        pull_request: {
          number: 47,
          title: 'audit(payments): perf, security — 2026-04-23',
          state: 'open',
          merged: false,
          draft: false,
          html_url: 'https://github.com/aj/repo/pull/47',
          created_at: '2026-04-23T00:00:00.000Z',
          updated_at: '2026-04-23T00:00:01.000Z',
          head: { ref: 'audit/payments-2026-04-23', sha: 'deadbeefcafe' },
          base: { ref: 'main' },
        },
      },
    })

    expect(events).toHaveLength(1)
    const event = events[0]!
    expect(event.type).toBe('github.pull_request.opened')
    expect(event.payload.headRef).toBe('audit/payments-2026-04-23')
    expect(event.payload.headSha).toBe('deadbeefcafe')
    expect(event.payload.baseRef).toBe('main')
    expect(event.payload.number).toBe(47)
    expect(event.payload.draft).toBe(false)
    expect(event.payload.state).toBe('open')
  })

  test('normalizes push payloads', () => {
    const events = normalizeGitHubWebhookEvent({
      eventName: 'push',
      deliveryId: 'delivery-1',
      receivedAt: '2026-04-16T00:00:00.000Z',
      payload: {
        ref: 'refs/heads/main',
        repository: { full_name: 'aj/repo', private: true },
        pusher: { name: 'aj' },
        compare: 'https://github.com/aj/repo/compare/a...b',
        head_commit: {
          message: 'Ship it',
          timestamp: '2026-04-16T00:00:01.000Z',
          url: 'https://api.github.com/repos/aj/repo/commits/b',
        },
        commits: [{ id: 'b', message: 'Ship it' }],
      },
    })

    expect(events).toHaveLength(1)
    expect(events[0]?.type).toBe('github.push')
    expect(events[0]?.repoFullName).toBe('aj/repo')
    expect(events[0]?.visibility).toBe('private')
  })
})
