// `/goal` 语法：控制词必须占满整行；其余文本是目标；状态行覆盖四种 phase。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { formatGoalStatus, parseGoalCommand } from '../../src/runtime/goal-command.ts'
import { createGoal, completeGoal, blockGoal, pauseGoal } from '../../src/runtime/goal.ts'
import { RuntimeError } from '../../src/runtime/errors.ts'

test('空参数显示状态；普通文本创建目标', () => {
  assert.deepEqual(parseGoalCommand(''), { action: 'show' })
  assert.deepEqual(parseGoalCommand('完成 S1-S5'), { action: 'create', objective: '完成 S1-S5' })
  assert.deepEqual(parseGoalCommand('  pause after verification  '), {
    action: 'create',
    objective: 'pause after verification',
  })
})

test('控制词只有独占整行才生效', () => {
  assert.deepEqual(parseGoalCommand('pause'), { action: 'pause' })
  assert.deepEqual(parseGoalCommand('resume'), { action: 'resume' })
  assert.deepEqual(parseGoalCommand('clear'), { action: 'clear' })
  assert.deepEqual(parseGoalCommand('edit 新目标'), { action: 'edit', objective: '新目标' })
  assert.throws(() => parseGoalCommand('edit'), RuntimeError)
})

test('状态行：active/paused/blocked/complete 都给出下一步', () => {
  const base = createGoal({ objective: 'x', now: 1, id: 'goal-1' })
  const active = formatGoalStatus({ ...base, armed: true }, 61_000)
  assert.match(active, /active/u)
  assert.match(active, /续行已启用/u)
  assert.match(active, /轮次 0\/200/u)
  assert.match(active, /活跃 1m/u)

  const paused = formatGoalStatus({ ...pauseGoal(base, { code: 'canceled', message: 'paused' }, 2), armed: false }, 2)
  assert.match(paused, /paused/u)
  assert.match(paused, /\/goal resume/u)

  const blocked = formatGoalStatus({ ...blockGoal(base, { code: 'round-limit', message: 'done' }, 2), armed: false }, 2)
  assert.match(blocked, /blocked/u)
  assert.match(blocked, /round-limit/u)

  const complete = formatGoalStatus({ ...completeGoal(base, 2), armed: false }, 2)
  assert.match(complete, /complete/u)
  assert.match(complete, /\/goal clear/u)
})

test('无目标时打印用法', () => {
  const text = formatGoalStatus(null)
  assert.match(text, /没有目标/u)
  assert.match(text, /\/goal <objective>/u)
})
