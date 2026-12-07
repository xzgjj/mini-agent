// 回合尾部纯模型：完成态读数、流式隐藏、错误/取消、历史回退与时钟。
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'

const require = createRequire(import.meta.url)
const TurnTail = require('../../desktop/renderer/turn-tail.cjs')

const DAY = new Date(2026, 11, 7, 12, 0, 0).getTime()

function usage(promptTokens, completionTokens, extra = {}) {
  return { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens, ...extra }
}

const turn = {
  turnId: 'turn-7',
  turnIndex: 7,
  startedAt: DAY - 60_000,
  endedAt: DAY - 58_500,
  steps: [
    { usage: usage(800, 200, { cacheReadTokens: 300 }) },
    { usage: usage(400, 100) }
  ]
}

function message(extra = {}) {
  return { role: 'assistant', status: 'done', text: '答案', streaming: false, ...extra }
}

describe('回合尾部完成态', () => {
  it('状态、用时、步数、用量与时钟一次算齐', () => {
    const view = TurnTail.view(message({ turnId: 'turn-7' }), [turn], 7, DAY)
    assert.equal(view.visible, true)
    assert.equal(view.status, 'done')
    assert.equal(view.statusText, '已完成，用时 1 秒')
    assert.equal(view.metaText, '2 步 · 用量 1.5K tok')
    assert.equal(view.clockText, '11:59')
    assert.equal(view.copyText, '答案')
  })

  it('流式中的回答不显示尾部', () => {
    const view = TurnTail.view(message({ streaming: true }), [turn], 7, DAY)
    assert.equal(view.visible, false)
  })

  it('失败与取消各有状态，且保留用时', () => {
    const failed = TurnTail.view(message({ status: 'error', startedAt: DAY - 3_000, endedAt: DAY }), [], 1, DAY)
    assert.equal(failed.statusText, '失败，用时 3 秒')
    assert.equal(failed.status, 'error')
    const canceled = TurnTail.view(message({ status: 'canceled', startedAt: DAY - 1_000, endedAt: DAY }), [], 1, DAY)
    assert.equal(canceled.statusText, '已停止，用时 1 秒')
  })
})

describe('回合尾部回退', () => {
  it('没有 turn-stats 时用消息自己的起止，只报状态与时间', () => {
    const view = TurnTail.view(message({ startedAt: DAY - 2_000, endedAt: DAY }), [], 3, DAY)
    assert.equal(view.statusText, '已完成，用时 2 秒')
    assert.equal(view.metaText, '')
    assert.equal(view.clockText, '12:00')
  })

  it('没有起止时间就只报状态，不造「用时 0 秒」', () => {
    const view = TurnTail.view(message(), [], 3, DAY)
    assert.equal(view.statusText, '已完成')
    assert.equal(view.clockText, '')
  })

  it('turnId 精确匹配优先于回合序号', () => {
    const other = { turnId: 'turn-1', turnIndex: 1, steps: [{ usage: usage(10, 10) }] }
    const view = TurnTail.view(message({ turnId: 'turn-7' }), [other, turn], 1, DAY)
    assert.equal(view.metaText, '2 步 · 用量 1.5K tok')
  })

  it('没有用量时不显示 0 tok 分组', () => {
    const empty = { turnId: 'turn-1', turnIndex: 1, steps: [{ usage: usage(0, 0) }] }
    const view = TurnTail.view(message({ turnId: 'turn-1' }), [empty], 1, DAY)
    assert.equal(view.metaText, '1 步')
  })
})

describe('回合尾部格式', () => {
  it('不足一秒按一秒，分钟与小时带剩余秒数', () => {
    assert.equal(TurnTail.formatDuration(0), '1 秒')
    assert.equal(TurnTail.formatDuration(400), '1 秒')
    assert.equal(TurnTail.formatDuration(65_000), '1 分 5 秒')
    assert.equal(TurnTail.formatDuration(3_600_000), '1 小时 0 分')
  })

  it('同日 HH:mm，跨日补日期，跨年补年份', () => {
    const sameDay = new Date(2026, 11, 7, 9, 5, 0).getTime()
    assert.equal(TurnTail.clockOf(sameDay, DAY), '09:05')
    const crossDay = new Date(2026, 11, 6, 9, 5, 0).getTime()
    assert.equal(TurnTail.clockOf(crossDay, DAY), '12-06 09:05')
    const crossYear = new Date(2025, 11, 31, 23, 5, 0).getTime()
    assert.equal(TurnTail.clockOf(crossYear, DAY), '2025-12-31 23:05')
  })

  it('非法时间不输出时钟', () => {
    assert.equal(TurnTail.clockOf(0, DAY), '')
    assert.equal(TurnTail.clockOf(Number.NaN, DAY), '')
  })
})
