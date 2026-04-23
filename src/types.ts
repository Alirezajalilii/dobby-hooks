export type ProviderName = 'github'
export type EventSource = 'webhook' | 'notifications' | 'user-events' | 'repo-commits'

export interface RawDeliveryRecord {
  id: string
  provider: ProviderName
  source: EventSource
  externalId: string | null
  eventName: string
  headersJson: string
  payloadJson: string
  receivedAt: string
  signatureValid: boolean
  processingStatus: 'accepted' | 'rejected' | 'error'
  errorMessage: string | null
}

export interface NormalizedEvent {
  id: string
  provider: ProviderName
  source: EventSource
  eventKey: string
  type: string
  actorLogin: string | null
  repoFullName: string | null
  subjectTitle: string | null
  subjectUrl: string | null
  visibility: 'private' | 'public' | 'unknown'
  occurredAt: string
  rawDeliveryId: string | null
  payload: Record<string, unknown>
}

export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh'

export interface MergerConfig {
  enabled: boolean
  touranRepo: string
  branchPattern: RegExp
  baseBranch: string
  agentId: string
  agentIdFallback: string
  openclawBin: string
  ghBin: string
  sessionsDir: string
  thinkingLevel: ThinkingLevel
  agentTimeoutSeconds: number
  processTimeoutSeconds: number
  pollIntervalSeconds: number
  pollBatchLimit: number
  stageCRetryCount: number
  stageCRetryBackoffMs: number
  sweepIntervalSeconds: number
  sweepMaxRetries: number
  sweepBatchLimit: number
}

export interface AppConfig {
  app: {
    host: string
    port: number
    databasePath: string
    logLevel: 'debug' | 'info' | 'warn' | 'error'
    pollIntervalSeconds: number
    pendingEventsDefaultLimit: number
  }
  github: {
    webhookSecret: string
    token: string | null
    username: string | null
    webhookPath: string
    enablePolling: boolean
    watchedRepos: string[]
  }
  merger: MergerConfig
}

export type MergerVerdict = 'MERGED' | 'REJECTED' | 'BLOCKED' | 'NO_ACTION' | 'UNKNOWN'

export type MergerResolvedFrom = 'stdout' | 'session-jsonl' | 'github-verify' | 'unresolved'

export interface MergerDispatchRecord {
  id: number
  normalizedEventId: string
  repoFullName: string
  prNumber: number
  headSha: string
  attemptedAt: string
  completedAt: string | null
  status: 'running' | 'succeeded' | 'failed' | 'timeout'
  exitCode: number | null
  stdout: string | null
  stderr: string | null
  verdict: MergerVerdict | null
  failingGate: number | null
  mergerCommentId: string | null
  mergerCommentUrl: string | null
  mergeCommitSha: string | null
  resolvedFrom: MergerResolvedFrom | null
  resolutionNote: string | null
}
