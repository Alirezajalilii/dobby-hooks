import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Logger } from '../core/logger'
import { MergerResolvedFrom, MergerVerdict } from '../types'

export interface ResolvedOutcome {
  verdict: MergerVerdict
  failingGate: number | null
  mergerCommentId: string | null
  mergerCommentUrl: string | null
  mergeCommitSha: string | null
  resolvedFrom: MergerResolvedFrom
  note: string | null
}

const CORROBORATED: readonly MergerVerdict[] = ['MERGED', 'REJECTED', 'BLOCKED']

function isCorroborated(v: MergerVerdict): boolean {
  return (CORROBORATED as readonly string[]).includes(v)
}

const STATUS_BLOCK_RE = /^[ \t]*MERGE_STATUS:\s*(MERGED|REJECTED|BLOCKED)\s*$/m
const GATE_FAIL_RE = /^[ \t]*GATE_([1-4])_[A-Z_]+:\s*❌/m
const MERGE_SHA_RE = /^[ \t]*MERGE_SHA:\s*([0-9a-f]{7,40})\s*$/m

/**
 * Stage A — parse merger's own status block from the CLI stdout JSON.
 * Looks at result.meta.finalAssistantVisibleText (preferred) or
 * result.payloads[0].text (fallback).
 */
export function resolveFromStdout(stdoutText: string): ResolvedOutcome | null {
  if (!stdoutText) return null
  let parsed: any
  try {
    parsed = JSON.parse(stdoutText)
  } catch {
    return null
  }
  const text: string =
    parsed?.result?.meta?.finalAssistantVisibleText ??
    parsed?.result?.payloads?.[0]?.text ??
    ''
  if (!text) return null
  if (/Agent couldn.?t generate a response/i.test(text)) return null

  const statusMatch = text.match(STATUS_BLOCK_RE)
  if (!statusMatch) return null
  const verdict = statusMatch[1] as MergerVerdict

  const gateMatch = text.match(GATE_FAIL_RE)
  const failingGate = gateMatch ? Number(gateMatch[1]) : null
  const shaMatch = text.match(MERGE_SHA_RE)
  const mergeCommitSha = shaMatch ? shaMatch[1] : null

  return {
    verdict,
    failingGate,
    mergerCommentId: null,
    mergerCommentUrl: null,
    mergeCommitSha,
    resolvedFrom: 'stdout',
    note: null,
  }
}

interface SessionToolCall {
  timestamp: string
  command: string
  toolResult: string | null
  exitCode: number | null
}

/**
 * Stage B — replay merger's tool-call history from its session JSONL file.
 * We look for the last merger action within this attempt's time window.
 *
 * `sessionId` comes from the CLI stdout envelope
 * (result.meta.agentMeta.sessionId) or is inferred by picking the most
 * recently-modified jsonl file in the sessions dir when stdout is malformed.
 */
