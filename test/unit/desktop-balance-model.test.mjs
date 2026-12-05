// 余额展示：币种格式、状态词、钱包/credits 明细、主卡片回退与刷新时间。
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'

const require = createRequire(import.meta.url)
const Balance = require('../../desktop/renderer/balance-model.cjs')

function row(overrides) {
  return {
    id: 'deepseek',
    label: 'DeepSeek',
    status: 'ok',
    kind: 'wallet',
    items: [{ currency: 'CNY', total: 110, granted: 10, toppedUp: 100 }],
    credits: null,
    isAvailable: true,
    error: null,
    hint: null,
    ...overrides
  }
}

describe('余额展示模型', () => {
  it('金额两位小数、千分位与币种符号', () => {
    assert.equal(Balance.money(1234.5, 'CNY'), '¥1,234.50')
    assert.equal(Balance.money(0, 'USD'), '$0.00')
    assert.equal(Balance.money(-2.5, 'USD'), '$-2.50')
    assert.equal(Balance.money(1, 'EUR'), 'EUR 1.00')
    assert.equal(Balance.money('x', 'CNY'), '—')
  })

  it('状态词覆盖 ok/不足/未配置/不支持/失败', () => {
    assert.equal(Balance.statusLabel(row({})), '可用余额')
    assert.equal(Balance.statusLabel(row({ kind: 'credits' })), '剩余额度')
    assert.equal(Balance.statusLabel(row({ isAvailable: false })), '余额不足')
    assert.equal(Balance.statusLabel(row({ status: 'missing' })), '未配置凭据')
    assert.equal(Balance.statusLabel(row({ status: 'unsupported' })), '不支持')
    assert.equal(Balance.statusLabel(row({ status: 'error', error: 'AUTH' })), '查询失败')
  })

  it('明细：钱包拆赠金/充值，credits 显示总额与已用', () => {
    assert.equal(Balance.detail(row({})), '赠金 ¥10.00 · 充值 ¥100.00')
    assert.equal(Balance.detail(row({
      items: [
        { currency: 'CNY', total: 110, granted: 10, toppedUp: 100 },
        { currency: 'USD', total: 3, granted: 1, toppedUp: 2 }
      ]
    })), '赠金 ¥10.00 · 充值 ¥100.00 / 赠金 $1.00 · 充值 $2.00')
    assert.equal(Balance.detail(row({
      kind: 'credits',
      items: [{ currency: 'USD', total: 74.75, granted: null, toppedUp: null }],
      credits: { total: 100.5, used: 25.75, remaining: 74.75 }
    })), '总额 $100.50 · 已用 $25.75')
  })

  it('错误码有中文说明，未知码不暴露厂商原文', () => {
    assert.equal(Balance.errorText({ error: 'AUTH' }), 'API 凭据无效或已过期')
    assert.equal(Balance.errorText({ error: 'WHATEVER' }), '余额查询失败')
  })

  it('主卡片优先当前模型，其次 DeepSeek，再退回第一行', () => {
    const openrouter = row({ id: 'openrouter', label: 'OpenRouter' })
    const deepseek = row({})
    const current = Balance.primary({ currentProvider: 'openrouter', providers: [deepseek, openrouter] })
    assert.equal(current.value, '¥110.00')
    assert.equal(current.row.id, 'openrouter')
    const fallback = Balance.primary({ currentProvider: 'x', providers: [openrouter, deepseek] })
    assert.equal(fallback.row.id, 'deepseek')
    const first = Balance.primary({ currentProvider: 'x', providers: [openrouter] })
    assert.equal(first.row.id, 'openrouter')
    assert.deepEqual(Balance.primary({ providers: [] }), { value: '—', caption: '还没有可查询的提供商', row: null })
  })

  it('失败行不显示金额，显示状态与原因', () => {
    const failed = Balance.primary({ currentProvider: 'deepseek', providers: [row({ status: 'error', error: 'TIMEOUT' })] })
    assert.equal(failed.value, '查询失败')
    assert.match(failed.caption, /查询超时/)
  })

  it('刷新时间：刚刚/秒/分钟/时刻/非法', () => {
    const now = Date.parse('2026-12-05T10:00:00.000Z')
    assert.equal(Balance.freshness('', now), '尚未查询')
    assert.equal(Balance.freshness('bad', now), '尚未查询')
    assert.equal(Balance.freshness('2026-12-05T09:59:55.000Z', now), '刚刚更新')
    assert.equal(Balance.freshness('2026-12-05T09:59:30.000Z', now), '30 秒前')
    assert.equal(Balance.freshness('2026-12-05T09:30:00.000Z', now), '30 分钟前')
    const iso = '2026-12-05T07:00:00.000Z'
    assert.equal(Balance.freshness(iso, now), new Date(iso).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }))
  })
})
