// 回合状态：上下文是不可变快照，门闩独占一个在飞回合与它的取消令牌。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { RuntimeError } from '../../src/runtime/errors.ts'
import { TurnGate, createTurn, createTurnContext } from '../../src/runtime/turn-context.ts'

test('TurnContext 是快照：构造后字段与传入值一致', () => {
  const turn = createTurn({ turnIndex: 3, message: 'hi', now: () => 1234 })
  const context = createTurnContext({ turn, session: 'abcd1234', cwd: '/work', model: 'm', permission: 'plan' })
  assert.deepEqual(context, { turn: { id: 'turn-3', index: 3, startedAt: 1234, input: 'hi' }, session: 'abcd1234', cwd: '/work', model: 'm', permission: 'plan' })
})

test('TurnGate 独占：第二个进入者得到 BUSY，释放后可再次进入', () => {
  const gate = new TurnGate()
  assert.equal(gate.busy, false)
  assert.equal(gate.signal, null)
  const first = gate.enter()
  assert.equal(gate.busy, true)
  assert.equal(gate.signal, first.signal)
  assert.throws(() => gate.enter(), (error: unknown) => error instanceof RuntimeError && error.code === 'BUSY')
  gate.leave(first)
  assert.equal(gate.busy, false)
  assert.doesNotThrow(() => gate.enter().abort(new RuntimeError('CANCELED', 'cleanup')))
})

test('TurnGate 只认自己的令牌：别人的 leave 不会释放', () => {
  const gate = new TurnGate()
  const mine = gate.enter()
  gate.leave(new AbortController())
  assert.equal(gate.busy, true)
  gate.leave(mine)
  assert.equal(gate.busy, false)
})

test('TurnGate 取消：返回是否命中，reason 原样传给 signal', () => {
  const gate = new TurnGate()
  assert.equal(gate.abort(new RuntimeError('CANCELED', 'nothing to do')), false)
  const controller = gate.enter()
  assert.equal(gate.abort(new RuntimeError('CANCELED', 'canceled by test')), true)
  assert.equal(controller.signal.aborted, true)
  assert.equal((controller.signal.reason as RuntimeError).message, 'canceled by test')
})

test('TurnGate 幂等断言与等待：忙时给调用方措辞，闲时立即返回', async () => {
  const gate = new TurnGate()
  gate.assertIdle('load session')
  const controller = gate.enter()
  assert.throws(
    () => gate.assertIdle('load session'),
    (error: unknown) => error instanceof RuntimeError && error.code === 'BUSY' && error.message === 'load session is not allowed while a prompt is running',
  )
  assert.equal(await gate.waitIdle(1), false)
  gate.leave(controller)
  assert.equal(await gate.waitIdle(1), true)
})