export function resolveFromSessionJsonl(params: {
  sessionJsonlPath: string
  attemptedAt: string
  prNumber: number
  logger: Logger
}): ResolvedOutcome | null {
  const { sessionJsonlPath, attemptedAt, prNumber } = params
  if (!sessionJsonlPath || !existsSync(sessionJsonlPath)) return null

  let raw: string
  try {
    raw = readFileSync(sessionJsonlPath, 'utf8')
  } catch (error) {
    params.logger.debug('resolveFromSessionJsonl read failed', {
      path: sessionJsonlPath,
      error: (error as Error).message,
    })
    return null
  }

  const lines = raw.split(/\r?\n/).filter((l) => l.length > 0)
  const attemptedTs = Date.parse(attemptedAt)
  const calls: SessionToolCall[] = []
  let pendingCall: { id: string; command: string; timestamp: string } | null = null

  for (const line of lines) {
    let msg: any
    try {
      msg = JSON.parse(line)
    } catch {
      continue
    }
    const ts = msg?.timestamp ?? ''
    const when = Date.parse(ts)
    if (!Number.isFinite(when) || when < attemptedTs) continue

    const contentArr = Array.isArray(msg?.message?.content) ? msg.message.content : []

    for (const block of contentArr) {
      if (block?.type === 'toolCall' && block?.name === 'exec') {
        const cmd = typeof block.arguments?.command === 'string' ? block.arguments.command : ''
        pendingCall = { id: block.id, command: cmd, timestamp: ts }
      } else if (block?.type === 'toolResult' && pendingCall && block.toolCallId === pendingCall.id) {
        const text =
          (Array.isArray(block.content) ? block.content.find((c: any) => c?.type === 'text')?.text : null) ??
          block.details?.aggregated ??
          null
        const exitCode =
          typeof block.details?.exitCode === 'number' ? block.details.exitCode : null
        calls.push({
          timestamp: pendingCall.timestamp,
          command: pendingCall.command,
          toolResult: text ?? null,
          exitCode,
        })
        pendingCall = null
      }
    }
  }

  // Walk calls in reverse — most recent action wins.
  for (let i = calls.length - 1; i >= 0; i--) {
    const call = calls[i]!
    if (call.exitCode !== 0) continue

    const prNumStr = String(prNumber)

    // gh pr merge N --squash --delete-branch → MERGED
    const mergeRe = new RegExp(`\\bgh\\s+pr\\s+merge\\s+${prNumStr}\\b`)
    if (mergeRe.test(call.command)) {
      // Try to find the merge SHA in subsequent gh pr view output.
      let sha: string | null = null
      for (let j = i + 1; j < calls.length; j++) {
        const post = calls[j]!
        if (!/\bgh\s+pr\s+view\b/.test(post.command)) continue
        const m = post.toolResult?.match(/"oid"\s*:\s*"([0-9a-f]{7,40})"/)
        if (m) {
          sha = m[1]
          break
        }
      }
      return {
        verdict: 'MERGED',
        failingGate: null,
        mergerCommentId: null,
        mergerCommentUrl: null,
        mergeCommitSha: sha,
        resolvedFrom: 'session-jsonl',
        note: 'merge tool call succeeded',
      }
    }

    // gh pr comment N --body "REJECTED: Gate K — …" → REJECTED
    const commentRe = new RegExp(`\\bgh\\s+pr\\s+comment\\s+${prNumStr}\\b`)
    if (commentRe.test(call.command)) {
      const body = call.command.match(/--body\s+["']?([^"']*)/)?.[1] ?? ''
      const rejMatch =
        body.match(/^\s*REJECTED:\s*Gate\s+([1-4])\b/i) ??
        body.match(/\bGATE_([1-4])_[A-Z_]+:\s*❌/)
      if (rejMatch) {
        // Comment URL is in the tool result (gh prints it on success).
        const urlMatch = call.toolResult?.match(/https:\/\/github\.com\/[^\s"]+#issuecomment-(\d+)/)
        return {
          verdict: 'REJECTED',
          failingGate: Number(rejMatch[1]),
          mergerCommentId: urlMatch?.[1] ?? null,
          mergerCommentUrl: urlMatch?.[0] ?? null,
          mergeCommitSha: null,
          resolvedFrom: 'session-jsonl',
          note: `rejection comment posted (gate ${rejMatch[1]})`,
        }
      }
    }
  }

  return null
}

export type StageCFailureKind = 'auth' | 'transient' | 'parse' | 'timeout'

export interface StageCAttemptResult {
  outcome: ResolvedOutcome | null
  failure: { kind: StageCFailureKind; message: string } | null
}

function classifyStageCError(stderr: string, exitCode: number | null): StageCFailureKind {
  const lower = stderr.toLowerCase()
  if (
    lower.includes('authentication') ||
    lower.includes('unauthorized') ||
    lower.includes('401') ||
    lower.includes('403') ||
    lower.includes('bad credentials') ||
    lower.includes('token expired') ||
    lower.includes('gh auth')
  ) {
    return 'auth'
  }
  if (
    lower.includes('network') ||
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    lower.includes('503') ||
    lower.includes('502') ||
    lower.includes('504') ||
    lower.includes('econnreset') ||
    lower.includes('enotfound')
  ) {
    return 'transient'
  }
  if (exitCode === null) return 'timeout'
  return 'transient'
}

/**
 * Single attempt at Stage C — one `gh pr view` call, one parse, one evidence scan.
 * Returns the outcome on success OR a structured failure record on any error.
 */
export async function resolveFromGitHubVerifyOnce(params: {
  ghBin: string
  repoFullName: string
  prNumber: number
  attemptedAt: string
  headSha: string
  env: Record<string, string>
  logger: Logger
}): Promise<StageCAttemptResult> {
  const { ghBin, repoFullName, prNumber, attemptedAt, headSha, env, logger } = params
  const attemptedTs = Date.parse(attemptedAt)

  const viewProc = Bun.spawn(
    [
      ghBin,
      'pr',
      'view',
      String(prNumber),
      '--repo',
      repoFullName,
      '--json',
      'state,mergedAt,mergeCommit,headRefOid,comments',
    ],
    { env, stdout: 'pipe', stderr: 'pipe', timeout: 30_000 },
  )
  let exitCode: number | null = null
  let crashed = false
  try {
    exitCode = await viewProc.exited
  } catch (error) {
    crashed = true
    logger.warn('Stage C gh pr view crashed', { error: (error as Error).message })
  }
  const stderr = await new Response(viewProc.stderr).text()
  if (crashed || exitCode !== 0) {
    const kind = classifyStageCError(stderr, crashed ? null : exitCode)
    return {
      outcome: null,
      failure: {
        kind,
        message: stderr.trim().slice(0, 300) || (crashed ? 'process crashed' : `exit ${exitCode}`),
      },
    }
  }

  const out = await new Response(viewProc.stdout).text()
  let data: any
  try {
    data = JSON.parse(out)
  } catch {
    return {
      outcome: null,
      failure: { kind: 'parse', message: 'gh stdout not JSON-parseable' },
    }
  }

  const mergedAtTs = data?.mergedAt ? Date.parse(data.mergedAt) : NaN
  if (data?.state === 'MERGED' && Number.isFinite(mergedAtTs) && mergedAtTs >= attemptedTs) {
    return {
      outcome: {
        verdict: 'MERGED',
        failingGate: null,
        mergerCommentId: null,
        mergerCommentUrl: null,
        mergeCommitSha: data?.mergeCommit?.oid ?? null,
        resolvedFrom: 'github-verify',
        note: `PR merged at ${data.mergedAt}`,
      },
      failure: null,
    }
  }

  const comments: any[] = Array.isArray(data?.comments) ? data.comments : []
  const sorted = [...comments].sort((a, b) => {
    const at = Date.parse(a?.createdAt ?? '')
    const bt = Date.parse(b?.createdAt ?? '')
    return (Number.isFinite(bt) ? bt : 0) - (Number.isFinite(at) ? at : 0)
  })
  for (const c of sorted) {
    const ct = Date.parse(c?.createdAt ?? '')
    if (!Number.isFinite(ct) || ct < attemptedTs) continue
    const body: string = typeof c?.body === 'string' ? c.body : ''
    const rej =
      body.match(/^\s*REJECTED:\s*Gate\s+([1-4])\b/i) ??
      body.match(/\bGATE_([1-4])_[A-Z_]+:\s*❌/)
    const isBlocked = /^\s*MERGE_STATUS:\s*BLOCKED\b/i.test(body) || /^\s*BLOCKED:/i.test(body)
    if (rej) {
      return {
        outcome: {
          verdict: 'REJECTED',
          failingGate: Number(rej[1]),
          mergerCommentId: c?.id != null ? String(c.id) : null,
          mergerCommentUrl: c?.url ?? null,
          mergeCommitSha: null,
          resolvedFrom: 'github-verify',
          note: `rejection comment found on PR (gate ${rej[1]})`,
        },
        failure: null,
      }
    }
    if (isBlocked) {
      return {
        outcome: {
          verdict: 'BLOCKED',
          failingGate: null,
          mergerCommentId: c?.id != null ? String(c.id) : null,
          mergerCommentUrl: c?.url ?? null,
          mergeCommitSha: null,
          resolvedFrom: 'github-verify',
          note: 'blocked comment found on PR',
        },
        failure: null,
      }
    }
  }

  const currentHead: string = typeof data?.headRefOid === 'string' ? data.headRefOid : ''
  if (currentHead && currentHead.startsWith(headSha.slice(0, Math.min(7, currentHead.length)))) {
    return {
      outcome: {
        verdict: 'NO_ACTION',
        failingGate: null,
        mergerCommentId: null,
        mergerCommentUrl: null,
        mergeCommitSha: null,
        resolvedFrom: 'github-verify',
        note: 'PR open, no merger-attributable comment or merge after attemptedAt',
      },
      failure: null,
    }
  }

  return {
    outcome: {
      verdict: 'UNKNOWN',
      failingGate: null,
      mergerCommentId: null,
      mergerCommentUrl: null,
      mergeCommitSha: null,
      resolvedFrom: 'github-verify',
      note: `head SHA drifted (now ${currentHead}); cannot attribute`,
    },
    failure: null,
  }
}

export interface StageCRetryOutcome {
  outcome: ResolvedOutcome
  attempts: Array<{ attempt: number; kind: StageCFailureKind | 'ok'; message: string }>
}

/**
 * Stage C with retry. Attempts up to `retryCount` times with backoff. On any
 * corroborated or NO_ACTION verdict, returns immediately. After all attempts
 * fail, returns UNKNOWN with `GH_AUTH_FAILURE` (when auth errors dominated) or
 * `GH_VERIFY_FAILURE` (transient/parse errors) in the note.
 */
export async function resolveFromGitHubVerify(params: {
  ghBin: string
  repoFullName: string
  prNumber: number
  attemptedAt: string
  headSha: string
  env: Record<string, string>
  logger: Logger
  retryCount?: number
  backoffMs?: number
  sleep?: (ms: number) => Promise<void>
}): Promise<StageCRetryOutcome> {
  const retryCount = Math.max(1, params.retryCount ?? 3)
  const initialBackoff = Math.max(0, params.backoffMs ?? 30_000)
  const sleep = params.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)))
  const attempts: StageCRetryOutcome['attempts'] = []

  for (let i = 1; i <= retryCount; i++) {
    const r = await resolveFromGitHubVerifyOnce({
      ghBin: params.ghBin,
      repoFullName: params.repoFullName,
      prNumber: params.prNumber,
      attemptedAt: params.attemptedAt,
      headSha: params.headSha,
      env: params.env,
      logger: params.logger,
    })
    if (r.outcome) {
      attempts.push({ attempt: i, kind: 'ok', message: r.outcome.note ?? '' })
      return { outcome: r.outcome, attempts }
    }
    const f = r.failure ?? { kind: 'transient' as StageCFailureKind, message: 'unknown' }
    attempts.push({ attempt: i, kind: f.kind, message: f.message })
    if (i < retryCount) {
      const delay = initialBackoff * Math.pow(2, i - 1)
      params.logger.warn('Stage C attempt failed, backing off', {
        attempt: i,
        kind: f.kind,
        delayMs: delay,
        message: f.message.slice(0, 120),
      })
      await sleep(delay)
    }
  }

  const authDominant = attempts.filter((a) => a.kind === 'auth').length >= Math.ceil(retryCount / 2)
  const prefix = authDominant ? 'GH_AUTH_FAILURE' : 'GH_VERIFY_FAILURE'
  const last = attempts[attempts.length - 1]
  return {
    outcome: {
      verdict: 'UNKNOWN',
      failingGate: null,
      mergerCommentId: null,
      mergerCommentUrl: null,
      mergeCommitSha: null,
      resolvedFrom: 'github-verify',
      note: `${prefix} (${attempts.length} attempts); last=${last?.message ?? ''}`,
    },
    attempts,
  }
}

/**
 * Pick the session jsonl path. If stdout carries sessionId, use it.
 * Otherwise walk the sessions dir and take the most-recent jsonl whose
 * mtime is >= attemptedAt.
 */
export function pickSessionJsonlPath(params: {
  stdoutText: string
  sessionsDir: string
}): string | null {
  try {
    const parsed = JSON.parse(params.stdoutText)
    const sid = parsed?.result?.meta?.agentMeta?.sessionId
    if (typeof sid === 'string' && sid.length > 0) {
      const p = join(params.sessionsDir, `${sid}.jsonl`)
      if (existsSync(p)) return p
    }
  } catch {
    /* fall through */
  }
  return null
}

export interface ResolveOutcomeResult {
  outcome: ResolvedOutcome
  stageCAttempts: Array<{ attempt: number; kind: StageCFailureKind | 'ok'; message: string }> | null
}

/**
 * Top-level resolver — runs the three stages in order, first corroborated
 * verdict wins. Stage C has its own retry loop. Always returns a
 * ResolvedOutcome (UNKNOWN if nothing resolves). The stageCAttempts array is
 * non-null iff Stage C actually ran (useful for audit logs).
 */
export async function resolveOutcome(params: {
  stdoutText: string
  sessionsDir: string
  repoFullName: string
  prNumber: number
  headSha: string
  attemptedAt: string
  ghBin: string
  ghEnv: Record<string, string>
  logger: Logger
  stageCRetryCount?: number
  stageCRetryBackoffMs?: number
}): Promise<ResolveOutcomeResult> {
  const fromStdout = resolveFromStdout(params.stdoutText)
  if (fromStdout && isCorroborated(fromStdout.verdict)) {
    return { outcome: fromStdout, stageCAttempts: null }
  }

  const sessionPath = pickSessionJsonlPath({
    stdoutText: params.stdoutText,
    sessionsDir: params.sessionsDir,
  })
  if (sessionPath) {
    const fromSession = resolveFromSessionJsonl({
      sessionJsonlPath: sessionPath,
      attemptedAt: params.attemptedAt,
      prNumber: params.prNumber,
      logger: params.logger,
    })
    if (fromSession && isCorroborated(fromSession.verdict)) {
      return { outcome: fromSession, stageCAttempts: null }
    }
  }

  const stageC = await resolveFromGitHubVerify({
    ghBin: params.ghBin,
    repoFullName: params.repoFullName,
    prNumber: params.prNumber,
    attemptedAt: params.attemptedAt,
    headSha: params.headSha,
    env: params.ghEnv,
    logger: params.logger,
    retryCount: params.stageCRetryCount,
    backoffMs: params.stageCRetryBackoffMs,
  })
  return { outcome: stageC.outcome, stageCAttempts: stageC.attempts }
}

/**
 * Convenience helper used by the hourly sweep — runs Stage C only (with retry)
 * so we can check GitHub for merger-authored actions WITHOUT re-invoking the
 * model. Prevents duplicate PR comments when merger's first run acted but its
 * status-block emission died.
 */
export async function verifyWithGitHubOnly(params: {
  ghBin: string
  repoFullName: string
  prNumber: number
  attemptedAt: string
  headSha: string
  env: Record<string, string>
  logger: Logger
  retryCount?: number
  backoffMs?: number
}): Promise<StageCRetryOutcome> {
  return resolveFromGitHubVerify({
    ghBin: params.ghBin,
    repoFullName: params.repoFullName,
    prNumber: params.prNumber,
    attemptedAt: params.attemptedAt,
    headSha: params.headSha,
    env: params.env,
    logger: params.logger,
    retryCount: params.retryCount,
    backoffMs: params.backoffMs,
  })
}
