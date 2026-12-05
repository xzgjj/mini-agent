/**
 * 统计折叠（stats folds）：把 `turn-stats` 记录折成底部药丸要显示的数字。
 *
 * 口径与 DSH 一致，三个药丸各管一件事：
 * - 活动：轮/步/解码速度；只算真正流式解码的时间段（首 token → 步结束）。
 * - 上下文：最近一次请求实报的 prompt token ÷ 窗口，不做「预估增量」。
 * - 用量：四个互斥桶（未缓存输入/缓存读/缓存写/输出），缓存率只按输入侧算。
 *
 * 纯函数，不碰 DOM、不碰 Electron；`turn-stats` 由宿主进程采集并落盘。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.StatsModel = factory()
})(globalThis, function () {
  'use strict'

  function number(value) {
    const parsed = Number(value)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
  }

  function turnsOf(turns) {
    return Array.isArray(turns) ? turns.filter(turn => turn !== null && typeof turn === 'object') : []
  }

  function stepsOf(turns) {
    const steps = []
    for (const turn of turnsOf(turns)) {
      for (const step of Array.isArray(turn.steps) ? turn.steps : []) {
        if (step !== null && typeof step === 'object') steps.push(step)
      }
    }
    return steps
  }

  /** 一条 usage 拆成互斥四桶；缓存桶大于 prompt 时截断，不产生负值。 */
  function bucketsOf(usage) {
    const cacheRead = number(usage?.cacheReadTokens)
    const cacheWrite = number(usage?.cacheWriteTokens)
    const uncachedInput = Math.max(0, number(usage?.promptTokens) - cacheRead - cacheWrite)
    const output = number(usage?.completionTokens)
    return { uncachedInput, cacheRead, cacheWrite, output, total: uncachedInput + cacheRead + cacheWrite + output }
  }

  /** 用量折叠：四桶总和 + 缓存命中率（输入侧，0–100）。 */
  function foldUsage(turns) {
    const buckets = { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 }
    let reasoning = 0
    for (const step of stepsOf(turns)) {
      const one = bucketsOf(step.usage)
      buckets.uncachedInput += one.uncachedInput
      buckets.cacheRead += one.cacheRead
      buckets.cacheWrite += one.cacheWrite
      buckets.output += one.output
      buckets.total += one.total
      reasoning += number(step.usage?.reasoningTokens)
    }
    const input = buckets.uncachedInput + buckets.cacheRead + buckets.cacheWrite
    return {
      buckets,
      reasoning,
      cachePercent: input <= 0 ? null : (buckets.cacheRead / input) * 100
    }
  }

  /** 活动折叠：轮、步、模型/工具耗时、首字延迟与解码速度。 */
  function foldActivity(turns) {
    const list = turnsOf(turns)
    const steps = stepsOf(list)
    let modelMs = 0
    let toolMs = 0
    let decodeMs = 0
    let decodeTokens = 0
    let ttftMs = 0
    let ttftCount = 0
    let toolCalls = 0
    for (const step of steps) {
      const startedAt = number(step.startedAt)
      const endedAt = number(step.endedAt)
      if (startedAt > 0 && endedAt >= startedAt) modelMs += endedAt - startedAt
      const firstTokenAt = number(step.firstTokenAt)
      if (firstTokenAt > 0 && endedAt > firstTokenAt) {
        decodeMs += endedAt - firstTokenAt
        decodeTokens += number(step.usage?.completionTokens)
        ttftMs += firstTokenAt - startedAt
        ttftCount += 1
      }
      for (const tool of Array.isArray(step.toolCalls) ? step.toolCalls : []) {
        toolCalls += 1
        const callAt = number(tool.callAt)
        const resultAt = number(tool.resultAt)
        if (callAt > 0 && resultAt >= callAt) toolMs += resultAt - callAt
      }
    }
    const turnCount = new Set(list.filter(turn => Array.isArray(turn.steps) && turn.steps.length > 0).map(turn => String(turn.turnId ?? ''))).size
    // 解码窗口小于一帧的样本只会把 bursty 网络抖动放大成荒谬的速度，
    // 宁可显示「—」也不报一个用户无法据此判断的数字。
    const speed = decodeMs >= 20 && decodeTokens > 0 ? (decodeTokens * 1000) / decodeMs : null
    return {
      turnCount,
      stepCount: steps.length,
      toolCalls,
      modelMs,
      toolMs,
      decodeMs,
      decodeTokens,
      speed,
      ttftMs: ttftCount > 0 ? ttftMs / ttftCount : null
    }
  }

  /** 上下文：取时间上最后一次请求的 prompt 实报值，不叠加输出。 */
  function foldContext(turns, contextWindow) {
    const window = number(contextWindow)
    let latest = null
    for (const step of stepsOf(turns)) {
      const endedAt = number(step.endedAt)
      const usage = step.usage
      if (usage === null || typeof usage !== 'object') continue
      const used = number(usage.promptTokens)
      if (used <= 0) continue
      if (latest === null || endedAt >= latest.endedAt) latest = { used, endedAt }
    }
    if (window <= 0) return { used: latest === null ? 0 : latest.used, window, percent: null }
    const used = latest === null ? 0 : latest.used
    return { used, window, percent: Math.min(100, Math.round((used / window) * 100)) }
  }

  /** 一次算齐三个药丸，UI 不再各自取数。 */
  function statsView(turns, contextWindow) {
    const activity = foldActivity(turns)
    const usage = foldUsage(turns)
    const context = foldContext(turns, contextWindow)
    return {
      activity,
      usage,
      context,
      empty: activity.stepCount === 0,
      label: {
        activity: activityLabel(activity),
        usage: usageLabel(usage),
        context: context.percent === null ? '—' : `${String(context.percent)}%`
      }
    }
  }

  function activityLabel(activity) {
    const parts = [`${String(activity.turnCount)} 轮`, `${String(activity.stepCount)} 步`]
    if (activity.speed !== null) parts.push(`${formatSpeed(activity.speed)} tok/s`)
    return parts.join(' · ')
  }

  function usageLabel(usage) {
    const total = usage.buckets.total
    if (total <= 0) return '0 tok'
    if (usage.cachePercent === null) return `${formatTokens(total)} tok`
    return `${formatTokens(total)} tok · 缓存命中 ${formatPercent(usage.cachePercent)}`
  }

  /** 30.2K / 65.7M / 1.2B；末尾 .0 去掉。 */
  function formatTokens(value) {
    const count = number(value)
    if (count < 1000) return String(Math.floor(count))
    const units = [
      [1_000_000_000, 'B'],
      [1_000_000, 'M'],
      [1_000, 'K']
    ]
    for (const [size, suffix] of units) {
      if (count >= size) return `${(count / size).toFixed(1).replace(/\.0$/u, '')}${suffix}`
    }
    return String(Math.floor(count))
  }

  /** 向下取整：99.9% 显示 99%，只有真正 100% 才写 100%。 */
  function formatPercent(value) {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—'
    return `${String(Math.floor(Number(value)))}%`
  }

  function formatSpeed(value) {
    const speed = Number(value)
    if (!Number.isFinite(speed) || speed <= 0) return '—'
    if (speed < 10) return speed.toFixed(1)
    return String(Math.round(speed))
  }

  /** 轨迹表的时长列：3.95s / 1m 07s / 2m。 */
  function formatSeconds(ms) {
    const value = Number(ms)
    if (!Number.isFinite(value) || value < 0) return '—'
    if (value < 1000) return `${(value / 1000).toFixed(2)}s`
    const seconds = value / 1000
    if (seconds < 60) return `${seconds.toFixed(2)}s`
    const minutes = Math.floor(seconds / 60)
    const rest = Math.round(seconds % 60)
    if (minutes < 60) return rest === 0 ? `${String(minutes)}m` : `${String(minutes)}m ${String(rest).padStart(2, '0')}s`
    const hours = Math.floor(minutes / 60)
    const minutesRest = minutes % 60
    return minutesRest === 0 ? `${String(hours)}h` : `${String(hours)}h ${String(minutesRest).padStart(2, '0')}m`
  }

  return {
    bucketsOf,
    foldUsage,
    foldActivity,
    foldContext,
    statsView,
    formatTokens,
    formatPercent,
    formatSpeed,
    formatSeconds
  }
})
