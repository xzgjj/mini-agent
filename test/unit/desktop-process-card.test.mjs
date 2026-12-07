import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'

const require = createRequire(import.meta.url)
const ProcessCard = require('../../desktop/renderer/process-card.cjs')
const ScrollPolicy = require('../../desktop/renderer/scroll-policy.cjs')

/** Deep-freeze a fixture so any accidental mutation throws in strict mode. */
function frozen(value) {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) frozen(child)
    Object.freeze(value)
  }
  return value
}

const assistant = {
  id: 'turn-1',
  role: 'assistant',
  text: '已经修好并复跑通过。',
  reasoning: '用户让我跑测试并修失败。\n先看慢在哪。\n\n第二步定位断言。\n',
  streaming: false,
  status: 'done',
  startedAt: 1_000,
  endedAt: 9_400,
  steps: 4
}

const toolRows = [
  { id: 'c1', role: 'tool', name: 'bash', arguments: '{"command":"npm run test:slow"}', output: 'exit 1\n1 failing', status: 'error', startedAt: 1_400, endedAt: 5_100 },
  { id: 'c2', role: 'tool', name: 'read', arguments: '{"path":"test/slow.test.ts"}', output: 'expect(1).toBe(2)', status: 'done', startedAt: 5_200, endedAt: 5_900 },
  { id: 'c3', role: 'tool', name: 'edit', arguments: '{"path":"test/slow.test.ts"}', output: 'Edited test/slow.test.ts (1 replacement)', status: 'done', startedAt: 6_000, endedAt: 6_300 },
  { id: 'c4', role: 'tool', name: 'read', arguments: '{"path":"docs/shot.png"}', output: 'binary', status: 'done', startedAt: 6_400, endedAt: 6_500 }
]

describe('process-card: 分类与目标', () => {
  it('把工具名映射到受控词表', () => {
    assert.equal(ProcessCard.categoryOf('bash').id, 'command')
    assert.equal(ProcessCard.categoryOf('read', '{"path":"a.md"}').id, 'read')
    assert.equal(ProcessCard.categoryOf('read', '{"path":"a.PNG"}').id, 'image')
    assert.equal(ProcessCard.categoryOf('write').id, 'edit')
    assert.equal(ProcessCard.categoryOf('web_fetch').id, 'search')
    assert.equal(ProcessCard.categoryOf('mcp__github__list').id, 'mcp')
    assert.equal(ProcessCard.categoryOf('cli__gh').id, 'cli')
    assert.equal(ProcessCard.categoryOf('todo_write').id, 'todo')
    assert.equal(ProcessCard.categoryOf('unknown').id, 'other')
    assert.deepEqual(ProcessCard.KIND_NAMES.length, 11)
  })

  it('目标取 path/command/query，并压成一行', () => {
    assert.equal(ProcessCard.toolTarget('bash', '{"command":"npm  run\\n test"}'), 'npm run test')
    assert.equal(ProcessCard.toolTarget('read', '{"path":"src/a.ts"}'), 'src/a.ts')
    assert.equal(ProcessCard.toolTarget('web_search', '{"query":"成都 天气"}'), '成都 天气')
    assert.equal(ProcessCard.toolTarget('read', 'not json'), 'not json')
    const long = ProcessCard.toolTarget('read', JSON.stringify({ path: 'a'.repeat(200) }))
    assert.equal(long.length, 80)
    assert.ok(long.endsWith('…'))
  })

  it('解析 bash 退出码，其它输出不给假值', () => {
    assert.equal(ProcessCard.exitCodeOf('exit 1\ntrace'), 1)
    assert.equal(ProcessCard.exitCodeOf('exit 0\n'), 0)
    assert.equal(ProcessCard.exitCodeOf('read 12 lines'), null)
    assert.equal(ProcessCard.exitCodeOf(null), null)
  })
})

describe('process-card: 组头归纳', () => {
  it('去重保序，最多三类，多出的收成「等」', () => {
    assert.deepEqual(
      ProcessCard.summarize(['command', 'edit', 'image']),
      { title: '执行了命令，修改了文件，读取了图片', truncated: false }
    )
    assert.deepEqual(
      ProcessCard.summarize(['command', 'command', 'edit', 'read', 'search']),
      { title: '执行了命令，修改了文件，读取了文件等', truncated: true }
    )
  })

  it('没有工具行时按状态给兜底标题', () => {
    assert.equal(ProcessCard.summarize([], 'running').title, '正在处理')
    assert.equal(ProcessCard.summarize([], 'error').title, '执行失败')
    assert.equal(ProcessCard.summarize([], 'canceled').title, '已停止')
    assert.equal(ProcessCard.summarize([], 'done').title, '已完成')
  })
})

