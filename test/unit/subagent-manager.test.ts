// 子代理管理：并发闸门、终止、快照保留、未知 id 容错。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { SubagentManager } from '../../src/runtime/subagent/manager.ts'
import type { SubagentEvent, SubagentRequest } from '../../src/runtime/subagent/types.ts'
import { ToolRuntime } from '../../src/runtime/tool-runtime.ts'
import type { ProviderResult, ToolSchema } from '../../src/runtime/types.ts'

const request = (label: string): SubagentRequest => ({
  label,
  prompt: 'p',
  parentDepth: 0,
  maxSteps: 2,
  maxTokens: 100,
  permission: 'ask',
  runInBackground: false,
  cwd: process.cwd(),
})

function deps(stream: (signal?: AbortSignal) => Promise<ProviderResult>) {
  return {
    provider: {
      config: { baseUrl: 'https://x', apiKey: 'k', model: 'm' },
      stream: (_messages: unknown, _tools: readonly ToolSchema[], _callbacks: unknown, signal?: AbortSignal) => stream(signal),
    } as never,
    messages: [],
    tools: () => [],
    toolRuntime: new ToolRuntime([]),
    model: 'm',
    parentContext: { cwd: process.cwd(), permission: 'ask' as const },
    idFactory: () => 'sub-fixed',
  }
}

/** Never settles on its own; only the child abort signal ends it. */
function pending(signal?: AbortSignal): Promise<ProviderResult> {
  return new Promise((_resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new Error('aborted'))
      return
    }
    signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
  })
}

const result = (content: string): ProviderResult => ({ content, reasoning: '', toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, finishReason: 'stop' })

test('默认并发 1：第二个子代理等第一个结束后才进入模型调用', async () => {
  let active = 0
  let peak = 0
  const manager = new SubagentManager()
  const slow = async (): Promise<ProviderResult> => {
    active += 1
    peak = Math.max(peak, active)
    await new Promise(resolve => setTimeout(resolve, 20))
    active -= 1
    return result('ok')
  }
  const [first, second] = [manager.run(request('a'), deps(slow)), manager.run(request('b'), deps(slow))]
  assert.equal(first.status, 'waiting')
  assert.deepEqual((await Promise.all([first.result, second.result])).map(item => item.output), ['ok', 'ok'])
  assert.equal(peak, 1)
})

test('列表保留已结束快照（含 stopReason / steps），不激活子会话', async () => {
  const manager = new SubagentManager({ now: () => 1_700_000_000_000 })
  const handle = manager.run(request('list'), deps(async () => result('done')))
  await handle.result
  const list = manager.list()
  assert.equal(list.length, 1)
  assert.equal(list[0]?.label, 'list')
  assert.equal(list[0]?.status, 'settled')
  assert.equal(list[0]?.stopReason, 'completed')
  assert.equal(list[0]?.createdAt, '2023-11-14T22:13:20.000Z')
})

test('终止运行中的子代理得到 aborted；未知 id 返回 false 且不抛', async () => {
  const manager = new SubagentManager()
  const handle = manager.run(request('stop'), deps(async signal => await pending(signal)))
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(await manager.interrupt(handle.id), true)
  const outcome = await handle.result
  assert.equal(outcome.stopReason, 'aborted')
  assert.equal(await manager.interrupt('sub-missing'), false)
})

test('waiting 状态的子代理被终止后不再进入驱动', async () => {
  const manager = new SubagentManager({ maxConcurrent: 1 })
  const blocker = manager.run(request('block'), deps(async signal => await pending(signal)))
  const queued = manager.run(request('queued'), deps(async () => result('should not run')))
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(queued.status, 'waiting')
  await manager.interrupt(queued.id)
  await manager.interrupt(blocker.id)
  assert.equal((await queued.result).stopReason, 'aborted')
})

test('事件在 started 与 finished 各发一次，finished 带正文', async () => {
  const events: SubagentEvent[] = []
  const manager = new SubagentManager({ onEvent: event => events.push(event) })
  const handle = manager.run(request('events'), deps(async () => result('body')))
  await handle.result
  assert.deepEqual(events.map(event => event.type), ['started', 'finished'])
  assert.equal(events[1]?.type === 'finished' ? events[1].text : '', 'body')
})
