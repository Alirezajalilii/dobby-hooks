import { describe, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Logger } from '../core/logger'
import {
  pickSessionJsonlPath,
  resolveFromSessionJsonl,
  resolveFromStdout,
} from './resolve'

const logger = new Logger('error')

function stdoutEnvelope(text: string, sessionId = 'sess-1') {
  return JSON.stringify({
    result: {
      payloads: [{ text }],
      meta: {
        finalAssistantVisibleText: text,
        agentMeta: { sessionId },
      },
    },
  })
}

describe('resolveFromStdout', () => {
  test('returns MERGED when status block says MERGED with a merge sha', () => {
    const text = [
      'PR:           #12 — audit(payments)',
      'BRANCH:       audit/payments-2026-04-23',
      'GATE_1_SHAPE: ✅',
      'GATE_2_CI:    ✅',
      'GATE_3_SCOPE: ✅',
      'GATE_4_WIKI:  ✅',
      'MERGE_SHA:    abc1234def5',
      'MERGE_STATUS: MERGED',
      'REASON:       merged clean',
    ].join('\n')
    const r = resolveFromStdout(stdoutEnvelope(text))
    expect(r?.verdict).toBe('MERGED')
    expect(r?.mergeCommitSha).toBe('abc1234def5')
    expect(r?.failingGate).toBeNull()
    expect(r?.resolvedFrom).toBe('stdout')
  })

  test('returns REJECTED with failing gate extracted', () => {
    const text = [
      'PR:           #28 — audit(smoketest)',
      'GATE_1_SHAPE: ✅',
      'GATE_2_CI:    ✅',
      'GATE_3_SCOPE: ❌ out-of-scope change at README.md',
      'GATE_4_WIKI:  ❌ Not evaluated',
      'MERGE_SHA:    NONE',
      'MERGE_STATUS: REJECTED',
      'REASON:       Gate 3 failure',
    ].join('\n')
    const r = resolveFromStdout(stdoutEnvelope(text))
    expect(r?.verdict).toBe('REJECTED')
    expect(r?.failingGate).toBe(3)
    expect(r?.mergeCommitSha).toBeNull()
  })

  test('returns BLOCKED when status is BLOCKED', () => {
    const text = 'MERGE_STATUS: BLOCKED\nREASON: no PR number'
    const r = resolveFromStdout(stdoutEnvelope(text))
    expect(r?.verdict).toBe('BLOCKED')
  })

  test('returns null when payload says agent could not generate a response', () => {
    const text = "⚠️ Agent couldn't generate a response. Note: …"
    const r = resolveFromStdout(stdoutEnvelope(text))
    expect(r).toBeNull()
  })

  test('returns null on malformed JSON', () => {
    const r = resolveFromStdout('not-json')
    expect(r).toBeNull()
  })

  test('returns null when no MERGE_STATUS block', () => {
    const text = 'Hey. I just came online. Who am I?'
    const r = resolveFromStdout(stdoutEnvelope(text))
    expect(r).toBeNull()
  })
})

