// 回合统计折叠：步、工具挂载、部分快照与失败收尾。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createTurnRecorder, isTurnStats } from '../../src/runtime/turn-stats.ts'

function clockFrom(start: number) {
  let value = start
  return {
    now: () => value,
    advance: (ms: number) => { value += ms },
  }
}

test('一步 + 一次工具：用量、时长、工具挂到发起它的步上', () => {
  const clock = clockFrom(1_000)
  const recorder = createTurnRecorder({ turnId: 't1', turnIndex: 1, model: 'deepseek', now: clock.now })
  recorder.observe({ type: 'step', step: 1, at: clock.now() })
  clock.advance(400)
  recorder.observe({
    type: 'step-end',
    step: 1,
    at: clock.now(),
    firstTokenAt: 1_100,
    usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120, cacheReadTokens: 90 },
  })
  recorder.observe({ type: 'tool-start', call: { id: 'c1', name: 'read', arguments: '{"path":"a"}' } })
  clock.advance(60)
  recorder.observe({ type: 'tool-end', call: { id: 'c1', name: 'read', arguments: '{"path":"a"}' }, content: 'ok', isError: false })
  clock.advance(140)
  const stats = recorder.finish()

  assert.equal(stats.final, true)
  assert.equal(stats.model, 'deepseek')
  assert.equal(stats.steps.length, 1)
  assert.equal(stats.steps[0]!.startedAt, 1_000)
  assert.equal(stats.steps[0]!.endedAt, 1_400)
  assert.equal(stats.steps[0]!.firstTokenAt, 1_100)
  assert.deepEqual(stats.steps[0]!.toolCalls, [{ id: 'c1', name: 'read', callAt: 1_400, resultAt: 1_460, isError: false }])
  assert.equal(stats.usage.totalTokens, 120)
  assert.equal(stats.usage.cacheReadTokens, 90)
  assert.equal(stats.endedAt, 1_600)
})

test('步结束后的部分快照 final=false，时间停在最后一步', () => {
  const clock = clockFrom(2_000)
  const recorder = createTurnRecorder({ turnId: 't2', turnIndex: 2, now: clock.now })
  recorder.observe({ type: 'step', step: 1, at: clock.now() })
  clock.advance(250)
  recorder.observe({ type: 'step-end', step: 1, at: clock.now(), firstTokenAt: null, usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 } })
  clock.advance(999)
  const partial = recorder.snapshot()
  assert.equal(partial.final, false)
  assert.equal(partial.endedAt, 2_250)
  assert.equal(partial.steps[0]!.endedAt, 2_250)
})

test('失败收尾：未关闭的步按 now 封口，仍可落盘', () => {
  const clock = clockFrom(3_000)
  const recorder = createTurnRecorder({ turnId: 't3', turnIndex: 3, now: clock.now })
  recorder.observe({ type: 'step', step: 1, at: clock.now() })
  clock.advance(75)
  const stats = recorder.finish()
  assert.equal(stats.final, true)
  assert.equal(stats.steps[0]!.endedAt, 3_075)
  assert.equal(stats.usage.totalTokens, 0)
})

test('多步用量相加，结构校验拒绝缺字段的行', () => {
  const recorder = createTurnRecorder({ turnId: 't4', turnIndex: 4, now: () => 1 })
  recorder.observe({ type: 'step', step: 1, at: 1 })
  recorder.observe({ type: 'step-end', step: 1, at: 2, firstTokenAt: 1, usage: { promptTokens: 10, completionTokens: 1, totalTokens: 11 } })
  recorder.observe({ type: 'step', step: 2, at: 3 })
  recorder.observe({ type: 'step-end', step: 2, at: 4, firstTokenAt: 3, usage: { promptTokens: 20, completionTokens: 2, totalTokens: 22 } })
  assert.equal(recorder.snapshot().usage.totalTokens, 33)
  assert.equal(isTurnStats({ turnId: 'x' }), false)
  assert.equal(isTurnStats({ turnId: 'x', startedAt: 1, endedAt: 2, turnIndex: 1, steps: [], usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } }), true)
})
