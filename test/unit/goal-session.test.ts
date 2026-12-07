// 会话级 goal：显式创建、编辑、暂停/恢复、清除墓碑、重载后不自动续行。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { GoalSession, type GoalSessionEvent } from '../../src/runtime/goal-session.ts'
import { DEFAULT_GOAL_CONFIG, type GoalConfig } from '../../src/settings/goal.ts'
import { createGoal, type GoalState } from '../../src/runtime/goal.ts'
import { RuntimeError } from '../../src/runtime/errors.ts'
import type { GoalRoundResult } from '../../src/runtime/goal-runner.ts'

const CONFIG: GoalConfig = { ...DEFAULT_GOAL_CONFIG, autoContinue: false }

function session(options: {
  goal?: GoalState | null
  config?: Partial<GoalConfig>
  busy?: boolean
  persist?: (goal: GoalState | null) => Promise<void>
} = {}) {
  let persisted: GoalState | null = null
  const events: GoalSessionEvent[] = []
  let busy = options.busy ?? true
  const goal = new GoalSession({
    config: { ...CONFIG, ...options.config },
    hasSession: () => true,
    persist: async next => {
      if (options.persist !== undefined) await options.persist(next)
      persisted = next
    },
    emit: event => { events.push(event) },
    todos: () => [],
    isBusy: () => busy,
    tryEnter: () => new AbortController(),
    leave: () => { /* no gate in this fake */ },
    runRound: async (): Promise<GoalRoundResult> => {
      throw new Error('no round expected in this test')
    },
  })
  if (options.goal !== undefined) goal.load(options.goal)
  return {
    goal,
    events,
    persisted: () => persisted,
    setBusy: (value: boolean) => { busy = value },
  }
}

test('显式创建：active + 按 autoContinue 决定 armed，落盘一次', async () => {
  const h = session()
  const view = await h.goal.create('完成 S1-S5')
  assert.equal(view.phase, 'active')
  assert.equal(view.armed, false)
  assert.equal(h.persisted()?.objective, '完成 S1-S5')
  assert.equal(h.persisted()?.maxRounds, 200)
  assert.equal(h.events.some(event => event.type === 'goal-start'), true)
})

test('未完成 goal 不能被第二个 create 替换；edit 不改变 phase', async () => {
  const h = session()
  await h.goal.create('旧目标')
  await assert.rejects(h.goal.create('新目标'), RuntimeError)
  const edited = await h.goal.edit('新目标')
  assert.equal(edited.objective, '新目标')
  assert.equal(edited.phase, 'active')
  assert.equal(edited.armed, false)
})

test('pause 停用续行；resume 重新启用；clear 写 null 墓碑', async () => {
  const h = session()
  await h.goal.create('x')
  const paused = await h.goal.pause()
  assert.equal(paused.phase, 'paused')
  assert.equal(paused.armed, false)
  const resumed = await h.goal.resume()
  assert.equal(resumed.phase, 'active')
  assert.equal(resumed.armed, true)
  await h.goal.clear()
  assert.equal(h.goal.view(), null)
  assert.equal(h.persisted(), null)
  const last = h.events.at(-1)
  assert.equal(last?.type, 'goal-state')
  assert.equal(last?.type === 'goal-state' ? last.goal : undefined, null)
})

test('load 后一律 disarmed；resume 才重新武装', async () => {
  const persisted = createGoal({ objective: 'old', now: 1, id: 'goal-1' })
  const h = session({ goal: persisted })
  assert.equal(h.goal.view()?.armed, false)
  const resumed = await h.goal.resume()
  assert.equal(resumed.armed, true)
})

test('轮次耗尽的 blocked goal 不能 resume；complete 不能 edit', async () => {
  const exhausted = createGoal({ objective: 'x', now: 1, id: 'goal-1', maxRounds: 1 })
  exhausted.roundsStarted = 1
  exhausted.phase = 'blocked'
  const h = session({ goal: exhausted })
  await assert.rejects(h.goal.resume(), RuntimeError)

  const complete = session({ goal: { ...createGoal({ objective: 'x', now: 1, id: 'goal-2' }), phase: 'complete' } })
  await assert.rejects(complete.goal.edit('y'), RuntimeError)
})

test('没有 goal 时 pause/resume/clear 都是 CONFIG，不写盘', async () => {
  const h = session()
  await assert.rejects(h.goal.pause(), RuntimeError)
  await assert.rejects(h.goal.resume(), RuntimeError)
  await assert.rejects(h.goal.clear(), RuntimeError)
  assert.equal(h.persisted(), null)
})

test('clear 先停掉续行再落墓碑：落盘失败也保持 disarmed', async () => {
  let failTombstone = false
  const h = session({
    persist: async next => {
      if (failTombstone && next === null) throw new Error('disk full')
    },
  })
  await h.goal.create('x')
  failTombstone = true
  await assert.rejects(h.goal.clear(), /disk full/u)
  assert.equal(h.goal.view()?.phase, 'active')
  assert.equal(h.goal.view()?.armed, false)
  assert.equal(h.persisted()?.objective, 'x')
})

test('disarm 只停续行，phase 仍 active', async () => {
  const h = session({ goal: createGoal({ objective: 'x', now: 1, id: 'goal-1' }) })
  h.goal.disarm()
  assert.equal(h.goal.view()?.phase, 'active')
  assert.equal(h.goal.view()?.armed, false)
})
