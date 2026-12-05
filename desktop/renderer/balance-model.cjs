/**
 * 设置·余额页的纯展示逻辑：金额、状态、错误码、主卡片与刷新时间。
 *
 * 输入是 `balance --json` 的快照，不碰 DOM、不发请求；渲染层只负责拼节点，
 * 因此币种/负数/多币种/未配置/不支持这些分支都能在单测里直接覆盖。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.BalanceModel = factory()
})(globalThis, function () {
  'use strict'

  const ERROR_TEXT = {
    AUTH: 'API 凭据无效或已过期',
    FORBIDDEN: '凭据无权限（OpenRouter 需要 Management key）',
    NOT_FOUND: '余额接口不可用，可能不是官方端点',
    RATE_LIMIT: '查询太频繁，请稍后重试',
    HTTP: '厂商返回异常状态',
    TIMEOUT: '查询超时，请稍后重试',
    NETWORK: '网络不可达或连接被拒绝',
    PROTOCOL: '余额格式无法识别'
  }

  /** 两位小数 + 千分位；币种只用符号，避免 Intl 的 CN¥ 长前缀。 */
  function money(value, currency) {
    const amount = Number(value)
    if (!Number.isFinite(amount)) return '—'
    const code = typeof currency === 'string' && currency !== '' ? currency : 'CNY'
    const symbol = code === 'USD' ? '$' : code === 'CNY' ? '¥' : `${code} `
    return `${symbol}${amount.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
  }

  function statusLabel(row) {
    if (row === null || typeof row !== 'object') return '未知'
    if (row.status === 'ok') return row.isAvailable === false ? '余额不足' : (row.kind === 'credits' ? '剩余额度' : '可用余额')
    if (row.status === 'missing') return '未配置凭据'
    if (row.status === 'unsupported') return '不支持'
    return '查询失败'
  }

  function errorText(row) {
    return (row !== null && typeof row === 'object' ? ERROR_TEXT[row.error] : undefined) ?? '余额查询失败'
  }

  /** 一行说明：钱包拆分赠金/充值，credits 显示总额与已用。 */
  function detail(row) {
    if (row === null || typeof row !== 'object') return '—'
    if (row.status === 'missing') return row.hint ?? '去「模型」页写入 API key'
    if (row.status === 'unsupported') return row.hint ?? '厂商未提供 API 余额接口'
    if (row.status === 'error') return row.hint ?? errorText(row)
    if (row.kind === 'credits' && row.credits !== null && typeof row.credits === 'object') {
      return `总额 ${money(row.credits.total, 'USD')} · 已用 ${money(row.credits.used, 'USD')}`
    }
    const items = Array.isArray(row.items) ? row.items : []
    if (items.length === 0) return '—'
    return items.map(item => {
      const parts = []
      if (item.granted !== null) parts.push(`赠金 ${money(item.granted, item.currency)}`)
      if (item.toppedUp !== null) parts.push(`充值 ${money(item.toppedUp, item.currency)}`)
      return parts.length === 0 ? money(item.total, item.currency) : parts.join(' · ')
    }).join(' / ')
  }

  /** 主数字：成功时是可用金额，其它状态退化成状态词，不伪造 0。 */
  function amount(row) {
    if (row === null || typeof row !== 'object') return '—'
    if (row.status !== 'ok') return statusLabel(row)
    const items = Array.isArray(row.items) ? row.items : []
    if (items.length === 0) return '—'
    return items.map(item => money(item.total, item.currency)).join(' · ')
  }

  /** 主卡片优先当前模型，其次置顶的 DeepSeek，最后第一行。 */
  function primary(snapshot) {
    const rows = Array.isArray(snapshot?.providers) ? snapshot.providers : []
    const current = snapshot?.currentProvider
    const row = rows.find(item => item.id === current) ?? rows.find(item => item.id === 'deepseek') ?? rows[0] ?? null
    if (row === null) return { value: '—', caption: '还没有可查询的提供商', row: null }
    const suffix = row.status === 'ok' ? '' : ` · ${detail(row)}`
    return { value: amount(row), caption: `${row.label} · ${statusLabel(row)}${suffix}`, row }
  }

  function freshness(iso, now = Date.now()) {
    if (typeof iso !== 'string' || iso === '') return '尚未查询'
    const at = Date.parse(iso)
    if (Number.isNaN(at)) return '尚未查询'
    const diff = Math.max(0, now - at)
    if (diff < 10_000) return '刚刚更新'
    if (diff < 60_000) return `${String(Math.floor(diff / 1_000))} 秒前`
    if (diff < 3_600_000) return `${String(Math.floor(diff / 60_000))} 分钟前`
    return new Date(at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
  }

  return { money, statusLabel, detail, amount, primary, freshness, errorText }
})
