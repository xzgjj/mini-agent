// 审批竞速：正常回答、信号中止、迟到回答丢弃、已中止不发起回调。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { raceApproval } from '../../src/runtime/approval.ts'
import { RuntimeError } from '../../src/runtime/errors.ts'

test('raceApproval：正常回答直接透传', async () => {
  assert.equal(await raceApproval(async () => true, undefined), true)
})

test('raceApproval：signal 已中止时不发起回调，沿用 signal 的 RuntimeError', async () => {
  const controller = new AbortController()
  controller.abort(new RuntimeError('TIMEOUT', 'turn exceeded 50 ms'))
  let called = false
  await assert.rejects(
    raceApproval(async () => { called = true; return true }, controller.signal),
    (error: unknown) => error instanceof RuntimeError && error.code === 'TIMEOUT',
  )
  assert.equal(called, false)
})

test('raceApproval：回答回调同步抛错也走 Promise 拒绝路径', async () => {
  await assert.rejects(
    raceApproval(() => { throw new RuntimeError('TOOL', 'card handler failed') }, undefined),
    (error: unknown) => error instanceof RuntimeError && error.message === 'card handler failed',
  )
})

test('raceApproval：等待中中止立即拒绝，迟到回答不再结算', async () => {
  const controller = new AbortController()
  let answer: ((value: boolean) => void) | undefined
  const pending = raceApproval(() => new Promise<boolean>(resolve => { answer = resolve }), controller.signal)
  controller.abort(new RuntimeError('CANCELED', 'canceled by test'))
  await assert.rejects(pending, (error: unknown) => error instanceof RuntimeError && error.code === 'CANCELED')
  answer?.(true)
  await new Promise(resolve => setTimeout(resolve, 5))
})
