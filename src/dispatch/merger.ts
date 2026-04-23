import { dirname } from 'node:path'
import { userInfo } from 'node:os'
import { DobbyHooksDatabase } from '../core/db'
import { Logger } from '../core/logger'
import {
  MergerConfig,
  MergerDispatchRecord,
  MergerResolvedFrom,
  MergerVerdict,
} from '../types'
import {
  ResolvedOutcome,
  resolveOutcome,
  verifyWithGitHubOnly,
} from './resolve'

const ALLOWED_PR_ACTIONS = new Set(['opened', 'reopened', 'synchronize', 'ready_for_review'])

type CandidatePayload = {
  action?: string
  number?: number
  state?: string
  merged?: boolean
  draft?: boolean
  headRef?: string | null
  headSha?: string | null
  baseRef?: string | null
}

type CandidateEvent = {
  id: string
  type: string
  repo_full_name: string
  payload: CandidatePayload
}

type EligibilityOk = { eligible: true; prNumber: number; headSha: string }
type EligibilityReject = { eligible: false; reason: string }
type Eligibility = EligibilityOk | EligibilityReject

export function evaluateEligibility(event: CandidateEvent, config: MergerConfig): Eligibility {
  const payload = event.payload ?? {}
  if (!payload.action || !ALLOWED_PR_ACTIONS.has(payload.action)) {
    return { eligible: false, reason: `action not eligible: ${payload.action ?? 'missing'}` }
  }
  if (payload.state !== 'open') {
    return { eligible: false, reason: `state not open: ${payload.state ?? 'missing'}` }
  }
  if (payload.merged === true) return { eligible: false, reason: 'PR already merged' }
  if (payload.draft === true) return { eligible: false, reason: 'PR is draft' }
  if (payload.baseRef !== config.baseBranch) {
    return { eligible: false, reason: `base branch not ${config.baseBranch}: ${payload.baseRef ?? 'missing'}` }
  }
  if (typeof payload.headRef !== 'string' || !config.branchPattern.test(payload.headRef)) {
    return { eligible: false, reason: `head branch does not match audit pattern: ${payload.headRef ?? 'missing'}` }
  }
  if (typeof payload.number !== 'number' || !Number.isFinite(payload.number)) {
    return { eligible: false, reason: 'missing PR number' }
  }
  if (typeof payload.headSha !== 'string' || payload.headSha.length === 0) {
    return { eligible: false, reason: 'missing head SHA' }
  }
  return { eligible: true, prNumber: payload.number, headSha: payload.headSha }
}

/**
 * Append-only event log for `resolution_note`. One ISO-timestamped line per
 * event. Preserves prior audit log across sweep retries by seeding from an
 * existing note. Builder is kept private to this module.
 */
class ResolutionLog {
  private lines: string[]
  constructor(existing: string | null | undefined = null) {
    this.lines = existing && existing.length > 0 ? existing.split('\n') : []
  }
  event(name: string, fields: Record<string, string | number | null | undefined> = {}) {
    const parts = [`[${new Date().toISOString()}]`, name]
    for (const [k, v] of Object.entries(fields)) {
      if (v === null || v === undefined) continue
      parts.push(`${k}=${String(v)}`)
    }
    this.lines.push(parts.join(' '))
  }
  note(text: string) {
    this.lines.push(`[${new Date().toISOString()}] ${text}`)
  }
  build(): string {
    return this.lines.join('\n')
  }
}

/**
 * Markers in stdout/stderr that mean "the primary model service failed" and
 * we should escalate to the fallback model rather than just giving up.
 */