describe('process-card: 思考摘要', () => {
  it('未换行不推进，换行后推进到该段首行', () => {
    assert.equal(ProcessCard.reasoningSummary('', '用户问成都', false), '用户问成都')
    assert.equal(ProcessCard.reasoningSummary('用户问成都', '用户问成都今天', false), '用户问成都')
    assert.equal(ProcessCard.reasoningSummary('用户问成都', '用户问成都今天\n先查天气', false), '用户问成都今天')
  })

  it('新段落未写完时保留上一段摘要', () => {
    const long = '第一段结论'
    assert.equal(ProcessCard.reasoningSummary(long, '第一段结论\n\n第二段正在', false), long)
    assert.equal(ProcessCard.reasoningSummary(long, '第一段结论\n\n第二段首行\n余下', false), '第二段首行')
  })

  it('流式每 12 字才推进一次，收尾强制冲刷', () => {
    assert.equal(ProcessCard.reasoningSummary('abcdef', 'abcdefgh', false), 'abcdef')
    assert.equal(ProcessCard.reasoningSummary('abcdef', `abcdef${'012345678901'}`, false), 'abcdef012345678901')
    assert.equal(ProcessCard.reasoningSummary('短', '短句还没写完', true), '短句还没写完')
  })

  it('折叠成 120 字并归一换行', () => {
    const text = `${'甲'.repeat(200)}\r\n尾巴`
    const summary = ProcessCard.reasoningSummary('', text, true)
    assert.equal(summary.length, 120)
    assert.ok(summary.endsWith('…'))
    assert.equal(ProcessCard.reasoningSummary('旧', '   ', true), '')
  })
})

describe('process-card: 时长与表头', () => {
  it('秒/分/小时的整数形态', () => {
    assert.equal(ProcessCard.formatDuration(0), '0秒')
    assert.equal(ProcessCard.formatDuration(8_400), '8秒')
    assert.equal(ProcessCard.formatDuration(67_000), '1分7秒')
    assert.equal(ProcessCard.formatDuration(120_000), '2分')
    assert.equal(ProcessCard.formatDuration(3_720_000), '1小时2分')
    assert.equal(ProcessCard.formatDuration(null), '')
    assert.equal(ProcessCard.formatDuration(Number.NaN), '')
  })

  it('运行中按 now 计时，完成用总时长，历史无时长', () => {
    const running = { status: 'running', startedAt: 1_000, endedAt: null }
    assert.equal(ProcessCard.statusTitle(running, 4_000), '深度求索中，用时 3秒')
    assert.equal(ProcessCard.statusTitle({ ...running, status: 'done', endedAt: 9_400 }, 99_999), '已完成，用时 8秒')
    assert.equal(ProcessCard.statusTitle({ status: 'error', startedAt: null }, 1), '失败')
    assert.equal(ProcessCard.statusTitle({ status: 'canceled', startedAt: 1_000, endedAt: 3_000 }, 0), '已停止，用时 2秒')
    assert.equal(ProcessCard.statusTitle({ status: 'done', startedAt: null, endedAt: null }, 0), '已完成')
    // 不足 1 秒不报时，避免出现「用时 0秒」。
    assert.equal(ProcessCard.statusTitle({ status: 'running', startedAt: 1_000, endedAt: null }, 1_500), '深度求索中')
    assert.equal(ProcessCard.statusTitle({ status: 'done', startedAt: 1_000, endedAt: 1_900 }, 0), '已完成')
  })

  it('表头最短驻留 150ms，被挤掉的标题进入 pending', () => {
    const first = ProcessCard.stableTitle({ title: '', lastSwapAt: 0 }, '正在读取文件', 1_000)
    assert.deepEqual(first, { title: '正在读取文件', lastSwapAt: 1_000, pending: null })
    const early = ProcessCard.stableTitle(first, '正在执行命令', 1_080)
    assert.deepEqual(early, { title: '正在读取文件', lastSwapAt: 1_000, pending: '正在执行命令' })
    const late = ProcessCard.stableTitle(early, '正在执行命令', 1_150)
    assert.deepEqual(late, { title: '正在执行命令', lastSwapAt: 1_150, pending: null })
    const same = ProcessCard.stableTitle(late, '正在执行命令', 1_900)
    assert.equal(same.title, '正在执行命令')
    assert.equal(same.lastSwapAt, 1_150)
  })
})

