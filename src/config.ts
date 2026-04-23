import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { AppConfig, MergerConfig, ThinkingLevel } from './types'

function requireEnv(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`)
  }
  return value
}

function optionalEnv(name: string): string | null {
  const value = process.env[name]?.trim()
  return value ? value : null
}

function parseCsv(value: string | null): string[] {
  if (!value) return []
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

function parseBool(value: string | null | undefined, fallback: boolean): boolean {
  if (value == null) return fallback
  return value.trim().toLowerCase() === 'true'
}

function parseThinking(value: string | null | undefined, fallback: ThinkingLevel): ThinkingLevel {
  const allowed: ThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh']
  if (!value) return fallback
  const v = value.trim().toLowerCase() as ThinkingLevel
  return allowed.includes(v) ? v : fallback
}

function loadMergerConfig(): MergerConfig {
  const enabled = parseBool(process.env.MERGER_ENABLED, false)
  const touranRepo = process.env.MERGER_TOURAN_REPO?.trim() || ''
  const branchPatternSrc =
    process.env.MERGER_BRANCH_PATTERN?.trim() || '^audit/.+-[0-9]{4}-[0-9]{2}-[0-9]{2}$'
  const baseBranch = process.env.MERGER_BASE_BRANCH?.trim() || 'main'
  const agentId = process.env.MERGER_AGENT_ID?.trim() || 'merger'
  const agentIdFallback = process.env.MERGER_AGENT_ID_FALLBACK?.trim() || 'merger-fallback'
  const openclawBin =
    process.env.OPENCLAW_BIN?.trim() || '/home/dobby/.nvm/versions/node/v25.9.0/bin/openclaw'
  const ghBin = process.env.GH_BIN?.trim() || '/usr/bin/gh'
  const sessionsDir =
    process.env.MERGER_SESSIONS_DIR?.trim() || '/home/dobby/.openclaw/agents/merger/sessions'
  const thinkingLevel = parseThinking(process.env.MERGER_THINKING, 'medium')
  const agentTimeoutSeconds = Number(process.env.MERGER_AGENT_TIMEOUT_SECONDS || 300)
  const processTimeoutSeconds = Number(process.env.MERGER_PROCESS_TIMEOUT_SECONDS || 360)
  const pollIntervalSeconds = Number(process.env.MERGER_POLL_INTERVAL_SECONDS || 15)
  const pollBatchLimit = Number(process.env.MERGER_POLL_BATCH_LIMIT || 10)
  const stageCRetryCount = Number(process.env.MERGER_STAGE_C_RETRY_COUNT || 3)
  const stageCRetryBackoffMs = Number(process.env.MERGER_STAGE_C_RETRY_BACKOFF_MS || 30_000)
  const sweepIntervalSeconds = Number(process.env.MERGER_SWEEP_INTERVAL_SECONDS || 3600)
  const sweepMaxRetries = Number(process.env.MERGER_SWEEP_MAX_RETRIES || 5)
  const sweepBatchLimit = Number(process.env.MERGER_SWEEP_BATCH_LIMIT || 10)

  if (enabled && !touranRepo) {
    throw new Error('MERGER_ENABLED=true requires MERGER_TOURAN_REPO (e.g., owner/repo)')
  }

  return {
    enabled,
    touranRepo,
    branchPattern: new RegExp(branchPatternSrc),
    baseBranch,
    agentId,
    agentIdFallback,
    openclawBin,
    ghBin,
    sessionsDir,
    thinkingLevel,
    agentTimeoutSeconds,
    processTimeoutSeconds,
    pollIntervalSeconds,
    pollBatchLimit,
    stageCRetryCount,
    stageCRetryBackoffMs,
    sweepIntervalSeconds,
    sweepMaxRetries,
    sweepBatchLimit,
  }
}

export function loadConfig(): AppConfig {
  const databasePath = resolve(process.cwd(), process.env.DB_PATH?.trim() || 'data/dobby-hooks.sqlite')
  mkdirSync(dirname(databasePath), { recursive: true })

  return {
    app: {
      host: process.env.HOST?.trim() || '127.0.0.1',
      port: Number(process.env.PORT || 8787),
      databasePath,
      logLevel: (process.env.LOG_LEVEL?.trim() as AppConfig['app']['logLevel']) || 'info',
      pollIntervalSeconds: Number(process.env.GITHUB_POLL_INTERVAL_SECONDS || 300),
      pendingEventsDefaultLimit: Number(process.env.PENDING_EVENTS_DEFAULT_LIMIT || 25),
    },
    github: {
      webhookSecret: requireEnv('GITHUB_WEBHOOK_SECRET'),
      token: optionalEnv('GITHUB_TOKEN'),
      username: optionalEnv('GITHUB_USERNAME'),
      webhookPath: process.env.GITHUB_WEBHOOK_PATH?.trim() || '/webhooks/github',
      enablePolling: (process.env.GITHUB_ENABLE_POLLING || 'true').trim().toLowerCase() === 'true',
      watchedRepos: parseCsv(optionalEnv('GITHUB_WATCHED_REPOS')),
    },
    merger: loadMergerConfig(),
  }
}
