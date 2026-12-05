// 记忆候选与索引：显式触发词、去重、CJK 二元切词、命中排序。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { extractMemoryCandidates } from '../../src/runtime/memory-candidate.ts'
import { buildIndex, searchIndex, tokenize } from '../../src/runtime/memory-index.ts'
import type { MemoryEntry } from '../../src/runtime/memory-store.ts'

const entry = (id: string, text: string, at = '2026-12-01T00:00:00Z', tags: string[] = []): MemoryEntry => ({
  id, text, tags, at, scope: 'project',
})

test('只挑显式触发词开头的短句，最多 3 条并去重', () => {
  const candidates = extractMemoryCandidates([
    '记住：项目只用 pnpm',
    '今天天气不错',
    '记下 构建前先跑 npm run check',
    '以后都 用中文回复',
    'remember that CI is the gate',
    '记住：项目只用 pnpm',
  ].join('\n'))
  assert.deepEqual(candidates.map(candidate => candidate.text), [
    '项目只用 pnpm',
    '构建前先跑 npm run check',
    '用中文回复',
  ])
  assert.equal(candidates[0]?.tags.includes('项目'), true)
  assert.deepEqual(candidates[1]?.tags, ['项目'])
})

test('超长候选剪到 200 字，空候选被丢弃', () => {
  const candidates = extractMemoryCandidates(`记住：${'字'.repeat(300)}`)
  assert.equal([...candidates[0]!.text].length, 200)
  assert.deepEqual(extractMemoryCandidates('记住：   '), [])
})

test('中文按二元字组切词，英文按词；查询与建索引同一套切法', () => {
  const tokens = tokenize('CI 构建 gate')
  assert.ok(tokens.includes('构建'))
  assert.ok(tokens.includes('建g') === false)
  assert.ok(tokens.includes('ci'))
  assert.ok(tokens.includes('gate'))
})

test('索引命中按 token 命中数排序，同分按时间新到旧', () => {
  const entries = [
    entry('a', '项目只用 pnpm 构建', '2026-12-01T00:00:00Z'),
    entry('b', 'pnpm 构建前先跑测试', '2026-12-02T00:00:00Z'),
    entry('c', '与构建无关', '2026-12-03T00:00:00Z'),
  ]
  const index = buildIndex(entries)
  const hits = searchIndex(index, entries, 'pnpm 构建', 3)
  assert.deepEqual(hits.map(item => item.id), ['b', 'a', 'c'])
})

test('空查询回退到最新条目', () => {
  const entries = [entry('a', 'x', '2026-12-01T00:00:00Z'), entry('b', 'y', '2026-12-02T00:00:00Z')]
  assert.deepEqual(searchIndex(buildIndex(entries), entries, '  ').map(item => item.id), ['b', 'a'])
})
