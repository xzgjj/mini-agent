// 回合循环：文本、工具回填、空回复、工具失败不影响回合。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { runLoop } from '../../src/runtime/loop.ts'
import { RuntimeError } from '../../src/runtime/errors.ts'
import type { OpenAIProvider } from '../../src/runtime/provider.ts'
import type { ChatMessage, ProviderResult } from '../../src/runtime/types.ts'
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

function fakeProvider(steps: ProviderResult[]): OpenAIProvider {
  let index = 0
  return {
    stream: async () => {
      const step = steps[index]
      index += 1
      if (step === undefined) throw new Error('fake provider ran out of steps')
      return step
    },
  } as unknown as OpenAIProvider
}

const base = { cwd: process.cwd(), permission: 'allow' as const }

test('纯文本回复：一步结束，消息追加 assistant', async () => {
  const messages: ChatMessage[] = [{ role: 'user', content: 'hi' }]
  const out = await runLoop({ provider: fakeProvider([result({ content: 'hello' })]), messages, toolContext: base })
  assert.equal(out.text, 'hello')
  assert.equal(out.steps, 1)
  assert.equal(out.usage.totalTokens, 2)
  assert.equal(messages.at(-1)?.role, 'assistant')
})

test('工具调用：执行结果回填为 tool 消息，再走一步', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-min-loop-'))
  await writeFile(join(cwd, 'a.txt'), 'content-a', 'utf8')
  const messages: ChatMessage[] = [{ role: 'user', content: 'read a.txt' }]
  const provider = fakeProvider([
    result({ toolCalls: [{ id: 'c1', name: 'read', arguments: JSON.stringify({ path: 'a.txt' }) }] }),
    result({ content: 'done' }),
  ])
  const out = await runLoop({ provider, messages, toolContext: { cwd, permission: 'allow' } })
  assert.equal(out.steps, 2)
  assert.equal(out.toolCalls, 1)
  assert.equal(messages.at(-1)?.role, 'assistant')
  const tool = messages.find(message => message.role === 'tool')
  assert.match(textOf(tool?.content), /content-a/)
  await rm(cwd, { recursive: true, force: true })
})

test('工具失败以 ERROR 文本回填，不终止回合', async () => {
  const messages: ChatMessage[] = [{ role: 'user', content: 'x' }]
  const provider = fakeProvider([
    result({ toolCalls: [{ id: 'c1', name: 'nope', arguments: '{}' }] }),
    result({ content: 'recovered' }),
  ])
  const out = await runLoop({ provider, messages, toolContext: base })
  assert.equal(out.text, 'recovered')
  assert.match(textOf(messages.find(message => message.role === 'tool')?.content), /ERROR TOOL/)
})

test('tools 传函数时每步重读：计划批准后同一回合即拿到写工具', async () => {
  let mode: 'plan' | 'acceptEdits' = 'plan'
  const seen: string[][] = []
  const schema = (name: string) => ({ type: 'function' as const, function: { name, description: name, parameters: {} } })
  const provider = {
    stream: async (_messages: ChatMessage[], tools: readonly { function: { name: string } }[]) => {
      seen.push(tools.map(tool => tool.function.name))
      if (seen.length === 1) {
        return result({ toolCalls: [{ id: 'c1', name: 'exit_plan_mode', arguments: JSON.stringify({ plan: '1. 改 README' }) }] })
      }
      return result({ content: 'done' })
    },
  } as unknown as OpenAIProvider
  const messages: ChatMessage[] = [{ role: 'user', content: 'plan it' }]
  await runLoop({
    provider,
    messages,
    tools: () => (mode === 'plan' ? [schema('read'), schema('exit_plan_mode')] : [schema('read'), schema('write')]),
    toolContext: {
      cwd: process.cwd(),
      get permission() {
        return mode === 'plan' ? ('plan' as const) : ('acceptEdits' as const)
      },
      approvePlan: async () => {
        mode = 'acceptEdits'
        return { approved: true }
      },
    },
  })
  assert.deepEqual(seen[0], ['read', 'exit_plan_mode'])
  assert.deepEqual(seen[1], ['read', 'write'])
  assert.match(textOf(messages.find(message => message.role === 'tool')?.content), /approved the plan/)
})

test('没有步数上限：第 64、200 步继续，直到模型自然收口', async () => {
  let step = 0
  const provider = {
    stream: async () => {
      step += 1
      if (step <= 200) {
        return result({ toolCalls: [{ id: `c${String(step)}`, name: 'read', arguments: JSON.stringify({ path: `missing-${String(step)}.txt` }) }] })
      }
      return result({ content: 'done' })
    },
  } as unknown as OpenAIProvider
  const messages: ChatMessage[] = [{ role: 'user', content: 'loop' }]
  const out = await runLoop({ provider, messages, toolContext: base })
  assert.equal(out.steps, 201)
  assert.equal(out.text, 'done')
  assert.equal(messages.filter(message => message.role === 'tool').length, 200)
})

