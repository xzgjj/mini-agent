// 回合内核：一次调用覆盖压缩 → 用户消息 → 循环 → 统计 → 落盘（成功与失败）。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { RuntimeError } from '../../src/runtime/errors.ts'
import { runLoop } from '../../src/runtime/loop.ts'
import { runTurn, createTurn, compactTranscript } from '../../src/runtime/turn.ts'
import { LiveTranscript } from '../../src/runtime/live-transcript.ts'
import type { TurnSession } from '../../src/runtime/turn.ts'
import { createTurnContext } from '../../src/runtime/turn-context.ts'
import type { OpenAIProvider } from '../../src/runtime/provider.ts'
import type { TurnStats } from '../../src/runtime/turn-stats.ts'
import type { ChatMessage, ProviderResult, TodoItem } from '../../src/runtime/types.ts'
import { textOf } from '../../src/runtime/types.ts'

function result(partial: Partial<ProviderResult>): ProviderResult {
  return {
    content: '',
    reasoning: '',
    toolCalls: [],
    usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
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

interface Written {
  appended: ChatMessage[][]
  stats: TurnStats[]
  errors: { turnId: string; code: string; message: string }[]
  todos: TodoItem[][]
}

function fakeSession(id: string | null = 'abcd1234'): { session: TurnSession; written: Written } {
  const written: Written = { appended: [], stats: [], errors: [], todos: [] }
  const session = {
    get id() {
      return id
    },
    ensure: async () => undefined,
    append: async (_id: string, messages: readonly ChatMessage[]) => {
      written.appended.push(messages.map(message => ({ ...message })))
    },
    appendTurnStats: async (_id: string, stats: TurnStats) => {
      written.stats.push(stats)
    },
    appendError: async (_id: string, input: { turnId: string; code: string; message: string }) => {
      written.errors.push(input)
    },
    appendTodos: async (_id: string, items: readonly TodoItem[]) => {
      written.todos.push([...items])
    },
  } satisfies TurnSession
  return { session, written }
}

const base = { cwd: process.cwd(), permission: 'allow' as const }

function options(overrides: Partial<Parameters<typeof runTurn>[0]> = {}) {
  return {
    context: createTurnContext({
      turn: createTurn({ turnIndex: 1, message: 'hi' }),
      session: null,
      cwd: process.cwd(),
      model: 'test-model',
      permission: 'ask',
    }),
    input: 'hi',
    provider: fakeProvider([result({ content: 'hello' })]),
    messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'earlier' }, { role: 'assistant', content: 'ok' }] as ChatMessage[],
    tools: () => [],
    toolRuntime: { schemas: () => [], execute: async () => ({ content: 'x', isError: false }) } as never,
    toolContext: base,
    ...overrides,
  }
}

test('成功回合：追加用户消息、落盘切片、终态统计唯一', async () => {
  const { session, written } = fakeSession()
  const messages: ChatMessage[] = [{ role: 'system', content: 'sys' }]
  const outcome = await runTurn(options({ messages, session, input: 'hi' }))
  assert.equal(outcome.ok, true)
  assert.equal(outcome.ok && outcome.text, 'hello')
  assert.equal(outcome.ok && outcome.persisted, true)
  assert.deepEqual(messages.map(message => message.role), ['system', 'user', 'assistant'])
  // 落盘切片从用户消息开始，system 不重复写入。
  assert.deepEqual(written.appended[0]?.map(message => message.role), ['user', 'assistant'])
  assert.equal(written.stats.length, 1)
  assert.equal(written.stats[0]?.final, true)
})

test('失败回合：仍落盘切片与 turn-error，转录无悬空 tool_call', async () => {
  const { session, written } = fakeSession()
  const messages: ChatMessage[] = [{ role: 'system', content: 'sys' }]
  const provider = {
    stream: async () => {
      throw new RuntimeError('TRANSPORT', 'socket closed')
    },
  } as unknown as OpenAIProvider
  const outcome = await runTurn(options({ messages, session, provider }))
  assert.equal(outcome.ok, false)
  assert.equal(!outcome.ok && outcome.started, true)
  assert.equal(!outcome.ok && outcome.error.code, 'TRANSPORT')
  assert.equal(written.errors.length, 1)
  assert.equal(written.errors[0]?.code, 'TRANSPORT')
  assert.equal(written.stats.length, 1)
})

