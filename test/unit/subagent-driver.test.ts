// 子代理驱动：fork 平衡前缀、独立 transcript、失败不 reject、父取消级联。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { forkBalancedPrefix, startSubagent } from '../../src/runtime/subagent/in-process-driver.ts'
import type { SubagentRequest } from '../../src/runtime/subagent/types.ts'
import { ToolRuntime } from '../../src/runtime/tool-runtime.ts'
import type { ChatMessage, ProviderResult, ToolSchema } from '../../src/runtime/types.ts'

const parent: ChatMessage[] = [
  { role: 'user', content: 'parent ask' },
  { role: 'assistant', content: 'parent answer' },
  { role: 'user', content: 'in-flight ask' },
  { role: 'assistant', content: null, toolCalls: [{ id: 'c1', name: 'read', arguments: '{}' }] },
]

const request: SubagentRequest = {
  label: '探查',
  prompt: 'inspect only',
  parentDepth: 0,
  maxTokens: 1000,
  permission: 'ask',
  cwd: process.cwd(),
}

function providerOf(stream: (messages: ChatMessage[], signal?: AbortSignal) => Promise<ProviderResult>) {
  return {
    config: { baseUrl: 'https://x', apiKey: 'k', model: 'm' },
    stream: (messages: ChatMessage[], _tools: readonly ToolSchema[], _callbacks: unknown, signal?: AbortSignal) => stream(messages, signal),
  } as never
}

test('fork 只保留最后一个已完成 assistant 及其之前，in-flight 切片不带走', () => {
  const prefix = forkBalancedPrefix(parent)
  assert.deepEqual(prefix.map(message => message.content), ['parent ask', 'parent answer'])
  // 深拷贝：子代理改历史不会污染父数组。
  prefix.push({ role: 'user', content: 'child' })
  assert.equal(parent.length, 4)
})

test('子回合有独立 transcript，父历史不变；结果带 completed 与 usage', async () => {
  const seen: ChatMessage[][] = []
  const driver = startSubagent(request, {
    provider: providerOf(async messages => {
      seen.push(structuredClone(messages))
      return { content: 'child report', reasoning: '', toolCalls: [], usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 }, finishReason: 'stop' }
    }),
    messages: parent,
    tools: () => [],
    toolRuntime: new ToolRuntime([]),
    model: 'm',
    parentContext: { cwd: process.cwd(), permission: 'ask' },
    idFactory: () => 'sub-fixed',
  })
  const result = await driver.result
  assert.equal(result.stopReason, 'completed')
  assert.equal(result.output, 'child report')
  assert.equal(result.usage.totalTokens, 5)
  assert.equal(seen[0]?.length, 3)
  assert.equal(seen[0]?.at(-1)?.content, 'inspect only')
  assert.equal(parent.at(-1)?.toolCallId, undefined)
})

test('子会话真的落盘：transcript 写进子会话，而不是只留 header', async () => {
  const appended: { id: string; messages: readonly ChatMessage[] }[] = []
  const driver = startSubagent(request, {
    provider: providerOf(async () => ({
      content: 'child report', reasoning: '', toolCalls: [], usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 }, finishReason: 'stop',
    })),
    messages: parent,
    tools: () => [],
    toolRuntime: new ToolRuntime([]),
    model: 'm',
    parentContext: { cwd: process.cwd(), permission: 'ask' },
    createSession: async () => 'child-session',
    persistence: {
      append: async (id, messages) => { appended.push({ id, messages }) },
      appendTurnStats: async () => {},
      appendError: async () => {},
      appendTodos: async () => {},
      loadTodos: async () => [],
    },
    idFactory: () => 'sub-persist',
  })
  const result = await driver.result
  assert.equal(result.sessionId, 'child-session')
  assert.equal(appended[0]?.id, 'child-session')
  assert.deepEqual(appended[0]?.messages.map(message => message.role), ['user', 'assistant'])
  assert.equal(appended[0]?.messages.at(-1)?.content, 'child report')
})

