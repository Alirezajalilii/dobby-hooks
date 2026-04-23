import { randomUUID } from 'node:crypto'
import { NormalizedEvent } from '../../types'

function visibilityFromRepo(repo?: { private?: boolean } | null): NormalizedEvent['visibility'] {
  if (!repo) return 'unknown'
  return repo.private ? 'private' : 'public'
}

function eventTime(...values: Array<string | undefined>): string {
  for (const value of values) {
    if (value) return value
  }
  return new Date().toISOString()
}

function buildEvent(base: Omit<NormalizedEvent, 'id'>): NormalizedEvent {
  return { id: randomUUID(), ...base }
}

export function normalizeGitHubWebhookEvent(params: {
  eventName: string
  deliveryId: string
  payload: any
  receivedAt: string
}): NormalizedEvent[] {
  const { eventName, deliveryId, payload, receivedAt } = params
  const repoFullName = payload.repository?.full_name ?? null
  const visibility = visibilityFromRepo(payload.repository)

  switch (eventName) {
    case 'push':
      return [
        buildEvent({
          provider: 'github',
          source: 'webhook',
          eventKey: `github:webhook:${deliveryId}`,
          type: 'github.push',
          actorLogin: payload.pusher?.name ?? payload.sender?.login ?? null,
          repoFullName,
          subjectTitle: payload.head_commit?.message ?? `Push to ${payload.ref ?? 'unknown ref'}`,
          subjectUrl: payload.compare ?? payload.head_commit?.url ?? null,
          visibility,
          occurredAt: eventTime(payload.head_commit?.timestamp, payload.repository?.updated_at, receivedAt),
          rawDeliveryId: deliveryId,
          payload: {
            ref: payload.ref,
            before: payload.before,
            after: payload.after,
            compare: payload.compare,
            commits: payload.commits ?? [],
            headCommit: payload.head_commit ?? null,
          },
        }),
      ]

    case 'issues':
      return [
        buildEvent({
          provider: 'github',
          source: 'webhook',
          eventKey: `github:webhook:${deliveryId}`,
          type: `github.issue.${payload.action ?? 'unknown'}`,
          actorLogin: payload.sender?.login ?? null,
          repoFullName,
          subjectTitle: payload.issue?.title ?? null,
          subjectUrl: payload.issue?.html_url ?? null,
          visibility,
          occurredAt: eventTime(payload.issue?.updated_at, payload.issue?.created_at, receivedAt),
          rawDeliveryId: deliveryId,
          payload: {
            action: payload.action,
            number: payload.issue?.number,
            state: payload.issue?.state,
            labels: payload.issue?.labels ?? [],
          },
        }),
      ]

    case 'issue_comment':
      return [
        buildEvent({
          provider: 'github',
          source: 'webhook',
          eventKey: `github:webhook:${deliveryId}`,
          type: `github.issue_comment.${payload.action ?? 'unknown'}`,
          actorLogin: payload.sender?.login ?? null,
          repoFullName,
          subjectTitle: payload.issue?.title ?? null,
          subjectUrl: payload.comment?.html_url ?? payload.issue?.html_url ?? null,
          visibility,
          occurredAt: eventTime(payload.comment?.updated_at, payload.comment?.created_at, receivedAt),
          rawDeliveryId: deliveryId,
          payload: {
            action: payload.action,
            issueNumber: payload.issue?.number,
            commentId: payload.comment?.id,
            commentBody: payload.comment?.body ?? null,
          },
        }),
      ]

    case 'pull_request':
      return [
        buildEvent({
          provider: 'github',
          source: 'webhook',
          eventKey: `github:webhook:${deliveryId}`,
          type: `github.pull_request.${payload.action ?? 'unknown'}`,
          actorLogin: payload.sender?.login ?? null,
          repoFullName,
          subjectTitle: payload.pull_request?.title ?? null,
          subjectUrl: payload.pull_request?.html_url ?? null,
          visibility,
          occurredAt: eventTime(payload.pull_request?.updated_at, payload.pull_request?.created_at, receivedAt),
          rawDeliveryId: deliveryId,
          payload: {
            action: payload.action,
            number: payload.pull_request?.number,
            state: payload.pull_request?.state,
            merged: payload.pull_request?.merged ?? false,
            draft: payload.pull_request?.draft ?? false,
            headRef: payload.pull_request?.head?.ref ?? null,
            headSha: payload.pull_request?.head?.sha ?? null,
            baseRef: payload.pull_request?.base?.ref ?? null,
          },
        }),
      ]

    case 'pull_request_review':
    case 'pull_request_review_comment':
    case 'commit_comment':
    case 'discussion':
    case 'discussion_comment':
    case 'create':
    case 'delete':
      return [
        buildEvent({
          provider: 'github',
          source: 'webhook',
          eventKey: `github:webhook:${deliveryId}`,
          type: `github.${eventName}.${payload.action ?? 'event'}`,
          actorLogin: payload.sender?.login ?? payload.comment?.user?.login ?? null,
          repoFullName,
          subjectTitle:
            payload.pull_request?.title ??
            payload.discussion?.title ??
            payload.comment?.body?.slice(0, 120) ??
            payload.ref ??
            eventName,
          subjectUrl:
            payload.comment?.html_url ??
            payload.pull_request?.html_url ??
            payload.discussion?.html_url ??
            payload.repository?.html_url ??
            null,
          visibility,
          occurredAt: eventTime(
            payload.comment?.updated_at,
            payload.comment?.created_at,
            payload.pull_request?.updated_at,
            payload.discussion?.updated_at,
            receivedAt,
          ),
          rawDeliveryId: deliveryId,
          payload,
        }),
      ]

    default:
      return [
        buildEvent({
          provider: 'github',
          source: 'webhook',
          eventKey: `github:webhook:${deliveryId}`,
          type: `github.${eventName}`,
          actorLogin: payload.sender?.login ?? null,
          repoFullName,
          subjectTitle: payload.repository?.full_name ?? eventName,
          subjectUrl: payload.repository?.html_url ?? null,
          visibility,
          occurredAt: receivedAt,
          rawDeliveryId: deliveryId,
          payload,
        }),
      ]
  }
}