test('压缩在用户消息之前：检查点先落盘，切片不含摘要', async () => {
  const { session, written } = fakeSession()
  const long = 'x'.repeat(4000)
  const messages: ChatMessage[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: long },
    { role: 'assistant', content: long },
  ]
  const persisted: { summary: string; focus: string }[] = []
  const outcome = await runTurn(options({
    messages,
    session,
    input: 'next',
    provider: fakeProvider([result({ content: 'SUMMARY' }), result({ content: 'done' })]),
    compaction: {
      contextWindow: 1000,
      persist: async (summary, focus) => {
        persisted.push({ summary, focus })
      },
    },
  }))
  assert.equal(outcome.ok, true)
  assert.deepEqual(persisted, [{ summary: 'SUMMARY', focus: '' }])
  assert.equal(textOf(messages[1]?.content).includes('会话摘要'), true)
  assert.deepEqual(messages.slice(2).map(message => message.role), ['user', 'assistant'])
  // 摘要由检查点承载，不进本轮切片。
  assert.deepEqual(written.appended[0]?.map(message => message.role), ['user', 'assistant'])
})

test('统计分两次到达：步结束给部分快照，收口给 final', async () => {
  const seen: boolean[] = []
  const outcome = await runTurn(options({
    messages: [{ role: 'system', content: 'sys' }],
    hooks: { onStats: stats => seen.push(stats.final) },
  }))
  assert.equal(outcome.ok, true)
  assert.deepEqual(seen, [false, true])
})

test('无会话时不落盘：persisted=false 且不写任何行', async () => {
  const messages: ChatMessage[] = [{ role: 'system', content: 'sys' }]
  const outcome = await runTurn(options({ messages, session: null }))
  assert.equal(outcome.ok, true)
  assert.equal(outcome.ok && outcome.persisted, false)
})

test('ensure 在压缩之前调用：懒分配的会话能承载检查点', async () => {
  const order: string[] = []
  const session: TurnSession = {
    get id() {
      return order.includes('ensure') ? 'abcd1234' : null
    },
    ensure: async () => {
      order.push('ensure')
    },
    append: async () => {
      order.push('append')
    },
    appendTurnStats: async () => undefined,
    appendError: async () => undefined,
    appendTodos: async () => undefined,
  }
  const messages: ChatMessage[] = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'y'.repeat(4000) }]
  await runTurn(options({
    messages,
    session,
    provider: fakeProvider([result({ content: 'S' }), result({ content: 'done' })]),
    compaction: { contextWindow: 1000, persist: async () => { order.push('persist') } },
  }))
  assert.deepEqual(order, ['ensure', 'persist', 'append'])
})

test('上下文溢出：压缩后重试一次，成功后继续本回合', async () => {
  const messages: ChatMessage[] = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'x'.repeat(4000) }]
  let calls = 0
  const provider = {
    stream: async () => {
      calls += 1
      if (calls === 1) throw new RuntimeError('CONTEXT', 'prompt too long')
      if (calls === 2) return result({ content: 'SUMMARY' })
      return result({ content: 'recovered' })
    },
  } as unknown as OpenAIProvider
  const persisted: string[] = []
  const outcome = await runTurn(options({
    messages,
    provider,
    compaction: {
      contextWindow: 0,
      persist: async summary => { persisted.push(summary) },
    },
  }))
  assert.equal(outcome.ok, true)
  assert.equal(outcome.ok && outcome.text, 'recovered')
  assert.deepEqual(persisted, ['SUMMARY'])
  assert.equal(calls, 3)
  assert.match(textOf(messages[1]?.content), /会话摘要/u)
})

test('上下文溢出：只重试一次，第二次 CONTEXT 原样失败', async () => {
  const messages: ChatMessage[] = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'x'.repeat(4000) }]
  let calls = 0
  const provider = {
    stream: async () => {
      calls += 1
      if (calls === 2) return result({ content: 'SUMMARY' })
      throw new RuntimeError('CONTEXT', 'still too long')
    },
  } as unknown as OpenAIProvider
  const outcome = await runTurn(options({
    messages,
    provider,
    compaction: { contextWindow: 0, persist: async () => undefined },
  }))
  assert.equal(outcome.ok, false)
  assert.equal(!outcome.ok && outcome.error.code, 'CONTEXT')
  assert.equal(calls, 3)
})

test('溢出压缩后只落盘压缩点之后的增量，摘要与保留尾不重复追加', async () => {
  const messages: ChatMessage[] = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'x'.repeat(4000) }]
  let calls = 0
  const provider = {
    stream: async () => {
      calls += 1
      if (calls === 1) throw new RuntimeError('CONTEXT', 'prompt too long')
      if (calls === 2) return result({ content: 'SUMMARY' })
      return result({ content: 'recovered' })
    },
  } as unknown as OpenAIProvider
  const { session, written } = fakeSession()
  const outcome = await runTurn(options({
    messages,
    session,
    provider,
    compaction: { contextWindow: 0, persist: async () => undefined },
  }))
  assert.equal(outcome.ok, true)
  const slice = written.appended[0] ?? []
  // 压缩点之前的行（含本回合的用户消息）已经并入检查点摘要，不能再追加一次。
  assert.deepEqual(slice.map(message => message.role), ['assistant'])
  assert.equal(slice.some(message => textOf(message.content).includes('SUMMARY')), false)
})

