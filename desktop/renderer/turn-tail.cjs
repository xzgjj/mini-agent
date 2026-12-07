/**
 * 回合输出尾部（DSH TurnTail 的纯模型）。
 *
 * 只回答「这条回答结束后，尾部该显示什么」：状态、用时、步数、用量、
 * 时间与可复制文本。DOM 与剪贴板在 `turn-tail-ui.cjs`，宿主在 `app.js`。
 * DSH 的反馈/分支插槽没有后端，这里不造死按钮。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./stats-model.cjs'))
  else root.TurnTail = factory(root.StatsModel)
})(globalThis, function (Stats) {
  'use strict'

  const STATUS_LABEL = Object.freeze({ done: '已完成', error: '失败', canceled: '已停止' })

  function number(value) {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : 0
  }

  /** 结束后是否还该显示尾部：流式中的回答由光标负责，不提前报完成。 */
  function isSettled(message) {
    return message !== null
      && typeof message === 'object'
      && message.role === 'assistant'
      && message.streaming !== true
  }

  /** 按 turnId 精确匹配，历史消息退化为回合序号（turnIndex 从 1 开始）。 */
  function findTurn(turns, message, turnIndex) {
    const list = Array.isArray(turns) ? turns : []
    const turnId = typeof message.turnId === 'string' ? message.turnId : ''
    if (turnId !== '') {
      const exact = list.find(turn => turn !== null && typeof turn === 'object' && String(turn.turnId ?? '') === turnId)
      if (exact !== undefined) return exact
    }
    const index = number(turnIndex)
    return list.find(turn => turn !== null && typeof turn === 'object' && number(turn.turnIndex) === index) ?? null
  }

  /** 持久化统计的起止优先（回合级）；没有就退回消息自己的流式起止。 */
  function durationOf(message, turn) {
    const startedAt = number(turn?.startedAt) || number(message.startedAt)
    const endedAt = number(turn?.endedAt) || number(message.endedAt)
    if (startedAt <= 0 || endedAt < startedAt) return null
    return endedAt - startedAt
  }

  /** DSH 口径：不足一秒也至少说「1 秒」，不出现「用时 0 秒」。 */
  function formatDuration(ms) {
    const seconds = Math.max(1, Math.floor(number(ms) / 1000))
    if (seconds < 60) return `${String(seconds)} 秒`
    const minutes = Math.floor(seconds / 60)
    if (minutes < 60) {
      const rest = seconds % 60
      return rest === 0 ? `${String(minutes)} 分` : `${String(minutes)} 分 ${String(rest)} 秒`
    }
    return `${String(Math.floor(minutes / 60))} 小时 ${String(minutes % 60)} 分`
  }

  function pad2(value) {
    return String(value).padStart(2, '0')
  }

  /** 同日只报 HH:mm；跨日补日期，避免历史消息看起来像刚刚发生。 */
  function clockOf(at, now) {
    if (at <= 0) return ''
    const date = new Date(at)
    const current = new Date(number(now) || Date.now())
    if (Number.isNaN(date.getTime())) return ''
    const clock = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
    const sameDay = date.getFullYear() === current.getFullYear()
      && date.getMonth() === current.getMonth()
      && date.getDate() === current.getDate()
    if (sameDay) return clock
    if (date.getFullYear() === current.getFullYear()) return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${clock}`
    return `${String(date.getFullYear())}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${clock}`
  }

  function stepsOf(message, turn) {
    const fromStats = Array.isArray(turn?.steps) ? turn.steps.length : 0
    return fromStats > 0 ? fromStats : number(message.steps)
  }

  /** 用量与底部药丸同口径：四桶求和，不把缓存重复计一次。 */
  function tokensOf(turn) {
    if (turn === null || turn === undefined) return 0
    return Stats.foldUsage([turn]).buckets.total
  }

  function metaOf(message, turn) {
    const parts = []
    const steps = stepsOf(message, turn)
    if (steps > 0) parts.push(`${String(steps)} 步`)
    const tokens = tokensOf(turn)
    if (tokens > 0) parts.push(`用量 ${Stats.formatTokens(tokens)} tok`)
    return parts.join(' · ')
  }

  function statusOf(message) {
    const status = String(message.status ?? 'done')
    return STATUS_LABEL[status] === undefined ? 'done' : status
  }

  /**
   * 一条消息 → 尾部视图。
   * @param message - 渲染单元里的 assistant 消息。
   * @param turns - `state.turns`（turn-stats 投影）。
   * @param turnIndex - 时间线回合号（1 起）。
   * @param now - 当前时刻，仅用于判断消息是否属于今天。
   */
  function view(message, turns, turnIndex, now) {
    if (!isSettled(message)) return { visible: false }
    const turn = findTurn(turns, message, turnIndex)
    const status = statusOf(message)
    const duration = durationOf(message, turn)
    const statusText = duration === null
      ? STATUS_LABEL[status]
      : `${STATUS_LABEL[status]}，用时 ${formatDuration(duration)}`
    const endedAt = number(turn?.endedAt) || number(message.endedAt)
    const copyText = String(message.text ?? '')
    return {
      visible: true,
      status,
      statusText,
      metaText: metaOf(message, turn),
      clockText: clockOf(endedAt, now),
      copyText
    }
  }

  return { view, formatDuration, clockOf, findTurn, isSettled }
})
