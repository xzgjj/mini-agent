// 统计折叠：速度只算解码段、四桶互斥、上下文取实报值、格式向下取整。
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'

const require = createRequire(import.meta.url)
const Stats = require('../../desktop/renderer/stats-model.cjs')

function usage(promptTokens, completionTokens, extra = {}) {
  return { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens, ...extra }
}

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
        firstTokenAt: 1_500,
        endedAt: 2_000,
        usage: usage(100, 100, { cacheReadTokens: 90 }),
        toolCalls: [{ id: 'c1', name: 'read', callAt: 2_000, resultAt: 2_500, isError: false }]
      },
      {
        index: 2,
        startedAt: 2_600,
        firstTokenAt: 3_000,
        endedAt: 5_000,
        usage: usage(300, 200, { cacheReadTokens: 210, reasoningTokens: 50 }),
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
    final: false,
    steps: [
      {
        index: 1,
        startedAt: 6_000,
        firstTokenAt: null,
        endedAt: 7_000,
        usage: usage(400, 10),
        toolCalls: []
      }
    ]
  }
]

describe('stats-model 活动折叠', () => {
  it('轮/步/工具数与解码速度只算首 token 之后', () => {
    const activity = Stats.foldActivity(turns)
    assert.equal(activity.turnCount, 2)
    assert.equal(activity.stepCount, 3)
    assert.equal(activity.toolCalls, 1)
    assert.equal(activity.toolMs, 500)
    // 两步有首 token：500ms/100tok + 2000ms/200tok = 300 tok / 2.5s = 120 tok/s
    assert.equal(activity.decodeMs, 2_500)
    assert.equal(activity.decodeTokens, 300)
    assert.equal(activity.speed, 120)
    // 首字延迟只算有首 token 的步：(500 + 400) / 2
    assert.equal(activity.ttftMs, 450)
  })

  it('没有首 token（非流式/假 provider）时速度为 null，不硬造', () => {
    const activity = Stats.foldActivity([turns[1]])
    assert.equal(activity.speed, null)
    assert.equal(activity.ttftMs, null)
    assert.equal(activity.modelMs, 1_000)
  })

  it('解码窗口短于一帧时不报速度，避免把抖动放大成天文数字', () => {
    const burst = [{
      ...turns[0],
      steps: [{ index: 1, startedAt: 1_000, firstTokenAt: 1_001, endedAt: 1_002, usage: usage(100, 120), toolCalls: [] }]
    }]
    const activity = Stats.foldActivity(burst)
    assert.equal(activity.decodeTokens, 120)
    assert.equal(activity.speed, null)
  })
})

describe('stats-model 用量与上下文', () => {
  it('四桶互斥求和，缓存率只按输入侧', () => {
    const usageFold = Stats.foldUsage(turns)
    assert.deepEqual(usageFold.buckets, { uncachedInput: 500, cacheRead: 300, cacheWrite: 0, output: 310, total: 1_110 })
    assert.equal(usageFold.reasoning, 50)
    assert.equal(usageFold.cachePercent, 37.5)
  })

  it('上下文取最后一步实报 prompt，百分比四舍五入并封顶', () => {
    assert.deepEqual(Stats.foldContext(turns, 1_000), { used: 400, window: 1_000, percent: 40 })
    assert.equal(Stats.foldContext(turns, 300).percent, 100)
    assert.equal(Stats.foldContext(turns, 0).percent, null)
  })

  it('一次算齐三个药丸，空历史给 0', () => {
    const view = Stats.statsView([], 1_000_000)
    assert.equal(view.empty, true)
    assert.equal(view.label.context, '0%')
    const filled = Stats.statsView(turns, 1_000_000)
    assert.equal(filled.label.activity, '2 轮 · 3 步 · 120 tok/s')
    assert.equal(filled.label.usage, '1.1K tok · 缓存命中 37%')
  })
})

describe('stats-model 格式', () => {
  it('token 单位保留一位小数并去掉 .0', () => {
    assert.equal(Stats.formatTokens(30_200), '30.2K')
    assert.equal(Stats.formatTokens(65_700_000), '65.7M')
    assert.equal(Stats.formatTokens(998_000), '998K')
    assert.equal(Stats.formatTokens(1_200_000_000), '1.2B')
    assert.equal(Stats.formatTokens(999), '999')
  })

  it('百分比向下取整，99.99 不会显示成 100', () => {
    assert.equal(Stats.formatPercent(99.99), '99%')
    assert.equal(Stats.formatPercent(100), '100%')
    assert.equal(Stats.formatPercent(null), '—')
  })

  it('速度与时长格式', () => {
    assert.equal(Stats.formatSpeed(276.4), '276')
    assert.equal(Stats.formatSpeed(9.46), '9.5')
    assert.equal(Stats.formatSpeed(null), '—')
    assert.equal(Stats.formatSeconds(3_950), '3.95s')
    assert.equal(Stats.formatSeconds(67_000), '1m 07s')
    assert.equal(Stats.formatSeconds(120_000), '2m')
  })
})