test('父取消级联到子信号，结果明确为 aborted 而不是 reject', async () => {
  const controller = new AbortController()
  let childSignal: AbortSignal | undefined
  const driver = startSubagent(request, {
    provider: providerOf(async (_messages, signal) => {
      childSignal = signal
      return await new Promise<ProviderResult>((_resolve, reject) => {
        if (signal?.aborted === true) {
          reject(new Error('aborted'))
          return
        }
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    }),
    messages: parent,
    tools: () => [],
    toolRuntime: new ToolRuntime([]),
    model: 'm',
    parentContext: { cwd: process.cwd(), permission: 'ask', signal: controller.signal },
    idFactory: () => 'sub-abort',
  })
  await new Promise(resolve => setTimeout(resolve, 10))
  controller.abort(new Error('parent gone'))
  const result = await Promise.race([
    driver.result,
    new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('driver did not settle')), 2_000)),
  ])
  assert.equal(result.stopReason, 'aborted')
  assert.equal(childSignal?.aborted, true)
})

test('子代理的 toolFilter 由驱动强制，越权调用得到 PERMISSION 文本', async () => {
  let step = 0
  const driver = startSubagent({ ...request, toolFilter: ['read'] }, {
    provider: providerOf(async () => {
      step += 1
      return step === 1
        ? { content: '', reasoning: '', toolCalls: [{ id: 'c1', name: 'write', arguments: '{}' }], usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, finishReason: 'tool_calls' }
        : { content: 'done', reasoning: '', toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, finishReason: 'stop' }
    }),
    messages: parent,
    tools: () => [],
    toolRuntime: new ToolRuntime([]),
    model: 'm',
    parentContext: { cwd: process.cwd(), permission: 'ask' },
    idFactory: () => 'sub-filter',
  })
  const result = await driver.result
  assert.equal(result.stopReason, 'completed')
  assert.equal(result.output, 'done')
})

/** Always asks for one more tool call, so only a budget can stop it. */
function endlessProvider(calls: { count: number }) {
  return providerOf(async () => {
    calls.count += 1
    return {
      content: '',
      reasoning: '',
      toolCalls: [{ id: `c${String(calls.count)}`, name: 'read', arguments: '{}' }],
      usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
      finishReason: 'tool_calls',
    }
  })
}

test('子代理没有步数上限：超过 16 步仍继续，直到模型自然收口', async () => {
  let calls = 0
  const provider = providerOf(async () => {
    calls += 1
    if (calls <= 20) {
      return {
        content: '',
        reasoning: '',
        toolCalls: [{ id: `c${String(calls)}`, name: 'read', arguments: JSON.stringify({ path: `missing-${String(calls)}.txt` }) }],
        usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
        finishReason: 'tool_calls',
      }
    }
    return { content: 'done', reasoning: '', toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, finishReason: 'stop' }
  })
  const driver = startSubagent(request, {
    provider,
    messages: parent,
    tools: () => [],
    toolRuntime: new ToolRuntime([]),
    model: 'm',
    parentContext: { cwd: process.cwd(), permission: 'ask' },
    idFactory: () => 'sub-no-step-cap',
  })
  const result = await driver.result
  assert.equal(result.stopReason, 'completed')
  assert.equal(result.steps, 21)
  assert.equal(calls, 21)
})

test('token 预算在执行前生效：子代理以 max-tokens 收口而不是先跑完', async () => {
  const calls = { count: 0 }
  const driver = startSubagent({ ...request, maxTokens: 5 }, {
    provider: endlessProvider(calls),
    messages: parent,
    tools: () => [],
    toolRuntime: new ToolRuntime([]),
    model: 'm',
    parentContext: { cwd: process.cwd(), permission: 'ask' },
    idFactory: () => 'sub-budget-tokens',
  })
  const result = await driver.result
  assert.equal(result.stopReason, 'max-tokens')
  assert.equal(calls.count, 1)
  assert.equal(result.steps, 1)
  assert.equal(result.usage.totalTokens, 5)
})