describe('process-card: 滚动', () => {
  it('折叠锚点按表头位移补偿并夹紧', () => {
    assert.equal(ProcessCard.anchorScroll(300, 120, 20, 1_000), 200)
    assert.equal(ProcessCard.anchorScroll(10, 120, 20, 1_000), 0)
    assert.equal(ProcessCard.anchorScroll(990, 0, 40, 1_000), 1_000)
  })

  it('只有贴底 24px 内才跟随', () => {
    assert.equal(ScrollPolicy.stickAfterScroll({ scrollHeight: 1_000, scrollTop: 700, clientHeight: 300 }), true)
    assert.equal(ScrollPolicy.stickAfterScroll({ scrollHeight: 1_000, scrollTop: 676, clientHeight: 300 }), true)
    assert.equal(ScrollPolicy.stickAfterScroll({ scrollHeight: 1_000, scrollTop: 600, clientHeight: 300 }), false)
    assert.equal(ScrollPolicy.stickAfterScroll({ scrollHeight: 1_000, scrollTop: 700, clientHeight: 300 }, 0), true)
  })
})

describe('process-card: 回合重建', () => {
  it('一次成型：行序、状态、时长、组头', () => {
    const card = ProcessCard.buildCard([assistant, ...toolRows], 1, {
      context: { turnId: 'turn-1', detail: 'deepseek/deepseek-v4-flash · ask' }
    })
    assert.equal(card.status, 'done')
    assert.equal(card.turn, 1)
    assert.equal(card.durationMs, 8_400)
    assert.equal(card.toolCalls, 4)
    assert.deepEqual(card.rows.map(row => row.kind), ['context', 'reasoning', 'tool', 'tool', 'tool', 'tool'])
    assert.equal(card.rows[0].detail, 'deepseek/deepseek-v4-flash · ask')
    assert.equal(card.rows[1].summary, '第二步定位断言。')
    assert.equal(card.rows[2].exitCode, 1)
    assert.equal(card.rows[2].status, 'error')
    assert.equal(card.summary.title, '执行了命令，修改了文件，读取了图片等')
    assert.equal(card.summary.truncated, true)
    assert.equal(card.hasAnswer, true)
  })

  it('上下文行只给当前实时回合', () => {
    const other = ProcessCard.buildCard([assistant, ...toolRows], 1, {
      context: { turnId: 'turn-9', detail: 'x' }
    })
    assert.equal(other.rows.some(row => row.kind === 'context'), false)
    const none = ProcessCard.buildCard([assistant], 1, {})
    assert.equal(none.rows.some(row => row.kind === 'context'), false)
  })

  it('运行中显示实时活动与计时，且不改输入', () => {
    const live = frozen({
      id: 'turn-2',
      role: 'assistant',
      text: '',
      reasoning: '正在定位',
      streaming: true,
      status: 'running',
      startedAt: 2_000,
      endedAt: null
    })
    const tool = frozen({ id: 'c9', role: 'tool', name: 'bash', arguments: '{"command":"npm test"}', output: '', status: 'running', startedAt: 2_500 })
    const card = ProcessCard.buildCard([live, tool], 2, {})
    assert.equal(card.status, 'running')
    assert.equal(card.liveTitle, '正在执行命令')
    assert.equal(card.durationMs, null)
    assert.equal(ProcessCard.statusTitle(card, 5_000), '深度求索中，用时 3秒')
    assert.deepEqual(tool, { id: 'c9', role: 'tool', name: 'bash', arguments: '{"command":"npm test"}', output: '', status: 'running', startedAt: 2_500 })
  })

  it('按用户消息切回合，复用历史时没有计时', () => {
    const history = frozen([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'q1' },
      { id: 'a1', role: 'assistant', content: 'a1', reasoningContent: '想一想' },
      { role: 'user', content: 'q2' },
      { id: 'a2', role: 'assistant', content: '', toolCalls: [{ id: 'x', name: 'read', arguments: '{"path":"a.ts"}' }] },
      { id: 'x', role: 'tool', toolCallId: 'x', name: 'read', arguments: '{"path":"a.ts"}', content: 'body' },
      { id: 'a3', role: 'assistant', content: 'a2' }
    ])
    const cards = ProcessCard.buildCards(history, {})
    assert.equal(cards.length, 2)
    assert.equal(cards[0].id, 'a1')
    assert.equal(cards[0].durationMs, null)
    assert.equal(cards[0].rows.some(row => row.kind === 'tool'), false)
    assert.equal(cards[1].rows.filter(row => row.kind === 'tool').length, 1)
    assert.equal(cards[1].summary.title, '读取了文件')
    assert.equal(ProcessCard.statusTitle(cards[0], 0), '已完成')
  })

  it('错误与取消状态由回合内消息决定', () => {
    const canceled = ProcessCard.buildCard([{ id: 't', role: 'assistant', text: '', status: 'canceled', startedAt: 1, endedAt: 500 }], 1, {})
    assert.equal(canceled.status, 'canceled')
    assert.equal(ProcessCard.statusTitle(canceled, 0), '已停止')
    const failed = ProcessCard.buildCard([
      { id: 't2', role: 'assistant', text: '', status: 'running', streaming: false, startedAt: 1 },
      { id: 'c', role: 'tool', name: 'bash', arguments: '{}', output: 'ERROR TOOL: bad', status: 'error', startedAt: 2 }
    ], 2, {})
    assert.equal(failed.status, 'error')
    assert.equal(failed.rows[0].exitCode, null)
  })

  it('时间线：用户→卡片→答案，工具不单列，系统行原位', () => {
    const units = ProcessCard.buildTimeline([
      { id: 'u1', role: 'user', text: '修一下' },
      { id: 'a1', role: 'assistant', text: '', reasoning: '先看测试', status: 'running', streaming: false, startedAt: 1_000, endedAt: null },
      { id: 'c1', role: 'tool', name: 'bash', arguments: '{"command":"npm test"}', output: '', status: 'running', startedAt: 1_100 },
      { id: 's1', role: 'system', text: '权限：allow', tone: 'muted' },
      { id: 'a2', role: 'assistant', text: '好了', status: 'done', streaming: false, startedAt: 1_000, endedAt: 9_000 },
      { id: 'u2', role: 'user', text: '再跑一次' }
    ])
    assert.deepEqual(units.map(unit => unit.kind), ['user', 'card', 'system', 'answer', 'user'])
    assert.equal(units[1].card.id, 'a2')
    assert.equal(units[1].key, 'card:a2')
    assert.equal(units[4].turn, 2)
    assert.equal(units[0].key, 'user:u1')
    assert.equal(units[3].key, 'answer:a2')
  })

  it('时间线：没有助手的用户回合不出卡，答案只在有文本时出现', () => {
    const units = ProcessCard.buildTimeline([
      { id: 'u1', role: 'user', text: '空等' },
      { id: 'u2', role: 'user', text: '再来' },
      { id: 'a1', role: 'assistant', text: '   ', status: 'done', streaming: false }
    ])
    assert.deepEqual(units.map(unit => unit.kind), ['user', 'user', 'card'])
    assert.equal(units[2].card.id, 'a1')
    assert.equal(units[2].card.turn, 2)
  })
})