function modelServiceFailureDetected(stdout: string, stderr: string): string | null {
  const haystack = `${stdout}\n${stderr}`
  const patterns: Array<[RegExp, string]> = [
    [/Agent couldn'?t generate a response/i, 'agent-gave-up'],
    [/\b503\b[^0-9]/, '503'],
    [/\b502\b[^0-9]/, '502'],
    [/\b504\b[^0-9]/, '504'],
    [/Service (Temporarily )?Unavailable/i, 'service-unavailable'],
    [/request timed out/i, 'timeout'],
    [/ECONNRESET|ETIMEDOUT|ENOTFOUND/, 'network'],
  ]
  for (const [re, tag] of patterns) {
    if (re.test(haystack)) return tag
  }
  return null
}

export class MergerDispatcher {
  private pollTimer: ReturnType<typeof setTimeout> | null = null
  private sweepTimer: ReturnType<typeof setTimeout> | null = null
  private running = false
  private stopped = false
  private readonly env: Record<string, string>

  constructor(
    private readonly config: MergerConfig,
    private readonly db: DobbyHooksDatabase,
    private readonly logger: Logger,
  ) {
    const nodeBinDir = dirname(config.openclawBin)
    const user = userInfo()
    this.env = {
      PATH: `${nodeBinDir}:/usr/bin:/bin`,
      HOME: user.homedir || '/home/dobby',
      USER: user.username || 'dobby',
      LOGNAME: user.username || 'dobby',
      SHELL: user.shell || '/bin/bash',
      LANG: process.env.LANG ?? 'C.UTF-8',
      TMPDIR: '/tmp',
      XDG_RUNTIME_DIR: `/run/user/${user.uid}`,
    }
  }

  start() {
    if (!this.config.enabled) {
      this.logger.info('Merger dispatcher disabled')
      return
    }
    this.stopped = false
    const resetCount = this.db.resetStaleRunningDispatches(
      '; reset from stale "running" on dispatcher startup (prior process likely crashed or restarted mid-invocation)',
    )
    if (resetCount > 0) {
      this.logger.warn('Reset stale running merger dispatches on startup', { resetCount })
    }
    this.logger.info('Merger dispatcher started', {
      touranRepo: this.config.touranRepo,
      baseBranch: this.config.baseBranch,
      branchPattern: this.config.branchPattern.source,
      agentId: this.config.agentId,
      agentIdFallback: this.config.agentIdFallback,
      pollIntervalSeconds: this.config.pollIntervalSeconds,
      sweepIntervalSeconds: this.config.sweepIntervalSeconds,
      sweepMaxRetries: this.config.sweepMaxRetries,
      stageCRetryCount: this.config.stageCRetryCount,
    })
    this.schedulePoll(0)
    this.scheduleSweep(this.config.sweepIntervalSeconds * 1000)
  }

  stop() {
    this.stopped = true
    if (this.pollTimer) {
      clearTimeout(this.pollTimer)
      this.pollTimer = null
    }
    if (this.sweepTimer) {
      clearTimeout(this.sweepTimer)
      this.sweepTimer = null
    }
  }

  private schedulePoll(delayMs: number) {
    if (this.stopped) return
    this.pollTimer = setTimeout(() => void this.pollTick(), delayMs)
  }

  private scheduleSweep(delayMs: number) {
    if (this.stopped) return
    this.sweepTimer = setTimeout(() => void this.sweepTick(), delayMs)
  }

  private async withLock(task: () => Promise<void>) {
    // Poll + sweep share one lock; neither runs when the other is in flight.
    while (this.running && !this.stopped) {
      await new Promise((r) => setTimeout(r, 250))
    }
    if (this.stopped) return
    this.running = true
    try {
      await task()
    } finally {
      this.running = false
    }
  }

  private async pollTick() {
    await this.withLock(async () => {
      try {
        const events = this.db.listPullRequestEventsForRepo(
          this.config.touranRepo,
          this.config.pollBatchLimit,
        ) as CandidateEvent[]

        for (const event of events) {
          const verdict = evaluateEligibility(event, this.config)
          if (!verdict.eligible) {
            this.logger.debug('Skipping PR event', { eventId: event.id, reason: verdict.reason })
            continue
          }
          if (
            this.db.hasCorroboratedMergerDispatch(
              event.repo_full_name,
              verdict.prNumber,
              verdict.headSha,
            )
          ) {
            continue
          }
          const attemptId = this.db.openMergerDispatchAttempt({
            normalizedEventId: event.id,
            repoFullName: event.repo_full_name,
            prNumber: verdict.prNumber,
            headSha: verdict.headSha,
          })
          if (attemptId == null) continue

          await this.runDispatchCycle({
            attemptId,
            repoFullName: event.repo_full_name,
            prNumber: verdict.prNumber,
            headSha: verdict.headSha,
            prevNote: null,
            isSweepRetry: false,
          })
        }
      } catch (error) {
        this.logger.error('Merger dispatcher pollTick failed', { error: (error as Error).message })
      }
    })
    this.schedulePoll(this.config.pollIntervalSeconds * 1000)
  }

  private async sweepTick() {
    await this.withLock(async () => {
      try {
        const candidates = this.db.listSweepCandidates({
          maxRetries: this.config.sweepMaxRetries,
          limit: this.config.sweepBatchLimit,
        })
        if (candidates.length > 0) {
          this.logger.info('Merger sweep starting', {
            candidateCount: candidates.length,
            sweepMaxRetries: this.config.sweepMaxRetries,
          })
        }
        for (const cand of candidates) {
          await this.sweepOne(cand.id)
        }
      } catch (error) {
        this.logger.error('Merger dispatcher sweepTick failed', { error: (error as Error).message })
      }
    })
    this.scheduleSweep(this.config.sweepIntervalSeconds * 1000)
  }

  /**
   * Process one sweep candidate:
   *  1. Increment sweep_retry_count (bounded attempt)
   *  2. Stage-C pre-check against GitHub (cheap, no model call). If that
   *     corroborates a verdict NOW (e.g., the primary run's comment is
   *     visible on GitHub but we missed it at resolve time), update the row
   *     and stop — prevents duplicate comments.
   *  3. Otherwise re-invoke merger (full primary→fallback cascade).
   */
  private async sweepOne(id: number) {
    const row = this.db.getMergerDispatchById(id)
    if (!row) return
    this.db.touchSweepAttempt(id)

    const log = new ResolutionLog(row.resolutionNote)
    log.event('sweep_start', {
      sweep_retry_count: row.sweepRetryCount + 1,
      max_retries: this.config.sweepMaxRetries,
      prior_verdict: row.verdict,
    })

    // Pre-check — just ask GitHub.
    const precheck = await verifyWithGitHubOnly({
      ghBin: this.config.ghBin,
      repoFullName: row.repoFullName,
      prNumber: row.prNumber,
      attemptedAt: row.attemptedAt,
      headSha: row.headSha,
      env: this.env,
      logger: this.logger,
      retryCount: this.config.stageCRetryCount,
      backoffMs: this.config.stageCRetryBackoffMs,
    })
    for (const a of precheck.attempts) {
      log.event('sweep_stage_c_attempt', { n: a.attempt, kind: a.kind, msg: a.message.slice(0, 120) })
    }

    if (isCorroboratedVerdict(precheck.outcome.verdict)) {
      log.event('sweep_recovered_from_stage_c', {
        verdict: precheck.outcome.verdict,
        gate: precheck.outcome.failingGate,
        comment_url: precheck.outcome.mergerCommentUrl,
        merge_sha: precheck.outcome.mergeCommitSha,
      })
      this.finalizeRow({
        id,
        outcome: precheck.outcome,
        stdout: null,
        stderr: null,
        exitCode: null,
        status: 'succeeded',
        note: log.build(),
      })
      this.logger.info('Sweep recovered verdict from GitHub (no re-invoke)', {
        attemptId: id,
        prNumber: row.prNumber,
        verdict: precheck.outcome.verdict,
      })
      return
    }

    // No evidence on GitHub — re-invoke merger.
    log.event('sweep_reinvoke', { reason: 'no evidence on GitHub' })
    this.db.setDispatchRunning(id)
    await this.runDispatchCycle({
      attemptId: id,
      repoFullName: row.repoFullName,
      prNumber: row.prNumber,
      headSha: row.headSha,
      prevNote: log.build(),
      isSweepRetry: true,
    })
  }

  /**
   * One full dispatch cycle: primary invocation, check if model service failed,
   * optionally fallback to merger-fallback, finalize the row with cumulative
   * resolution log.
   */
  private async runDispatchCycle(params: {
    attemptId: number
    repoFullName: string
    prNumber: number
    headSha: string
    prevNote: string | null
    isSweepRetry: boolean
  }) {
    const log = new ResolutionLog(params.prevNote)
    log.event(params.isSweepRetry ? 'sweep_invoke_primary' : 'invoke_primary', {
      agent: this.config.agentId,
    })

    const primary = await this.invokeOnce({
      attemptId: params.attemptId,
      repoFullName: params.repoFullName,
      prNumber: params.prNumber,
      headSha: params.headSha,
      agentId: this.config.agentId,
    })

    log.event('primary_resolved', {
      verdict: primary.outcome.verdict,
      resolved_from: primary.outcome.resolvedFrom,
      gate: primary.outcome.failingGate,
      exit: primary.exitCode,
      timed_out: primary.timedOut,
    })
    if (primary.outcome.note) {
      log.note(`primary_note: ${primary.outcome.note}`)
    }
    if (primary.stageCAttempts) {
      for (const a of primary.stageCAttempts) {
        log.event('primary_stage_c_attempt', {
          n: a.attempt,
          kind: a.kind,
          msg: a.message.slice(0, 120),
        })
      }
    }

    if (isCorroboratedVerdict(primary.outcome.verdict)) {
      this.finalizeRow({
        id: params.attemptId,
        outcome: primary.outcome,
        stdout: primary.stdout,
        stderr: primary.stderr,
        exitCode: primary.exitCode,
        status: this.computeStatus(primary.outcome.verdict, primary.exitCode, primary.timedOut),
        note: log.build(),
      })
      return
    }

    // Non-corroborated. Check if a model-service failure happened; if so,
    // escalate to the fallback agent. Otherwise just record primary's outcome.
    const failureMarker = modelServiceFailureDetected(primary.stdout, primary.stderr)
    if (!failureMarker) {
      log.event('skip_fallback', { reason: 'no model-service failure markers detected' })
      this.finalizeRow({
        id: params.attemptId,
        outcome: primary.outcome,
        stdout: primary.stdout,
        stderr: primary.stderr,
        exitCode: primary.exitCode,
        status: this.computeStatus(primary.outcome.verdict, primary.exitCode, primary.timedOut),
        note: log.build(),
      })
      return
    }

    log.event('fallback_triggered', {
      marker: failureMarker,
      fallback_agent: this.config.agentIdFallback,
    })

    const fallback = await this.invokeOnce({
      attemptId: params.attemptId,
      repoFullName: params.repoFullName,
      prNumber: params.prNumber,
      headSha: params.headSha,
      agentId: this.config.agentIdFallback,
    })

    log.event('fallback_resolved', {
      verdict: fallback.outcome.verdict,
      resolved_from: fallback.outcome.resolvedFrom,
      gate: fallback.outcome.failingGate,
      exit: fallback.exitCode,
      timed_out: fallback.timedOut,
    })
    if (fallback.outcome.note) {
      log.note(`fallback_note: ${fallback.outcome.note}`)
    }
    if (fallback.stageCAttempts) {
      for (const a of fallback.stageCAttempts) {
        log.event('fallback_stage_c_attempt', {
          n: a.attempt,
          kind: a.kind,
          msg: a.message.slice(0, 120),
        })
      }
    }

    // Record whichever is stronger: if fallback corroborated, use it; else keep
    // primary's payload + fallback's verdict note. We persist the LAST stdout
    // (fallback's) for forensics since that's the most recent model attempt.
    const finalOutcome = isCorroboratedVerdict(fallback.outcome.verdict)
      ? fallback.outcome
      : fallback.outcome
    this.finalizeRow({
      id: params.attemptId,
      outcome: finalOutcome,
      stdout: fallback.stdout,
      stderr: fallback.stderr,
      exitCode: fallback.exitCode,
      status: this.computeStatus(finalOutcome.verdict, fallback.exitCode, fallback.timedOut),
      note: log.build(),
    })
  }

  private async invokeOnce(params: {
    attemptId: number
    repoFullName: string
    prNumber: number
    headSha: string
    agentId: string
  }): Promise<{
    outcome: ResolvedOutcome
    stdout: string
    stderr: string
    exitCode: number | null
    timedOut: boolean
    stageCAttempts: Array<{ attempt: number; kind: string; message: string }> | null
  }> {
    const { attemptId, repoFullName, prNumber, headSha, agentId } = params
    const sessionId = `${agentId}-${repoFullName.replace(/[^a-zA-Z0-9]+/g, '-')}-${prNumber}-${headSha.slice(0, 12)}`
    const args = [
      'agent',
      '--agent',
      agentId,
      '--session-id',
      sessionId,
      '--message',
      `#${prNumber}`,
      '--json',
      '--thinking',
      this.config.thinkingLevel,
      '--timeout',
      String(this.config.agentTimeoutSeconds),
    ]

    this.logger.info('Dispatching merger', {
      attemptId,
      repoFullName,
      prNumber,
      headSha,
      agentId,
    })

    const attemptedAt = new Date().toISOString()
    const proc = Bun.spawn([this.config.openclawBin, ...args], {
      env: this.env,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: this.config.processTimeoutSeconds * 1000,
    })

    let timedOut = false
    let exitCode: number | null = null
    try {
      exitCode = await proc.exited
    } catch (error) {
      timedOut = true
      try {
        proc.kill()
      } catch {
        /* ignore */
      }
      this.logger.error('Merger process crashed or timed out', {
        attemptId,
        agentId,
        prNumber,
        error: (error as Error).message,
      })
    }

    const stdout = await readStream(proc.stdout)
    const stderr = await readStream(proc.stderr)

    const resolved = await resolveOutcome({
      stdoutText: stdout,
      sessionsDir: this.config.sessionsDir,
      repoFullName,
      prNumber,
      headSha,
      attemptedAt,
      ghBin: this.config.ghBin,
      ghEnv: this.env,
      logger: this.logger,
      stageCRetryCount: this.config.stageCRetryCount,
      stageCRetryBackoffMs: this.config.stageCRetryBackoffMs,
    })

    return {
      outcome: resolved.outcome,
      stdout,
      stderr,
      exitCode,
      timedOut,
      stageCAttempts: resolved.stageCAttempts,
    }
  }

  private computeStatus(
    verdict: MergerVerdict,
    exitCode: number | null,
    timedOut: boolean,
  ): MergerDispatchRecord['status'] {
    if (timedOut && !isCorroboratedVerdict(verdict)) return 'timeout'
    if (isCorroboratedVerdict(verdict)) return 'succeeded'
    return 'failed'
  }

  private finalizeRow(params: {
    id: number
    outcome: ResolvedOutcome
    stdout: string | null
    stderr: string | null
    exitCode: number | null
    status: MergerDispatchRecord['status']
    note: string
  }) {
    this.db.completeMergerDispatch({
      id: params.id,
      status: params.status,
      exitCode: params.exitCode,
      stdout: params.stdout ? truncate(params.stdout, 16_000) : null,
      stderr: params.stderr ? truncate(params.stderr, 16_000) : null,
      verdict: params.outcome.verdict,
      failingGate: params.outcome.failingGate,
      mergerCommentId: params.outcome.mergerCommentId,
      mergerCommentUrl: params.outcome.mergerCommentUrl,
      mergeCommitSha: params.outcome.mergeCommitSha,
      resolvedFrom: params.outcome.resolvedFrom as MergerResolvedFrom,
      resolutionNote: params.note,
    })
    this.logger.info('Merger dispatch finished', {
      attemptId: params.id,
      status: params.status,
      verdict: params.outcome.verdict,
      failingGate: params.outcome.failingGate,
      resolvedFrom: params.outcome.resolvedFrom,
      mergerCommentUrl: params.outcome.mergerCommentUrl,
      mergeCommitSha: params.outcome.mergeCommitSha,
    })
  }
}

function isCorroboratedVerdict(v: string): boolean {
  return v === 'MERGED' || v === 'REJECTED' || v === 'BLOCKED'
}

async function readStream(stream: ReadableStream<Uint8Array> | null | undefined): Promise<string> {
  if (!stream) return ''
  try {
    return await new Response(stream).text()
  } catch {
    return ''
  }
}

function truncate(value: string, max: number): string {
  if (value.length <= max) return value
  return value.slice(0, max) + `\n…[truncated at ${max} chars]`
}