describe('resolveFromSessionJsonl', () => {
  test('returns REJECTED from a gh pr comment tool call with gate 3 body', () => {
    const dir = mkdtempSync(join(tmpdir(), 'resolve-'))
    const path = join(dir, 'session.jsonl')
    const attemptedAt = '2026-04-23T16:00:00.000Z'
    const callId = 'call-reject-1'
    const lines = [
      JSON.stringify({
        type: 'message',
        timestamp: '2026-04-23T16:10:52.441Z',
        message: {
          content: [
            {
              type: 'toolCall',
              id: callId,
              name: 'exec',
              arguments: {
                command:
                  'cd /home/dobby/work/touran-project/ && gh pr comment 28 --body "REJECTED: Gate 3 — out-of-scope change at README.md."',
              },
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'message',
        timestamp: '2026-04-23T16:10:53.655Z',
        message: {
          content: [
            {
              type: 'toolResult',
              toolCallId: callId,
              content: [
                {
                  type: 'text',
                  text: 'https://github.com/Alirezajalilii/touran-project/pull/28#issuecomment-4305987820',
                },
              ],
              details: {
                exitCode: 0,
                aggregated:
                  'https://github.com/Alirezajalilii/touran-project/pull/28#issuecomment-4305987820',
              },
            },
          ],
        },
      }),
    ].join('\n')
    writeFileSync(path, lines)

    const r = resolveFromSessionJsonl({
      sessionJsonlPath: path,
      attemptedAt,
      prNumber: 28,
      logger,
    })
    expect(r?.verdict).toBe('REJECTED')
    expect(r?.failingGate).toBe(3)
    expect(r?.mergerCommentUrl).toBe(
      'https://github.com/Alirezajalilii/touran-project/pull/28#issuecomment-4305987820',
    )
    expect(r?.mergerCommentId).toBe('4305987820')
    expect(r?.resolvedFrom).toBe('session-jsonl')
  })

  test('returns MERGED from a gh pr merge tool call with sha from a following gh pr view', () => {
    const dir = mkdtempSync(join(tmpdir(), 'resolve-'))
    const path = join(dir, 'session.jsonl')
    const attemptedAt = '2026-04-23T16:00:00.000Z'
    const lines = [
      JSON.stringify({
        type: 'message',
        timestamp: '2026-04-23T16:11:00.000Z',
        message: {
          content: [
            {
              type: 'toolCall',
              id: 'c-merge',
              name: 'exec',
              arguments: {
                command:
                  'cd /home/dobby/work/touran-project/ && gh pr merge 12 --squash --delete-branch',
              },
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'message',
        timestamp: '2026-04-23T16:11:01.000Z',
        message: {
          content: [
            {
              type: 'toolResult',
              toolCallId: 'c-merge',
              content: [{ type: 'text', text: '✓ Squashed and merged pull request #12' }],
              details: { exitCode: 0 },
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'message',
        timestamp: '2026-04-23T16:11:02.000Z',
        message: {
          content: [
            {
              type: 'toolCall',
              id: 'c-view',
              name: 'exec',
              arguments: {
                command:
                  'cd /home/dobby/work/touran-project/ && gh pr view 12 --json state,mergeCommit',
              },
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'message',
        timestamp: '2026-04-23T16:11:03.000Z',
        message: {
          content: [
            {
              type: 'toolResult',
              toolCallId: 'c-view',
              content: [
                {
                  type: 'text',
                  text: '{"state":"MERGED","mergeCommit":{"oid":"f00ba12cafebabe"}}',
                },
              ],
              details: { exitCode: 0 },
            },
          ],
        },
      }),
    ].join('\n')
    writeFileSync(path, lines)

    const r = resolveFromSessionJsonl({
      sessionJsonlPath: path,
      attemptedAt,
      prNumber: 12,
      logger,
    })
    expect(r?.verdict).toBe('MERGED')
    expect(r?.mergeCommitSha).toBe('f00ba12cafebabe')
    expect(r?.resolvedFrom).toBe('session-jsonl')
  })

  test('ignores events before attemptedAt (prior attempts in same session file)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'resolve-'))
    const path = join(dir, 'session.jsonl')
    const attemptedAt = '2026-04-23T17:00:00.000Z'
    const lines = [
      JSON.stringify({
        type: 'message',
        timestamp: '2026-04-23T10:00:00.000Z',
        message: {
          content: [
            {
              type: 'toolCall',
              id: 'old',
              name: 'exec',
              arguments: {
                command: 'gh pr comment 28 --body "REJECTED: Gate 3 — old attempt"',
              },
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'message',
        timestamp: '2026-04-23T10:00:01.000Z',
        message: {
          content: [
            {
              type: 'toolResult',
              toolCallId: 'old',
              content: [
                {
                  type: 'text',
                  text: 'https://github.com/x/y/pull/28#issuecomment-111',
                },
              ],
              details: { exitCode: 0 },
            },
          ],
        },
      }),
    ].join('\n')
    writeFileSync(path, lines)

    const r = resolveFromSessionJsonl({
      sessionJsonlPath: path,
      attemptedAt,
      prNumber: 28,
      logger,
    })
    expect(r).toBeNull()
  })

  test('returns null when tool call failed (non-zero exit code)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'resolve-'))
    const path = join(dir, 'session.jsonl')
    const attemptedAt = '2026-04-23T16:00:00.000Z'
    const lines = [
      JSON.stringify({
        type: 'message',
        timestamp: '2026-04-23T16:10:00.000Z',
        message: {
          content: [
            {
              type: 'toolCall',
              id: 'c-fail',
              name: 'exec',
              arguments: {
                command: 'gh pr comment 28 --body "REJECTED: Gate 3 — x"',
              },
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'message',
        timestamp: '2026-04-23T16:10:01.000Z',
        message: {
          content: [
            {
              type: 'toolResult',
              toolCallId: 'c-fail',
              content: [{ type: 'text', text: 'HTTP 500' }],
              details: { exitCode: 1 },
            },
          ],
        },
      }),
    ].join('\n')
    writeFileSync(path, lines)

    const r = resolveFromSessionJsonl({
      sessionJsonlPath: path,
      attemptedAt,
      prNumber: 28,
      logger,
    })
    expect(r).toBeNull()
  })
})

describe('pickSessionJsonlPath', () => {
  test('returns path when sessionId in stdout and the file exists', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pick-'))
    const sid = 'abc-def'
    writeFileSync(join(dir, `${sid}.jsonl`), '')
    const p = pickSessionJsonlPath({
      stdoutText: stdoutEnvelope('hi', sid),
      sessionsDir: dir,
    })
    expect(p).toBe(join(dir, `${sid}.jsonl`))
  })

  test('returns null when sessionId file is missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pick-'))
    const p = pickSessionJsonlPath({
      stdoutText: stdoutEnvelope('hi', 'ghost'),
      sessionsDir: dir,
    })
    expect(p).toBeNull()
  })

  test('returns null on malformed stdout', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pick-'))
    const p = pickSessionJsonlPath({ stdoutText: 'not-json', sessionsDir: dir })
    expect(p).toBeNull()
  })
})