test('compactTranscript 拒绝空摘要（EMPTY），历史保持不变', async () => {
  const messages: ChatMessage[] = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'x' }]
  await assert.rejects(
    compactTranscript({
      provider: fakeProvider([result({ content: '   ' })]),
      transcript: new LiveTranscript(messages),
      contextWindow: 1000,
      reason: '手动压缩',
    }),
    (error: unknown) => error instanceof RuntimeError && error.code === 'EMPTY',
  )
  assert.equal(messages.length, 2)
})

test('工具流在循环内回填，不变量检查为 0 违规', async () => {
  const { findTranscriptViolations } = await import('../../src/runtime/transcript.ts')
  const messages: ChatMessage[] = [{ role: 'system', content: 'sys' }]
  const provider = fakeProvider([
    result({ toolCalls: [{ id: 'c1', name: 'read', arguments: '{}' }] }),
    result({ content: 'done' }),
  ])
  const runtime = { schemas: () => [], execute: async () => ({ content: 'file', isError: false }) }
  const outcome = await runTurn(options({ messages, provider, toolRuntime: runtime as never }))
  assert.equal(outcome.ok, true)
  assert.equal(outcome.repaired, 0)
  assert.deepEqual(findTranscriptViolations(messages), [])
})

test('spill：工具结果经落盘回调替换，spill.readRoots 注入工具上下文', async () => {
  const messages: ChatMessage[] = [{ role: 'system', content: 'sys' }]
  let seenReadRoots: readonly string[] = []
  const provider = fakeProvider([
    result({ toolCalls: [{ id: 'c1', name: 'bash', arguments: '{"command":"big"}' }] }),
    result({ content: 'done' }),
  ])
  const runtime = {
    schemas: () => [],
    isReadOnly: () => false,
    execute: async (_call: unknown, context: { readRoots?: readonly string[] }) => {
      seenReadRoots = context.readRoots ?? []
      return { content: 'x'.repeat(200_000), isError: false }
    },
  }
  const spill = {
    readRoots: ['/tmp/spill'],
    async saveText(input: { content: string }) {
      return { locator: '/tmp/spill/out.txt', bytes: Buffer.byteLength(input.content) }
    },
  }
  const outcome = await runTurn(options({
    messages,
    provider,
    toolRuntime: runtime as never,
    spill,
    toolContext: {
      cwd: process.cwd(),
      permission: 'allow',
      readRoots: ['/tmp/extra'],
    },
  }))
  assert.equal(outcome.ok, true)
  const toolMessage = messages.find(message => message.role === 'tool')
  assert.match(textOf(toolMessage?.content), /\[spilled: 200000 bytes omitted; full output: \/tmp\/spill\/out\.txt\]/u)
  assert.deepEqual(seenReadRoots, ['/tmp/extra', '/tmp/spill'])
})

test('回合从会话加载 todo 表，再注入每次工具调用', async () => {
  const { session } = fakeSession()
  session.loadTodos = async () => [{ content: '已有任务', status: 'pending' }]
  let seen: readonly TodoItem[] = []
  const provider = fakeProvider([
    result({ toolCalls: [{ id: 'c1', name: 'read', arguments: '{"path":"x"}' }] }),
    result({ content: 'done' }),
  ])
  const runtime = {
    schemas: () => [],
    isReadOnly: () => true,
    execute: async (_call: unknown, context: { todos?: { items: readonly TodoItem[] } }) => {
      seen = context.todos?.items ?? []
      return { content: 'x', isError: false }
    },
  }
  const outcome = await runTurn(options({ messages: [{ role: 'system', content: 'sys' }], session, provider, toolRuntime: runtime as never }))
  assert.equal(outcome.ok, true)
  assert.deepEqual(seen, [{ content: '已有任务', status: 'pending' }])
})

test('runLoop 直接调用仍保持旧语义（TurnRunner 之外的安全网）', async () => {
  const messages: ChatMessage[] = [{ role: 'user', content: 'x' }]
  await assert.rejects(
    runLoop({ provider: fakeProvider([result({})]), messages, toolContext: base }),
    (error: unknown) => error instanceof RuntimeError && error.code === 'EMPTY',
  )
})

