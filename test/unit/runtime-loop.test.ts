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
  assert.match(tool?.content ?? '', /content-a/)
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
  assert.match(messages.find(message => message.role === 'tool')?.content ?? '', /ERROR TOOL/)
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
  assert.match(messages.find(message => message.role === 'tool')?.content ?? '', /approved the plan/)
})

test('超过 maxSteps 中止回合，不做第 65 次模型调用', async () => {
  const calls: string[] = []
  const provider = {
    stream: async () => {
      calls.push('step')
      return result({ toolCalls: [{ id: `c${String(calls.length)}`, name: 'read', arguments: '{"path":"x"}' }] })
    },
  } as unknown as OpenAIProvider
  const messages: ChatMessage[] = [{ role: 'user', content: 'loop' }]
  await assert.rejects(runLoop({ provider, messages, toolContext: base, maxSteps: 2 }), /step limit 2 exceeded/)
  assert.equal(calls.length, 2)
})

test('连续 5 次同名同参数工具调用中止，前 4 次回填 ERROR LOOP', async () => {
  let step = 0
  const provider = {
    stream: async () => {
      step += 1
      return result({ toolCalls: [{ id: `c${String(step)}`, name: 'read', arguments: '{"path":"x"}' }] })
    },
  } as unknown as OpenAIProvider
  const messages: ChatMessage[] = [{ role: 'user', content: 'repeat' }]
  await assert.rejects(runLoop({ provider, messages, toolContext: base }), /repeated identical tool call read 5 times/)
  const looped = messages.filter(message => message.role === 'tool' && (message.content ?? '').startsWith('ERROR LOOP'))
  assert.equal(looped.length, 3)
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
