/**
 * Retry policy tests: the numbers are the contract, not a suggestion.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { MinAgentError } from '../../src/errors.ts'
import {
  DEFAULT_RETRY_POLICY,
  backoffDelay,
  isRetryableFailure,
  resolveRetryPolicy,
  withRetry,
} from '../../src/retry.ts'

test('defaults match the Harness provider policy', () => {
  assert.deepEqual({ ...DEFAULT_RETRY_POLICY }, {
    maxRetries: 2,
    initialDelayMs: 500,
    maxDelayMs: 10_000,
    jitterRatio: 0.1,
  })
})

test('backoff doubles per retry and caps at maxDelay', () => {
  const policy = DEFAULT_RETRY_POLICY
  assert.equal(backoffDelay(policy, 1, () => 0.5), 500)
  assert.equal(backoffDelay(policy, 2, () => 0.5), 1000)
  assert.equal(backoffDelay(policy, 5, () => 0.5), 8000)
  assert.equal(backoffDelay(policy, 10, () => 1), 10_000)
})

test('jitter is symmetric around the local delay', () => {
  const policy = DEFAULT_RETRY_POLICY
  assert.equal(backoffDelay(policy, 1, () => 0), 450)
  assert.equal(backoffDelay(policy, 1, () => 1), 550)
})

test('rejects a non-positive retry index', () => {
  assert.throws(() => backoffDelay(DEFAULT_RETRY_POLICY, 0), (error: unknown) => {
    return error instanceof MinAgentError && error.code === 'INTERNAL'
  })
})

test('classifies transient failures only', () => {
  assert.equal(isRetryableFailure(Object.assign(new Error('slow down'), { code: 'RATE_LIMIT' })), true)
  assert.equal(isRetryableFailure(Object.assign(new Error('upstream'), { status: 503 })), true)
  assert.equal(isRetryableFailure(Object.assign(new Error('reset'), { code: 'ECONNRESET' })), true)
  assert.equal(isRetryableFailure(new Error('socket hang up')), true)

  assert.equal(isRetryableFailure(Object.assign(new Error('no session'), { code: 'SESSION_NOT_FOUND' })), false)
  assert.equal(isRetryableFailure(Object.assign(new Error('bad key'), { status: 401 })), false)
  assert.equal(isRetryableFailure(new Error('input is invalid')), false)
})

test('retries a transient failure and returns the first success', async () => {
  const waits: number[] = []
  let attempts = 0
  const result = await withRetry(async () => {
    attempts += 1
    if (attempts < 3) throw Object.assign(new Error('HTTP 503'), { status: 503 })
    return 'ok'
  }, {
    policy: resolveRetryPolicy({ initialDelayMs: 1, maxDelayMs: 2, jitterRatio: 0 }),
    random: () => 0.5,
    sleep: async (delayMs: number) => {
      waits.push(delayMs)
      return true
    },
  })

  assert.equal(result, 'ok')
  assert.equal(attempts, 3)
  assert.deepEqual(waits, [1, 2])
})

test('gives up after maxRetries and surfaces the last failure', async () => {
  let attempts = 0
  await assert.rejects(
    withRetry(async () => {
      attempts += 1
      throw Object.assign(new Error('HTTP 500'), { status: 500 })
    }, {
      policy: resolveRetryPolicy({ maxRetries: 2, initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 }),
      sleep: async () => true,
    }),
    /HTTP 500/,
  )
  assert.equal(attempts, 3)
})

test('does not retry a permanent failure', async () => {
  let attempts = 0
  await assert.rejects(
    withRetry(async () => {
      attempts += 1
      throw Object.assign(new Error('invalid api key'), { status: 401 })
    }, { sleep: async () => true }),
    /invalid api key/,
  )
  assert.equal(attempts, 1)
})

test('aborts during the wait without another attempt', async () => {
  const controller = new AbortController()
  let attempts = 0
  await assert.rejects(
    withRetry(async () => {
      attempts += 1
      throw Object.assign(new Error('HTTP 503'), { status: 503 })
    }, {
      signal: controller.signal,
      sleep: async () => {
        controller.abort()
        return false
      },
    }),
    (error: unknown) => error instanceof MinAgentError && error.code === 'CANCELED',
  )
  assert.equal(attempts, 1)
})

test('resolveRetryPolicy validates the domain', () => {
  assert.equal(resolveRetryPolicy({ maxRetries: 0 }).maxRetries, 0)
  for (const bad of [
    { maxRetries: -1 },
    { maxRetries: 1.5 },
    { initialDelayMs: 0 },
    { maxDelayMs: 0 },
    { initialDelayMs: 20, maxDelayMs: 10 },
    { jitterRatio: 2 },
  ]) {
    assert.throws(() => resolveRetryPolicy(bad), (error: unknown) => {
      return error instanceof MinAgentError && error.code === 'INTERNAL'
    }, JSON.stringify(bad))
  }
})
