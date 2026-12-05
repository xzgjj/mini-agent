// 轨迹账本：轮/步/记录顺序、数字归属、稳定身份与搜索。
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'

const require = createRequire(import.meta.url)
const Trajectory = require('../../desktop/renderer/trajectory-model.cjs')

const messages = [
  { role: 'system', content: 'you are mini-agent' },
  { role: 'user', content: '看看 loop' },
  { role: 'assistant', content: null, reasoningContent: '先读文件', toolCalls: [{ id: 'c1', name: 'read', arguments: '{"path":"src/loop.ts"}' }] },
  { role: 'tool', content: 'file body', toolCallId: 'c1' },
  { role: 'assistant', content: '## 结论\n循环在 loop.ts' },
  { role: 'user', content: '再改' },
  { role: 'assistant', content: 'ok' }
]

const turns = [
  {
    turnId: 'turn-1',
    turnIndex: 1,
    model: 'deepseek/deepseek-flash',
    startedAt: 1_000,
    endedAt: 5_000,
    final: true,
    steps: [
      {
        index: 1,
        startedAt: 1_000,
        firstTokenAt: 1_100,
        endedAt: 2_000,
        usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150, cacheReadTokens: 80, reasoningTokens: 20 },
        toolCalls: [{ id: 'c1', name: 'read', callAt: 2_050, resultAt: 2_350, isError: false }]
      },
      {
        index: 2,
        startedAt: 3_000,
        firstTokenAt: 3_200,
        endedAt: 5_000,
        usage: { promptTokens: 300, completionTokens: 60, totalTokens: 360 },
        toolCalls: []
      }
    ]
  },
  {
    turnId: 'turn-2',
    turnIndex: 2,
    model: 'deepseek/deepseek-flash',
    startedAt: 6_000,
    endedAt: 7_000,
    final: true,
    steps: [
      {
        index: 1,
        startedAt: 6_000,
        firstTokenAt: 6_100,
        endedAt: 7_000,
        usage: { promptTokens: 400, completionTokens: 10, totalTokens: 410 },
        toolCalls: []
      }
    ]
  }
]

describe('trajectory-model 账本结构', () => {
  it('按轮分组，记录顺序是 用户 → 助手 → 工具 → 助手', () => {
    const view = Trajectory.build({ messages, turns })
    assert.equal(view.groups.length, 2)
    assert.deepEqual(view.groups[0].rows.map(row => row.kind), ['user', 'assistant', 'tool', 'assistant'])
    assert.equal(view.groups[0].title, '第 1 轮')
    assert.match(view.groups[0].meta, /2 步/)
    assert.match(view.groups[0].meta, /4\.0s/)
    assert.equal(view.rowCount, 6)
  })

  it('数字按步归属：输入=prompt、输出=completion-reasoning、思考单列', () => {
    const first = Trajectory.build({ messages, turns }).groups[0].rows
    assert.deepEqual([first[1].input, first[1].output, first[1].think, first[1].seconds], [100, 30, 20, 1_000])
    assert.deepEqual([first[3].input, first[3].output, first[3].think], [300, 60, null])
    assert.equal(first[2].seconds, 300)
    assert.match(first[2].summary, /read · src\/loop\.ts → file body/)
  })

  it('记录身份稳定：同一输入两次构建 id 完全一致', () => {
    const a = Trajectory.build({ messages, turns }).records.map(row => row.id)
    const b = Trajectory.build({ messages, turns }).records.map(row => row.id)
    assert.deepEqual(a, b)
    assert.equal(a[2], 't1-s1-cc1')
    assert.equal(new Set(a).size, a.length)
  })

  it('没有统计的历史仍有行，只是数字为 null', () => {
    const rows = Trajectory.build({ messages, turns: [] }).groups[0].rows
    assert.equal(rows[1].input, null)
    assert.equal(rows[1].seconds, null)
    assert.equal(rows[2].seconds, null)
  })
})

describe('trajectory-model 搜索与状态', () => {
  it('搜索命中工具行时只留该行及其分组', () => {
    const view = Trajectory.build({ messages, turns, query: 'read' })
    assert.equal(view.groups.length, 1)
    assert.deepEqual(view.groups[0].rows.map(row => row.kind), ['tool'])
    assert.equal(view.searching, true)
  })

  it('搜索标点/大小写不敏感，未命中返回空', () => {
    assert.equal(Trajectory.build({ messages, turns, query: 'LOOP.TS' }).rowCount, 2)
    assert.equal(Trajectory.build({ messages, turns, query: '不存在的词' }).rowCount, 0)
  })

  it('工具 ERROR 输出标红可识别，摘要单行截断', () => {
    const failed = [
      { role: 'user', content: 'x' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c9', name: 'bash', arguments: '{"command":"false"}' }] },
      { role: 'tool', content: 'ERROR TOOL: exit 1', toolCallId: 'c9' }
    ]
    const row = Trajectory.build({ messages: failed, turns: [] }).groups[0].rows[2]
    assert.equal(row.tone, 'error')
    assert.match(row.summary, /bash · false → ERROR TOOL/)
    assert.ok(Trajectory.oneLine('a\n\nb', 10).length <= 10)
  })

  it('超长工具输出只留单行摘要，详情截断并标注', () => {
    const huge = 'x'.repeat(6_000)
    const rows = [
      { role: 'user', content: 'x' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'read', arguments: '{"path":"a"}' }] },
      { role: 'tool', content: huge, toolCallId: 'c1' }
    ]
    const row = Trajectory.build({ messages: rows, turns: [] }).groups[0].rows[2]
    assert.ok(row.summary.length < 120, `摘要应压成一行：${String(row.summary.length)}`)
    assert.ok(row.detail.length < 4_100, `详情应截断：${String(row.detail.length)}`)
    assert.match(row.detail, /已截断/u)
  })
})