test('工具上下文按调用实时读取：回合内从 plan 升到 acceptEdits 后立即生效', async () => {
  let mode: 'plan' | 'acceptEdits' = 'plan'
  const seen: string[] = []
  const provider = fakeProvider([
    result({ toolCalls: [{ id: 'c1', name: 'read', arguments: '{}' }] }),
    result({ toolCalls: [{ id: 'c2', name: 'read', arguments: '{}' }] }),
    result({ content: 'done' }),
  ])
  const runtime = {
    schemas: () => [],
    isReadOnly: () => true,
    execute: async (_call: unknown, context: { permission: string }) => {
      seen.push(context.permission)
      // 模拟 exit_plan_mode 批准：同一回合内切换权限。
      mode = 'acceptEdits'
      return { content: 'ok', isError: false }
    },
  }
  const outcome = await runTurn(options({
    messages: [{ role: 'system', content: 'sys' }],
    provider,
    toolRuntime: runtime as never,
    toolContext: {
      cwd: process.cwd(),
      get permission() { return mode },
    },
  }))
  assert.equal(outcome.ok, true)
  assert.deepEqual(seen, ['plan', 'acceptEdits'])
})

test('工具上下文按调用实时读取：回合内从 allow 降到 plan 后立即拒绝', async () => {
  let mode: 'allow' | 'plan' = 'allow'
  const seen: string[] = []
  const provider = fakeProvider([
    result({ toolCalls: [{ id: 'c1', name: 'write', arguments: '{}' }] }),
    result({ toolCalls: [{ id: 'c2', name: 'write', arguments: '{}' }] }),
    result({ content: 'done' }),
  ])
  const runtime = {
    schemas: () => [],
    isReadOnly: () => false,
    execute: async (_call: unknown, context: { permission: string }) => {
      seen.push(context.permission)
      mode = 'plan'
      return { content: 'ok', isError: false }
    },
  }
  const outcome = await runTurn(options({
    messages: [{ role: 'system', content: 'sys' }],
    provider,
    toolRuntime: runtime as never,
    toolContext: () => ({ cwd: process.cwd(), permission: mode }),
  }))
  assert.equal(outcome.ok, true)
  assert.deepEqual(seen, ['allow', 'plan'])
})

test('onFirstStep 只在第一步之前触发一次，供目标轮次计账', async () => {
  let calls = 0
  let admitted = 0
  const provider = {
    stream: async () => {
      calls += 1
      if (calls < 3) return result({ toolCalls: [{ id: `c${String(calls)}`, name: 'read', arguments: JSON.stringify({ path: `f${String(calls)}` }) }] })
      return result({ content: 'done' })
    },
  } as unknown as OpenAIProvider
  const runtime = {
    schemas: () => [],
    isReadOnly: () => true,
    execute: async () => ({ content: 'ok', isError: false }),
  }
  const outcome = await runTurn(options({
    messages: [{ role: 'system', content: 'sys' }],
    provider,
    toolRuntime: runtime as never,
    hooks: { onFirstStep: () => { admitted += 1 } },
  }))
  assert.equal(outcome.ok, true)
  assert.equal(admitted, 1)
  assert.equal(calls, 3)
})

test('token 预算在请求前生效：超预算的下一请求以 BUDGET 失败', async () => {
  let calls = 0
  const provider = {
    stream: async () => {
      calls += 1
      return result({ toolCalls: [{ id: `c${String(calls)}`, name: 'read', arguments: '{}' }] })
    },
  } as unknown as OpenAIProvider
  const runtime = {
    schemas: () => [],
    isReadOnly: () => true,
    execute: async () => ({ content: 'ok', isError: false }),
  }
  const outcome = await runTurn(options({
    messages: [{ role: 'system', content: 'sys' }],
    provider,
    toolRuntime: runtime as never,
    maxTokens: 5,
  }))
  assert.equal(outcome.ok, false)
  assert.equal(!outcome.ok && outcome.error.code, 'BUDGET')
  assert.equal(calls, 1)
})

test('回合结果带最终任务单，调用方不必回读会话', async () => {
  const provider = fakeProvider([
    result({ toolCalls: [{ id: 'c1', name: 'todo_write', arguments: '{}' }] }),
    result({ content: 'done' }),
  ])
  const runtime = {
    schemas: () => [],
    isReadOnly: () => false,
    execute: async (_call: unknown, context: { todos?: { replace(items: readonly unknown[]): Promise<void> } }) => {
      await context.todos?.replace([{ content: '写测试', status: 'completed' }])
      return { content: 'ok', isError: false }
    },
  }
  const outcome = await runTurn(options({
    messages: [{ role: 'system', content: 'sys' }],
    provider,
    toolRuntime: runtime as never,
    todos: [],
  }))
  assert.equal(outcome.ok, true)
  assert.deepEqual(outcome.todos, [{ content: '写测试', status: 'completed' }])
})

test('失败早于任务单建立时返回 null，调用方保留原有列表', async () => {
  const { session } = fakeSession()
  const broken = {
    ...session,
    ensure: async () => {
      throw new RuntimeError('INTERNAL', 'session header write failed')
    },
  } satisfies TurnSession
  const outcome = await runTurn(options({ session: broken }))
  assert.equal(outcome.ok, false)
  // null 而非空数组：空数组会把界面上的任务单清掉。
  assert.equal(outcome.todos, null)
})
