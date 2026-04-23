import { describe, expect, test } from 'bun:test'
import { evaluateEligibility } from './merger'
import type { MergerConfig } from '../types'

function baseConfig(overrides: Partial<MergerConfig> = {}): MergerConfig {
  return {
    enabled: true,
    touranRepo: 'Alirezajalilii/touran-project',
    branchPattern: /^audit\/.+-\d{4}-\d{2}-\d{2}$/,
    baseBranch: 'main',
    agentId: 'merger',
    openclawBin: '/home/dobby/.nvm/versions/node/v25.9.0/bin/openclaw',
    thinkingLevel: 'medium',
    agentTimeoutSeconds: 300,
    processTimeoutSeconds: 360,
    pollIntervalSeconds: 15,
    pollBatchLimit: 10,
    ...overrides,
  }
}

function baseEvent(payload: Record<string, unknown> = {}) {
  return {
    id: 'evt-1',
    type: 'github.pull_request.opened',
    repo_full_name: 'Alirezajalilii/touran-project',
    payload: {
      action: 'opened',
      number: 47,
      state: 'open',
      merged: false,
      draft: false,
      headRef: 'audit/payments-2026-04-23',
      headSha: 'deadbeefcafe',
      baseRef: 'main',
      ...payload,
    },
  }
}

describe('evaluateEligibility', () => {
  test('accepts a well-formed audit PR opened event', () => {
    const r = evaluateEligibility(baseEvent(), baseConfig())
    expect(r.eligible).toBe(true)
    if (r.eligible) {
      expect(r.prNumber).toBe(47)
      expect(r.headSha).toBe('deadbeefcafe')
    }
  })

  test('rejects unsupported actions (e.g., labeled)', () => {
    const r = evaluateEligibility(baseEvent({ action: 'labeled' }), baseConfig())
    expect(r.eligible).toBe(false)
  })

  test('rejects closed PRs', () => {
    const r = evaluateEligibility(baseEvent({ state: 'closed' }), baseConfig())
    expect(r.eligible).toBe(false)
  })

  test('rejects draft PRs', () => {
    const r = evaluateEligibility(baseEvent({ draft: true }), baseConfig())
    expect(r.eligible).toBe(false)
  })

  test('rejects PRs not targeting main', () => {
    const r = evaluateEligibility(baseEvent({ baseRef: 'develop' }), baseConfig())
    expect(r.eligible).toBe(false)
  })

  test('rejects branches that do not match audit pattern', () => {
    const r = evaluateEligibility(baseEvent({ headRef: 'feature/something' }), baseConfig())
    expect(r.eligible).toBe(false)
  })

  test('rejects missing head SHA', () => {
    const r = evaluateEligibility(baseEvent({ headSha: null }), baseConfig())
    expect(r.eligible).toBe(false)
  })

  test('rejects already-merged PRs', () => {
    const r = evaluateEligibility(baseEvent({ merged: true, state: 'closed' }), baseConfig())
    expect(r.eligible).toBe(false)
  })

  test('accepts synchronize events (push to existing audit PR)', () => {
    const r = evaluateEligibility(baseEvent({ action: 'synchronize' }), baseConfig())
    expect(r.eligible).toBe(true)
  })

  test('accepts ready_for_review events (converted from draft)', () => {
    const r = evaluateEligibility(baseEvent({ action: 'ready_for_review' }), baseConfig())
    expect(r.eligible).toBe(true)
  })
})
