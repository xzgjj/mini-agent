// goal.* 配置：200 轮、1B 软令牌、60/120 停滞看门狗、跨字段校验。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { DEFAULT_GOAL_CONFIG, resolveGoalConfig } from '../../src/settings/goal.ts'
import { RuntimeError } from '../../src/runtime/errors.ts'

test('默认值对齐产品契约', () => {
  assert.equal(DEFAULT_GOAL_CONFIG.maxRounds, 200)
  assert.equal(DEFAULT_GOAL_CONFIG.maxTokens, 1_000_000_000)
  assert.equal(DEFAULT_GOAL_CONFIG.stallWarnMinutes, 60)
  assert.equal(DEFAULT_GOAL_CONFIG.stallAbortMinutes, 120)
  assert.equal(DEFAULT_GOAL_CONFIG.stalledRounds, 3)
  assert.equal(DEFAULT_GOAL_CONFIG.autoContinue, true)
})

test('字段覆盖与 env 覆盖', () => {
  const resolved = resolveGoalConfig({
    maxRounds: 300,
    maxTokens: 2_000_000_000,
    stallWarnMinutes: 30,
    stallAbortMinutes: 90,
    stalledRounds: 5,
    autoContinue: false,
  }, { DSH_MIN_GOAL_ROUNDS: '250', DSH_MIN_GOAL_STALLED_ROUNDS: '4' })
  assert.equal(resolved.maxRounds, 250)
  assert.equal(resolved.maxTokens, 2_000_000_000)
  assert.equal(resolved.stallWarnMinutes, 30)
  assert.equal(resolved.stallAbortMinutes, 90)
  assert.equal(resolved.stalledRounds, 4)
  assert.equal(resolved.autoContinue, false)
})

test('非法类型/越界/跨字段失败为 CONFIG', () => {
  assert.throws(() => resolveGoalConfig({ maxRounds: 0 }), RuntimeError)
  assert.throws(() => resolveGoalConfig({ maxRounds: '200' }), RuntimeError)
  assert.throws(() => resolveGoalConfig({ stallWarnMinutes: 120, stallAbortMinutes: 60 }), RuntimeError)
  assert.throws(() => resolveGoalConfig(null), RuntimeError)
  assert.throws(() => resolveGoalConfig([]), RuntimeError)
})

test('env 非数字忽略，越界仍失败', () => {
  assert.equal(resolveGoalConfig(undefined, { DSH_MIN_GOAL_ROUNDS: 'nope' }).maxRounds, 200)
  assert.throws(() => resolveGoalConfig(undefined, { DSH_MIN_GOAL_ROUNDS: '0' }), RuntimeError)
})
