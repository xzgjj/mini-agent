// 重复调用护栏：3/5 只提醒，8 次副作用不执行；规范化只消除键序差异。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { canonicalArguments, toolSignature } from '../../src/runtime/canonical.ts'
import { runLoop } from '../../src/runtime/loop.ts'
import { RepeatGuard, REPEAT_STOP_COUNT, repeatReminderMessage } from '../../src/runtime/repeat-guard.ts'
import type { ChatProvider } from '../../src/runtime/factory.ts'
import type { LoopEvent } from '../../src/runtime/loop.ts'
import type { ChatMessage, ProviderResult, ToolCall } from '../../src/runtime/types.ts'
import { textOf } from '../../src/runtime/types.ts'

function result(partial: Partial<ProviderResult>): ProviderResult {
  return {
    content: '',
    reasoning: '',
    toolCalls: [],
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    finishReason: 'stop',
    ...partial,
  }
}

function call(name: string, id: string, args = '{"path":"a"}'): ToolCall {
  return { id, name, arguments: args }
}

test('规范化：键序与空白不产生新签名，数组顺序仍然有语义', () => {
  assert.equal(canonicalArguments('{"b":2,"a":1}'), '{"a":1,"b":2}')
  assert.equal(toolSignature('read', '{"b":2,"a":1}'), toolSignature('read', '{ "a": 1, "b": 2 }'))
  assert.notEqual(toolSignature('read', '{"a":[1,2]}'), toolSignature('read', '{"a":[2,1]}'))
  assert.equal(canonicalArguments('not json'), 'not json')
})

test('RepeatGuard：3/5 提醒，8 次不提醒；换签名重置', () => {
  const guard = new RepeatGuard()
  assert.equal(guard.observe(call('read', '1')).reminder, undefined)
  assert.equal(guard.observe(call('read', '2')).reminder, undefined)
  const third = guard.observe(call('read', '3'))
  assert.equal(third.reminder?.level, 3)
  assert.match(repeatReminderMessage([third.reminder!]), /\[repeat-reminder\]/u)
  assert.equal(guard.observe(call('read', '4')).reminder, undefined)
  assert.equal(guard.observe(call('read', '5')).reminder?.level, 5)
  assert.equal(guard.observe(call('read', '6')).reminder, undefined)
  assert.equal(guard.observe(call('read', '7')).reminder, undefined)
  assert.equal(guard.observe(call('read', '8')).reminder, undefined)
  assert.equal(guard.observe(call('read', '9', '{"path":"b"}')).count, 1)
  assert.equal(REPEAT_STOP_COUNT, 8)
})

test('RepeatGuard：同签名同结果才判定重复正文', () => {
  const guard = new RepeatGuard()
  guard.observe(call('read', '1'))
  assert.equal(guard.noteResult('same'), false)
  assert.equal(guard.noteResult('same'), true)
  assert.equal(guard.noteResult('changed'), false)
  guard.observe(call('read', '2', '{"path":"b"}'))
  assert.equal(guard.noteResult('same'), false)
})

test('循环：第 3/5 次注入一条合成 user 提醒，工具结果仍在', async () => {
  let step = 0
  const provider = {
    stream: async () => {
      step += 1
      if (step <= 5) return result({ toolCalls: [call('read', `c${String(step)}`)] })
      return result({ content: 'done' })
    },
  } as unknown as ChatProvider
  const events: LoopEvent[] = []
  const messages: ChatMessage[] = [{ role: 'user', content: 'go' }]
  const runtime = {
    schemas: () => [],
    isReadOnly: () => true,
    execute: async (toolCall: ToolCall) => ({ content: `body-${toolCall.id}`, isError: false }),
  }
  await runLoop({
    provider,
    messages,
    toolContext: { cwd: process.cwd(), permission: 'allow' },
    toolRuntime: runtime as never,
    onEvent: event => events.push(event),
  })
  const reminders = events.filter((event): event is Extract<LoopEvent, { type: 'loop-reminder' }> => event.type === 'loop-reminder')
  assert.deepEqual(reminders.map(event => event.level), [3, 5])
  assert.equal(messages.filter(message => message.role === 'user').length, 3)
  assert.equal(messages.filter(message => textOf(message.content).startsWith('[repeat-reminder]')).length, 2)
})

test('循环：todo_write 成功后发 todo-updated，事件与持久状态一致', async () => {
  let step = 0
  let items: { content: string; status: 'pending' | 'in_progress' | 'completed' }[] = []
  const provider = {
    stream: async () => {
      step += 1
      if (step === 1) {
        return result({
          toolCalls: [{
            id: 't1',
            name: 'todo_write',
            arguments: JSON.stringify({ todos: [{ content: '修 CI', status: 'in_progress' }] }),
          }],
        })
      }
      return result({ content: 'done' })
    },
  } as unknown as ChatProvider
  const events: LoopEvent[] = []
  await runLoop({
    provider,
    messages: [{ role: 'user', content: 'plan' }],
    toolContext: {
      cwd: process.cwd(),
      permission: 'allow',
      todos: {
        get items() { return items },
        async replace(next) { items = [...next] },
      },
    },
    onEvent: event => events.push(event),
  })
  const updated = events.find((event): event is Extract<LoopEvent, { type: 'todo-updated' }> => event.type === 'todo-updated')
  assert.deepEqual(updated?.todos, [{ content: '修 CI', status: 'in_progress' }])
  assert.deepEqual(items, [{ content: '修 CI', status: 'in_progress' }])
})

test('循环：第 8 次副作用调用不执行，回填 ERROR LOOP 并中止', async () => {
  let step = 0
  let executed = 0
  const provider = {
    stream: async () => {
      step += 1
      return result({ toolCalls: [call('write', `c${String(step)}`, '{"path":"same.txt","content":"x"}')] })
    },
  } as unknown as ChatProvider
  const messages: ChatMessage[] = [{ role: 'user', content: 'loop' }]
  const runtime = {
    schemas: () => [],
    isReadOnly: () => false,
    execute: async () => {
      executed += 1
      return { content: 'Wrote 1 byte', isError: false }
    },
  }
  await assert.rejects(
    runLoop({
      provider,
      messages,
      toolContext: { cwd: process.cwd(), permission: 'allow' },
      toolRuntime: runtime as never,
    }),
    /repeated identical tool call write 8 times/u,
  )
  assert.equal(executed, 7)
  assert.equal(messages.filter(message => textOf(message.content).startsWith('ERROR LOOP')).length, 1)
  assert.equal(messages.filter(message => message.role === 'tool').length, 8)
})