export function normalizeGitHubNotification(thread: any): NormalizedEvent {
  return buildEvent({
    provider: 'github',
    source: 'notifications',
    eventKey: `github:notification:${thread.id}`,
    type: `github.notification.${String(thread.subject?.type ?? 'unknown').toLowerCase()}`,
    actorLogin: null,
    repoFullName: thread.repository?.full_name ?? null,
    subjectTitle: thread.subject?.title ?? null,
    subjectUrl: thread.subject?.url ?? thread.subject?.latest_comment_url ?? null,
    visibility: thread.repository?.private ? 'private' : 'unknown',
    occurredAt: eventTime(thread.updated_at),
    rawDeliveryId: null,
    payload: thread,
  })
}

export function normalizeGitHubUserEvent(event: any): NormalizedEvent {
  return buildEvent({
    provider: 'github',
    source: 'user-events',
    eventKey: `github:user-event:${event.id}`,
    type: `github.user_event.${String(event.type ?? 'unknown').toLowerCase()}`,
    actorLogin: event.actor?.login ?? null,
    repoFullName: event.repo?.name ?? null,
    subjectTitle: event.payload?.commits?.[0]?.message ?? event.type ?? null,
    subjectUrl: event.repo?.url ?? null,
    visibility: 'public',
    occurredAt: eventTime(event.created_at),
    rawDeliveryId: null,
    payload: event,
  })
}

export function normalizeGitHubRepoCommit(repoFullName: string, commit: any): NormalizedEvent {
  return buildEvent({
    provider: 'github',
    source: 'repo-commits',
    eventKey: `github:repo-commit:${repoFullName}:${commit.sha}`,
    type: 'github.repo_commit',
    actorLogin: commit.author?.login ?? commit.commit?.author?.name ?? null,
    repoFullName,
    subjectTitle: commit.commit?.message ?? null,
    subjectUrl: commit.html_url ?? null,
    visibility: 'unknown',
    occurredAt: eventTime(commit.commit?.author?.date),
    rawDeliveryId: null,
    payload: commit,
  })
}
