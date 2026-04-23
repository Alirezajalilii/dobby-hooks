import { describe, expect, test } from 'bun:test'
import { Logger } from '../core/logger'
import { resolveFromGitHubVerify } from './resolve'

const logger = new Logger('error')

/**
 * Unit-test Stage C's retry harness by stubbing `Bun.spawn`. Bun's sqlite
 * tests already prove the single-call path; here we cover attempt counts,
 * backoff timing, and GH_AUTH_FAILURE vs GH_VERIFY_FAILURE classification.
 */

function makeFakeSpawn(responses: Array<{ stdout: string; stderr: string; exitCode: number | null; crash?: boolean }>) {
  let i = 0
  const originalSpawn = Bun.spawn
  ;(Bun as any).spawn = () => {
    const r = responses[Math.min(i, responses.length - 1)]!
    i++
    const makeStream = (s: string): ReadableStream<Uint8Array> => {
      const enc = new TextEncoder()
      return new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(enc.encode(s))
          ctrl.close()
        },
      })
    }
    return {
      stdout: makeStream(r.stdout),
      stderr: makeStream(r.stderr),
      exited: r.crash ? Promise.reject(new Error('simulated timeout')) : Promise.resolve(r.exitCode),
      kill() {},
    }
  }
  return () => {
    ;(Bun as any).spawn = originalSpawn
    return i
  }
}

describe('resolveFromGitHubVerify (retry harness)', () => {
  test('returns immediately on first-attempt corroborated result', async () => {
    const restore = makeFakeSpawn([
      {
        stdout: JSON.stringify({
          state: 'OPEN',
          headRefOid: 'deadbeefcafe',
          comments: [
            {
              body: 'REJECTED: Gate 3 — out-of-scope',
              createdAt: '2026-04-23T16:30:00Z',
              url: 'https://github.com/x/y/pull/28#issuecomment-1',
              id: 123,
            },
          ],
        }),
        stderr: '',
        exitCode: 0,
      },
    ])
    const sleepCalls: number[] = []
    const r = await resolveFromGitHubVerify({
      ghBin: '/usr/bin/gh',
      repoFullName: 'x/y',
      prNumber: 28,
      attemptedAt: '2026-04-23T16:00:00Z',
      headSha: 'deadbeefcafe',
      env: {},
      logger,
      retryCount: 3,
      backoffMs: 1000,
      sleep: async (ms) => {
        sleepCalls.push(ms)
      },
    })
    const callCount = restore()

    expect(r.outcome.verdict).toBe('REJECTED')
    expect(r.outcome.failingGate).toBe(3)
    expect(r.attempts.length).toBe(1)
    expect(r.attempts[0]!.kind).toBe('ok')
    expect(callCount).toBe(1)
    expect(sleepCalls.length).toBe(0)
  })

  test('retries up to 3 times on auth failure, then records GH_AUTH_FAILURE', async () => {
    const restore = makeFakeSpawn([
      { stdout: '', stderr: 'HTTP 401: Bad credentials', exitCode: 1 },
      { stdout: '', stderr: 'HTTP 401: Bad credentials', exitCode: 1 },
      { stdout: '', stderr: 'HTTP 401: Bad credentials', exitCode: 1 },
    ])
    const sleepCalls: number[] = []
    const r = await resolveFromGitHubVerify({
      ghBin: '/usr/bin/gh',
      repoFullName: 'x/y',
      prNumber: 28,
      attemptedAt: '2026-04-23T16:00:00Z',
      headSha: 'deadbeefcafe',
      env: {},
      logger,
      retryCount: 3,
      backoffMs: 100,
      sleep: async (ms) => {
        sleepCalls.push(ms)
      },
    })
    const callCount = restore()

    expect(r.outcome.verdict).toBe('UNKNOWN')
    expect(r.outcome.note).toMatch(/^GH_AUTH_FAILURE \(3 attempts\)/)
    expect(r.attempts.length).toBe(3)
    expect(r.attempts.every((a) => a.kind === 'auth')).toBe(true)
    expect(callCount).toBe(3)
    // Two backoff sleeps between 3 attempts, exponential: 100ms, 200ms
    expect(sleepCalls).toEqual([100, 200])
  })

  test('classifies transient errors as GH_VERIFY_FAILURE', async () => {
    const restore = makeFakeSpawn([
      { stdout: '', stderr: 'curl: (28) Operation timed out', exitCode: 1 },
      { stdout: '', stderr: 'HTTP 503 Service Unavailable', exitCode: 1 },
      { stdout: '', stderr: 'connection refused', exitCode: 1 },
    ])
    const r = await resolveFromGitHubVerify({
      ghBin: '/usr/bin/gh',
      repoFullName: 'x/y',
      prNumber: 28,
      attemptedAt: '2026-04-23T16:00:00Z',
      headSha: 'deadbeefcafe',
      env: {},
      logger,
      retryCount: 3,
      backoffMs: 10,
      sleep: async () => {},
    })
    restore()

    expect(r.outcome.verdict).toBe('UNKNOWN')
    expect(r.outcome.note).toMatch(/^GH_VERIFY_FAILURE \(3 attempts\)/)
    expect(r.attempts.filter((a) => a.kind === 'transient').length).toBeGreaterThanOrEqual(2)
  })

  test('recovers on the 2nd attempt if the first returns 503 and second succeeds', async () => {
    const restore = makeFakeSpawn([
      { stdout: '', stderr: 'HTTP 503', exitCode: 1 },
      {
        stdout: JSON.stringify({
          state: 'MERGED',
          mergedAt: '2026-04-23T16:30:00Z',
          mergeCommit: { oid: 'abc1234' },
          headRefOid: 'deadbeef',
          comments: [],
        }),
        stderr: '',
        exitCode: 0,
      },
    ])
    const r = await resolveFromGitHubVerify({
      ghBin: '/usr/bin/gh',
      repoFullName: 'x/y',
      prNumber: 12,
      attemptedAt: '2026-04-23T16:00:00Z',
      headSha: 'deadbeef',
      env: {},
      logger,
      retryCount: 3,
      backoffMs: 10,
      sleep: async () => {},
    })
    restore()

    expect(r.outcome.verdict).toBe('MERGED')
    expect(r.outcome.mergeCommitSha).toBe('abc1234')
    expect(r.attempts.length).toBe(2)
    expect(r.attempts[0]!.kind).toBe('transient')
    expect(r.attempts[1]!.kind).toBe('ok')
  })

  test('mixed auth+transient classifies by auth dominance', async () => {
    const restore = makeFakeSpawn([
      { stdout: '', stderr: 'HTTP 401: Bad credentials', exitCode: 1 },
      { stdout: '', stderr: 'HTTP 401: Bad credentials', exitCode: 1 },
      { stdout: '', stderr: 'curl timed out', exitCode: 1 },
    ])
    const r = await resolveFromGitHubVerify({
      ghBin: '/usr/bin/gh',
      repoFullName: 'x/y',
      prNumber: 28,
      attemptedAt: '2026-04-23T16:00:00Z',
      headSha: 'dead',
      env: {},
      logger,
      retryCount: 3,
      backoffMs: 10,
      sleep: async () => {},
    })
    restore()

    expect(r.outcome.note).toMatch(/^GH_AUTH_FAILURE/)
  })
})