test('连续 8 次同参同结果只读调用中止，前 7 次执行、第 8 次回填 ERROR LOOP', async () => {
  let step = 0
  const provider = {
    stream: async () => {
      step += 1
      return result({ toolCalls: [{ id: `c${String(step)}`, name: 'read', arguments: '{"path":"x"}' }] })
    },
  } as unknown as OpenAIProvider
  const messages: ChatMessage[] = [{ role: 'user', content: 'repeat' }]
  await assert.rejects(runLoop({ provider, messages, toolContext: base }), /repeated identical tool call read 8 times with the same result/)
  const looped = messages.filter(message => message.role === 'tool' && textOf(message.content).startsWith('ERROR LOOP'))
  assert.equal(looped.length, 1)
  assert.equal(messages.filter(message => message.role === 'tool').length, 8)
})

test('工具抛非 RuntimeError 时仍回填 tool 消息，tool_call 不悬空', async () => {
  const seen: ChatMessage[][] = []
  const calls = [
    { id: 'c1', name: 'boom', arguments: '{}' },
    { id: 'c2', name: 'read', arguments: '{"path":"x"}' },
  ]
  const provider = {
    stream: async (messages: ChatMessage[]) => {
      seen.push(messages.map(message => ({ ...message })))
      return seen.length === 1 ? result({ toolCalls: calls }) : result({ content: 'recovered' })
    },
  } as unknown as OpenAIProvider
  const runtime = {
    execute: async (call: { id: string }) => {
      if (call.id === 'c1') throw new TypeError("Cannot read properties of null (reading 'length')")
      return { content: 'ok', isError: false }
    },
  }
  const messages: ChatMessage[] = [{ role: 'user', content: 'x' }]
  const out = await runLoop({ provider, messages, toolContext: base, toolRuntime: runtime as never })
  assert.equal(out.text, 'recovered')
  const toolMessages = messages.filter(message => message.role === 'tool')
  assert.deepEqual(toolMessages.map(message => message.toolCallId), ['c1', 'c2'])
  assert.match(textOf(toolMessages[0]?.content), /ERROR INTERNAL: Cannot read properties of null/u)
  assert.match(textOf(toolMessages[1]?.content), /ok/u)
  // 下一轮请求里每个 tool_call 都有对应 tool 消息（provider 不会再 400）。
  const followUp = seen[1] ?? []
  const assistant = followUp.find(message => message.role === 'assistant' && message.toolCalls !== undefined)
  const answered = new Set(followUp.filter(message => message.role === 'tool').map(message => message.toolCallId))
  assert.deepEqual(assistant?.toolCalls?.map(call => call.id), ['c1', 'c2'])
  assert.equal(assistant?.toolCalls?.every(call => answered.has(call.id)), true)
})

test('工具事件回调抛错时也补齐 tool 消息，下一轮不会 400', async () => {
  const messages: ChatMessage[] = [{ role: 'user', content: 'x' }]
  const provider = fakeProvider([
    result({
      toolCalls: [
        { id: 'c1', name: 'read', arguments: '{"path":"a"}' },
        { id: 'c2', name: 'read', arguments: '{"path":"b"}' },
      ],
    }),
  ])
  await assert.rejects(
    runLoop({
      provider,
      messages,
      toolContext: base,
      onEvent: event => {
        if (event.type === 'tool-start') throw new Error('listener died')
      },
    }),
    /listener died/,
  )
  const answered = messages.filter(message => message.role === 'tool').map(message => message.toolCallId)
  assert.deepEqual(answered, ['c1', 'c2'])
  // The listener threw on `tool-start`, before either call was dispatched.
  assert.match(textOf(messages.at(-1)?.content), /^ERROR TOOL_NOT_STARTED:/u)
})

test('provider 返回 toolCalls: null 时按纯文本收尾，不抛 null.length', async () => {
  const provider = {
    stream: async () => ({ ...result({ content: 'ok' }), toolCalls: null }),
  } as unknown as OpenAIProvider
  const messages: ChatMessage[] = [{ role: 'user', content: 'x' }]
  const out = await runLoop({ provider, messages, toolContext: base })
  assert.equal(out.text, 'ok')
  assert.equal(messages.at(-1)?.role, 'assistant')
})

test('空回复 → EMPTY（退出码 5）', async () => {
  await assert.rejects(
    runLoop({ provider: fakeProvider([result({})]), messages: [{ role: 'user', content: 'x' }], toolContext: base }),
    (error: unknown) => error instanceof RuntimeError && error.code === 'EMPTY',
  )
})

test('外部取消 → CANCELED', async () => {
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    runLoop({
      provider: { stream: async () => { throw new RuntimeError('CANCELED', 'stop') } } as unknown as OpenAIProvider,
      messages: [{ role: 'user', content: 'x' }],
      toolContext: base,
      signal: controller.signal,
    }),
    (error: unknown) => error instanceof RuntimeError && error.code === 'CANCELED',
  )
})