describe('时间线增量构建', () => {
  const first = [
    { id: 'u1', role: 'user', text: '第一问' },
    { id: 'a1', role: 'assistant', text: '第一答', status: 'done', streaming: false, startedAt: 1, endedAt: 2 },
    { id: 'u2', role: 'user', text: '第二问' },
    { id: 'a2', role: 'assistant', text: '正在', status: 'running', streaming: true, startedAt: 3, endedAt: null }
  ]

  it('前缀不变时只重建最后一个回合，结果与全量构建一致', () => {
    const cache = { messages: null, units: [] }
    const before = ProcessCard.buildTimeline(first, undefined, cache)
    const grown = [...first.slice(0, 3), { ...first[3], text: '正在写' }]
    const incremental = ProcessCard.buildTimeline(grown, undefined, cache)
    assert.deepEqual(incremental, ProcessCard.buildTimeline(grown))
    // 已完成回合的单元对象被原样复用，不再重新算卡片。
    assert.equal(incremental[0], before[0])
    assert.equal(incremental[1], before[1])
    assert.notEqual(incremental[3], before[3])
  })

  it('历史被改写（压缩/重载）时回退整段重建', () => {
    const cache = { messages: null, units: [] }
    ProcessCard.buildTimeline(first, undefined, cache)
    const replaced = [{ id: 'u9', role: 'user', text: '压缩后的摘要' }, { id: 'a9', role: 'assistant', text: '继续', status: 'done', streaming: false }]
    assert.deepEqual(ProcessCard.buildTimeline(replaced, undefined, cache), ProcessCard.buildTimeline(replaced))
  })
  it('流式文本原地追加时最后一个回合仍会重绘', () => {
    const cache = { messages: null, units: [] }
    const live = [
      { id: 'u1', role: 'user', text: '第一问' },
      { id: 'a1', role: 'assistant', text: '第一答', status: 'done', streaming: false, startedAt: 1, endedAt: 2 },
      { id: 'u2', role: 'user', text: '第二问' },
      { id: 'a2', role: 'assistant', text: '答', status: 'running', streaming: true, startedAt: 3, endedAt: null }
    ]
    const before = ProcessCard.buildTimeline(live, undefined, cache)
    // 渲染层按事件原地追加 text，引用不变：只看引用会漏掉这一帧。
    live[3].text = '答更多'
    const after = ProcessCard.buildTimeline(live, undefined, cache)
    assert.notEqual(after.at(-1).stamp, before.at(-1).stamp)
    assert.equal(after[0], before[0])
  })

})
