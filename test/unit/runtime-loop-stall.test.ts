// 回合停滞看门狗：有事件就续命；完全无事件 60/120 分钟才提醒/中止。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { runLoop, type LoopEvent } from '../../src/runtime/loop.ts'
import type { ChatProvider } from '../../src/runtime/factory.ts'
import type { ChatMessage, ProviderResult, StreamCallbacks, ToolSchema } from '../../src/runtime/types.ts'

const MESSAGES = [{ role: 'system' as const, content: 's' }, { role: 'user' as const, content: 'u' }]
const TOOL_CONTEXT = { cwd: process.cwd(), permission: 'allow' as const }

function result(content: string): ProviderResult {
  return {
    content,
    reasoning: '',
    toolCalls: [],
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    finishReason: 'stop',
  }
}

test('完全没有事件：先 warning，后 TIMEOUT 中止', async () => {
  const events: LoopEvent[] = []
  const provider = {
    config: {},
    stream: (_messages: readonly ChatMessage[], _tools: readonly ToolSchema[], _callbacks: StreamCallbacks, signal: AbortSignal) => new Promise<ProviderResult>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    }),
  } as unknown as ChatProvider
  await assert.rejects(runLoop({
    provider,
    messages: [...MESSAGES],
    toolContext: TOOL_CONTEXT,
    stallWarnMs: 40,
    stallAbortMs: 120,
    onEvent: event => { events.push(event) },
  }), (error: unknown) => error instanceof Error && /no progress/u.test(error.message))
  assert.equal(events.filter(event => event.type === 'stall-warning').length, 1)
})

test('持续有文本事件：超过 abort 阈值仍正常完成', async () => {
  const provider = {
    config: {},
    stream: async (_messages: readonly ChatMessage[], _tools: readonly ToolSchema[], callbacks: StreamCallbacks, signal: AbortSignal) => {
      for (let index = 0; index < 12; index += 1) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 15)
          signal.addEventListener('abort', () => {
            clearTimeout(timer)
            reject(signal.reason)
          }, { once: true })
        })
        callbacks?.onEvent?.({ type: 'text-delta', text: 'x' })
      }
      return result('x')
    },
  } as unknown as ChatProvider
  const events: LoopEvent[] = []
  const outcome = await runLoop({
    provider,
    messages: [...MESSAGES],
    toolContext: TOOL_CONTEXT,
    stallWarnMs: 40,
    stallAbortMs: 60,
    onEvent: event => { events.push(event) },
  })
  assert.equal(outcome.text, 'x')
  assert.equal(events.filter(event => event.type === 'stall-warning').length, 0)
})
