// 目标轮次驱动：准入账本、让位、取消/异常暂停、轮次/停滞/令牌出口。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createGoal, type GoalState } from '../../src/runtime/goal.ts'
import { driveGoal, type GoalEvent, type GoalRoundResult, type GoalRunnerPorts } from '../../src/runtime/goal-runner.ts'
import type { TodoItem, Usage } from '../../src/runtime/types.ts'

const ZERO: Usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 }

function result(overrides: Partial<GoalRoundResult> = {}): GoalRoundResult {
  return { ok: true, usage: ZERO, todos: [{ content: 'a', status: 'pending' }], toolCalls: 1, started: true, ...overrides }
}

interface Harness {
  ports: GoalRunnerPorts
  goal(): GoalState
  events: GoalEvent[]
  saves: GoalState[]
  setCurrent(value: boolean): void
  setArmed(value: boolean): void
  setBusy(value: boolean): void
  setTodos(value: TodoItem[]): void
}

function harness(goal: GoalState, rounds: GoalRoundResult[], options: {
  todos?: TodoItem[]
  stalledRoundsLimit?: number
} = {}): Harness {
  let current = goal
  let currentFlag = true
  let armed = true
  let busy = false
  let todos = options.todos ?? [{ content: 'a', status: 'pending' }]
  const events: GoalEvent[] = []
  const saves: GoalState[] = []
  let now = 1_700_000_000_000
  const ports: GoalRunnerPorts = {
    goal,
    stalledRoundsLimit: options.stalledRoundsLimit ?? 3,
    now: () => { now += 1; return now },
    isArmed: () => armed,
    isCurrent: () => currentFlag,
    isBusy: () => busy,
    tryEnter: () => new AbortController(),
    leave: () => { /* the fake controller owns no gate */ },
    todos: () => todos,
    save: async next => { current = next; saves.push(next) },
    emit: event => { events.push(event) },
    runRound: async (_input, _signal, onAdmit) => {
      await onAdmit()
      await onAdmit() // idempotent admission: a loop may call the hook twice
      const next = rounds.shift()
      if (next === undefined) throw new Error('fake round exhausted')
      if (next.todos !== null) todos = [...next.todos]
      return next
    },
  }
  return {
    ports,
    goal: () => current,
    events,
    saves,
    setCurrent: value => { currentFlag = value },
    setArmed: value => { armed = value },
    setBusy: value => { busy = value },
    setTodos: value => { todos = value },
  }
}

test('待办全部完成：complete 并停下', async () => {
  const goal = createGoal({ objective: 'x', now: 1, id: 'goal-1' })
  const h = harness(goal, [result({ todos: [{ content: 'a', status: 'completed' }] })])
  await driveGoal(h.ports)
  assert.equal(h.goal().phase, 'complete')
  assert.equal(h.goal().roundsStarted, 1)
  assert.equal(h.events.at(-1)?.type, 'goal-end')
})

test('轮次上限：最后一轮后 blocked(round-limit)，不抛异常', async () => {
  const goal = createGoal({ objective: 'x', now: 1, id: 'goal-1', maxRounds: 1 })
  const h = harness(goal, [result()])
  await driveGoal(h.ports)
  assert.equal(h.goal().phase, 'blocked')
  assert.equal(h.goal().blocker?.code, 'round-limit')
  assert.equal(h.goal().roundsStarted, 1)
})

test('人类占用门时不开轮', async () => {
  const goal = createGoal({ objective: 'x', now: 1, id: 'goal-1' })
  const h = harness(goal, [result()])
  h.setBusy(true)
  await driveGoal(h.ports)
  assert.equal(h.goal().roundsStarted, 0)
  assert.equal(h.goal().phase, 'active')
})

test('准入只计一次：runRound 调两次 onAdmit 仍只加一轮', async () => {
  const goal = createGoal({ objective: 'x', now: 1, id: 'goal-1' })
  const h = harness(goal, [result({ todos: [{ content: 'a', status: 'completed' }] })])
  await driveGoal(h.ports)
  assert.equal(h.goal().roundsStarted, 1)
})

test('取消：paused(canceled)，不自动重启', async () => {
  const goal = createGoal({ objective: 'x', now: 1, id: 'goal-1' })
  const h = harness(goal, [result({ ok: false, code: 'CANCELED', message: 'stop' })])
  await driveGoal(h.ports)
  assert.equal(h.goal().phase, 'paused')
  assert.equal(h.goal().blocker?.code, 'canceled')
  assert.equal(h.saves.filter(item => item.phase === 'active').length, 1)
})

test('超时：paused(timeout)；其他错误：paused(error)', async () => {
  const timeout = harness(createGoal({ objective: 'x', now: 1, id: 'goal-1' }), [
    result({ ok: false, code: 'TIMEOUT', message: 'stalled' }),
  ])
  await driveGoal(timeout.ports)
  assert.equal(timeout.goal().blocker?.code, 'timeout')

  const error = harness(createGoal({ objective: 'x', now: 1, id: 'goal-1' }), [
    result({ ok: false, code: 'PROVIDER', message: 'boom' }),
  ])
  await driveGoal(error.ports)
  assert.equal(error.goal().blocker?.code, 'error')
})

test('连续 3 轮无工具、待办不变：blocked(stalled)', async () => {
  const goal = createGoal({ objective: 'x', now: 1, id: 'goal-1' })
  const h = harness(goal, [result({ toolCalls: 0 }), result({ toolCalls: 0 }), result({ toolCalls: 0 })])
  await driveGoal(h.ports)
  assert.equal(h.goal().stalledRounds, 3)
  assert.equal(h.goal().phase, 'blocked')
  assert.equal(h.goal().blocker?.code, 'stalled')
})

test('只读工具也算进展：连续 4 轮 toolCalls>0 不触发停滞', async () => {
  const goal = createGoal({ objective: 'x', now: 1, id: 'goal-1', maxRounds: 4 })
  const h = harness(goal, [result(), result(), result(), result()])
  await driveGoal(h.ports)
  assert.equal(h.goal().stalledRounds, 0)
  assert.equal(h.goal().blocker?.code, 'round-limit')
})

test('令牌 80%/100% 只发提醒，目标继续', async () => {
  const goal = createGoal({ objective: 'x', now: 1, id: 'goal-1', maxTokens: 100, maxRounds: 2 })
  const h = harness(goal, [
    result({ usage: { promptTokens: 0, completionTokens: 0, totalTokens: 90 }, toolCalls: 1 }),
    result({ usage: { promptTokens: 0, completionTokens: 0, totalTokens: 20 }, toolCalls: 1 }),
  ])
  await driveGoal(h.ports)
  const warnings = h.events.filter(event => event.type === 'goal-warning').map(event => event.type === 'goal-warning' ? event.kind : '')
  assert.deepEqual(warnings, ['tokens80', 'tokens100'])
  assert.equal(h.goal().phase, 'blocked')
  assert.equal(h.goal().blocker?.code, 'round-limit')
})

test('clear/replace 后旧驱动不再写回', async () => {
  const goal = createGoal({ objective: 'x', now: 1, id: 'goal-1' })
  const h = harness(goal, [result()])
  const original = h.ports.runRound
  h.ports.runRound = async (input, signal, onAdmit) => {
    h.setCurrent(false)
    return await original(input, signal, onAdmit)
  }
  const before = h.saves.length
  await driveGoal(h.ports)
  assert.equal(h.saves.length, before)
  assert.equal(h.goal().phase, 'active')
})
