// subagent 工具源：深度上限、权限快照、结果文本与错误标记。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { RuntimeError } from '../../src/runtime/errors.ts'
import type { SubagentManager } from '../../src/runtime/subagent/manager.ts'
import { childPermission, createSubagentSource, executeSubagent, type SubagentSourceOptions } from '../../src/runtime/subagent/subagent-source.ts'
import type { SubagentRequest } from '../../src/runtime/subagent/types.ts'
import type { ToolContext } from '../../src/runtime/types.ts'

const outcome = {
  output: 'report body',
  stopReason: 'completed' as const,
  usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
  sessionId: 'child-1',
  steps: 2,
}

function options(seen: SubagentRequest[] = []): SubagentSourceOptions {
  return {
    manager: {
      run: (request: SubagentRequest) => {
        seen.push(request)
        return { result: Promise.resolve(outcome) }
      }
    } as unknown as SubagentManager,
    maxDepth: 2,
    maxSteps: 8,
    maxTokens: 500,
    permission: 'ask',
    toolFilter: ['read'],
    buildDeps: () => ({}) as never,
  }
}

const context = (subagent: ToolContext['subagent']): ToolContext => ({
  cwd: process.cwd(),
  permission: 'ask',
  ...(subagent === undefined ? {} : { subagent }),
})

test('权限快照：只读父模式给 plan，写模式给 acceptEdits，其它给 ask', () => {
  assert.equal(childPermission('plan'), 'plan')
  assert.equal(childPermission('deny'), 'plan')
  assert.equal(childPermission('acceptEdits'), 'acceptEdits')
  assert.equal(childPermission('ask'), 'ask')
  assert.equal(childPermission('allow'), 'ask')
})

test('请求冻结父深度、预算与白名单，结果带 stopReason 头', async () => {
  const seen: SubagentRequest[] = []
  const result = await executeSubagent({ label: ' 探查 ', prompt: ' do it ' }, context({
    depth: 1, maxDepth: 2, permission: 'ask', maxConcurrent: 1, toolFilter: ['read'],
  }), options(seen))
  assert.equal(result.isError, false)
  assert.match(result.content, /^\[subagent 探查 · depth 2 · completed\]\nreport body/u)
  assert.equal(seen[0]?.label, '探查')
  assert.equal(seen[0]?.parentDepth, 1)
  assert.equal(seen[0]?.permission, 'ask')
  assert.deepEqual(seen[0]?.toolFilter, ['read'])
  assert.equal(seen[0]?.maxSteps, 8)
  assert.equal(seen[0]?.maxTokens, 500)
})

test('配置的子代理权限只收紧不放宽：更严的一方生效', async () => {
  const seen: SubagentRequest[] = []
  const strict = { ...options(seen), permission: 'plan' as const }
  await executeSubagent({ label: 'x', prompt: 'y' }, context({ depth: 0, maxDepth: 2, permission: 'acceptEdits', maxConcurrent: 1 }), strict)
  assert.equal(seen[0]?.permission, 'plan')
})

test('工具 schema 不再宣称后台执行（一次性委派，必然返回结果）', async () => {
  const source = createSubagentSource(options())
  const [tool] = await source.list()
  const properties = tool?.schema.function.parameters['properties'] as Record<string, unknown>
  assert.deepEqual(Object.keys(properties), ['label', 'prompt'])
})

test('超过最大深度是 PERMISSION，而不是启动一个子代理', async () => {
  const seen: SubagentRequest[] = []
  await assert.rejects(
    executeSubagent({ label: 'x', prompt: 'y' }, context({ depth: 2, maxDepth: 2, permission: 'ask', maxConcurrent: 1 }), options(seen)),
    (error: unknown) => error instanceof RuntimeError && error.code === 'PERMISSION',
  )
  assert.equal(seen.length, 0)
})

test('缺少参数或未启用委派时明确报错', async () => {
  await assert.rejects(executeSubagent({ label: '', prompt: 'y' }, context(undefined), options()), /label and prompt are required/u)
  await assert.rejects(
    executeSubagent({ label: 'x', prompt: 'y' }, context(undefined), options()),
    (error: unknown) => error instanceof RuntimeError && error.code === 'PERMISSION',
  )
})

test('source 的公开描述符只有 subagent 一个，且非只读', async () => {
  const source = createSubagentSource(options())
  const list = await source.list()
  assert.deepEqual(list.map(item => item.schema.function.name), ['subagent'])
  assert.equal(list[0]?.readOnly, false)
  assert.equal(source.kind, 'subagent')
  await assert.rejects(source.execute('other', '{}', context(undefined)), /unknown subagent tool/u)
})
