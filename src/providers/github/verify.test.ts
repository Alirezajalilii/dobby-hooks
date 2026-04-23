import { createHmac } from 'node:crypto'
import { describe, expect, test } from 'bun:test'
import { verifyGitHubSignature } from './verify'

describe('verifyGitHubSignature', () => {
  test('accepts a valid signature', () => {
    const secret = 'top-secret'
    const body = JSON.stringify({ hello: 'world' })
    const signature = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`

    expect(verifyGitHubSignature(secret, body, signature)).toBe(true)
  })

  test('rejects an invalid signature', () => {
    expect(verifyGitHubSignature('x', '{}', 'sha256=nope')).toBe(false)
  })
})
