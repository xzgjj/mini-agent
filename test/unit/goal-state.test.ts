// Goal 状态机：轮次账本、软令牌、停滞计数与解析容错。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_GOAL_TOKENS,
  DEFAULT_MAX_ROUNDS,
  activeMsAt,
  addTokens,
  admitRound,
  allTodosDone,
  blockGoal,
  completeGoal,
  createGoal,
  editGoal,
  goalRoundPrompt,
  isGoalState,
  parseGoalState,
  pauseGoal,
  recordRound,
  resumeGoal,
} from '../../src/runtime/goal.ts'
import { RuntimeError } from '../../src/runtime/errors.ts'

const NOW = 1_700_000_000_000

function goal(): ReturnType<typeof createGoal> {
  return createGoal({ objective: '完成 S1-S5', now: NOW, id: 'goal-12345678' })
}

test('默认预算：200 轮、1B 软令牌、无时间字段', () => {
  const created = goal()
  assert.equal(created.maxRounds, DEFAULT_MAX_ROUNDS)
  assert.equal(created.maxRounds, 200)
  assert.equal(created.maxTokens, DEFAULT_GOAL_TOKENS)
  assert.equal(created.maxTokens, 1_000_000_000)
  assert.equal(created.phase, 'active')
  assert.equal(created.stalledRounds, 0)
  assert.deepEqual(created.warned, { tokens80: false, tokens100: false })
})

test('轮次只在准入时增加，revision 单调', () => {
  const created = goal()
  const admitted = admitRound(created, NOW + 1)
  assert.equal(admitted.roundsStarted, 1)
  assert.equal(admitted.revision, created.revision + 1)
  assert.throws(() => admitRound(pauseGoal(created, { code: 'canceled', message: 'x' }, NOW), NOW), RuntimeError)
})

test('令牌只累计，软限不改变 phase', () => {
  const next = addTokens(goal(), { totalTokens: 900_000_000 }, NOW + 1)
  assert.equal(next.tokensUsed, 900_000_000)
  assert.equal(next.phase, 'active')
  const ignored = addTokens(next, { totalTokens: 0 }, NOW + 2)
  assert.equal(ignored, next)
})

test('停滞计数：连续无进展累加，任何进展清零', () => {
  let current = goal()
  current = recordRound(current, false, NOW + 1)
  current = recordRound(current, false, NOW + 2)
  assert.equal(current.stalledRounds, 2)
  current = recordRound(current, true, NOW + 3)
  assert.equal(current.stalledRounds, 0)
})

test('pause/block/complete 关闭活跃时钟且不可从 complete 回退', () => {
  let current = createGoal({ objective: 'x', now: NOW, id: 'goal-1' })
  current = pauseGoal(current, { code: 'canceled', message: 'paused' }, NOW + 60_000)
  assert.equal(current.phase, 'paused')
  assert.equal(current.activeSince, null)
  assert.equal(activeMsAt(current, NOW + 120_000), 60_000)
  current = resumeGoal(current, { now: NOW + 120_000 })
  assert.equal(current.phase, 'active')
  assert.equal(current.activeSince, NOW + 120_000)
  current = completeGoal(current, NOW + 180_000)
  assert.equal(current.phase, 'complete')
  assert.equal(pauseGoal(current, { code: 'error', message: 'late' }, NOW + 240_000), current)
  assert.throws(() => resumeGoal(current, { now: NOW + 240_000 }), RuntimeError)
})

test('轮次耗尽的 goal 不能 resume，只能 clear 后新建', () => {
  let current = goal()
  for (let index = 0; index < current.maxRounds; index += 1) current = admitRound(current, NOW + index)
  assert.throws(() => resumeGoal(current, { now: NOW + 1 }), /no rounds left/u)
})

test('block 与 edit 的边界', () => {
  const current = goal()
  const blocked = blockGoal(current, { code: 'round-limit', message: 'done' }, NOW + 1)
  assert.equal(blocked.phase, 'blocked')
  assert.equal(blocked.blocker?.code, 'round-limit')
  assert.equal(editGoal(blocked, '新目标', NOW + 2).objective, '新目标')
  assert.throws(() => editGoal(completeGoal(current, NOW), 'x', NOW), RuntimeError)
  assert.throws(() => editGoal(current, '   ', NOW), RuntimeError)
})

test('完成判定：空待办不算完成，全部 completed 才算', () => {
  assert.equal(allTodosDone([]), false)
  assert.equal(allTodosDone([{ content: 'a', status: 'completed' }]), true)
  assert.equal(allTodosDone([{ content: 'a', status: 'pending' }]), false)
})

test('round prompt 带 goal 引用与轮次，不含剩余时间', () => {
  const text = goalRoundPrompt(goal(), 2, NOW + 60_000)
  assert.match(text, /^<goal_round>/u)
  assert.match(text, /goal-12345678/u)
  assert.match(text, /"round":2/u)
  assert.match(text, /"maxRounds":200/u)
  assert.doesNotMatch(text, /remaining/u)
  assert.match(text, /todo_write/u)
})

test('旧行缺 stalledRounds、带 time60 仍可解析', () => {
  const legacy = {
    ...goal(),
    stalledRounds: undefined,
    warned: { tokens80: false, tokens100: false, time60: true },
  }
  const parsed = parseGoalState(legacy)
  assert.equal(parsed?.stalledRounds, 0)
  assert.deepEqual(parsed?.warned, { tokens80: false, tokens100: false })
  assert.equal(isGoalState(legacy), true)
})

test('坏行被拒绝：非 goal id、负轮次、未知 phase、坏 blocker', () => {
  const base = goal()
  assert.equal(isGoalState({ ...base, id: 'x' }), false)
  assert.equal(isGoalState({ ...base, roundsStarted: -1 }), false)
  assert.equal(isGoalState({ ...base, phase: 'running' }), false)
  assert.equal(isGoalState({ ...base, blocker: { code: 'wat', message: 'x' } }), false)
  assert.equal(isGoalState(null), false)
})
