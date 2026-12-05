/**
 * 输入区底部的统计药丸（composer stats pills）。
 *
 * 三个按钮各开一个弹层：活动、上下文、用量。只读 `StatsModel.statsView()`
 * 的结果，不自己算数；面板用 textContent 拼装，不把模型输出当 HTML。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.StatsPillsUI = factory()
})(globalThis, function () {
  'use strict'

  const NS = 'http://www.w3.org/2000/svg'
  const RING_RADIUS = 5.5
  const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS

  function el(doc, tag, className, text) {
    const node = doc.createElement(tag)
    if (className !== '') node.className = className
    if (text !== undefined) node.textContent = text
    return node
  }

  /** 12px line icon; the path is static, so no user data reaches the SVG. */
  function icon(doc, path) {
    const svg = doc.createElementNS(NS, 'svg')
    svg.setAttribute('viewBox', '0 0 12 12')
    svg.setAttribute('class', 'stat-icon')
    svg.setAttribute('aria-hidden', 'true')
    const shape = doc.createElementNS(NS, 'path')
    shape.setAttribute('d', path)
    svg.append(shape)
    return svg
  }

  function ring(doc) {    const svg = doc.createElementNS(NS, 'svg')
    svg.setAttribute('viewBox', '0 0 14 14')
    svg.setAttribute('class', 'stat-ring')
    svg.setAttribute('aria-hidden', 'true')
    const track = doc.createElementNS(NS, 'circle')
    track.setAttribute('cx', '7')
    track.setAttribute('cy', '7')
    track.setAttribute('r', String(RING_RADIUS))
    track.setAttribute('class', 'stat-ring-track')
    const value = doc.createElementNS(NS, 'circle')
    value.setAttribute('cx', '7')
    value.setAttribute('cy', '7')
    value.setAttribute('r', String(RING_RADIUS))
    value.setAttribute('class', 'stat-ring-value')
    value.setAttribute('stroke-dasharray', String(RING_CIRCUMFERENCE))
    value.setAttribute('stroke-dashoffset', String(RING_CIRCUMFERENCE))
    svg.append(track, value)
    return { svg, value }
  }

  function panelRow(doc, label, value, tone) {
    const row = el(doc, 'div', 'stat-row')
    row.append(el(doc, 'span', 'stat-row-label', label), el(doc, 'span', `stat-row-value${tone === undefined ? '' : ` is-${tone}`}`, value))
    return row
  }

  function create(options) {
    const doc = options.root.ownerDocument
    const stats = options.Stats
    const root = options.root
    root.replaceChildren()

    const activity = el(doc, 'button', 'stat-pill')
    activity.type = 'button'
    activity.dataset.panel = 'activity'
    activity.title = '轮次、步数与速度'
    const activityText = el(doc, 'span', 'stat-text', '')
    activity.append(icon(doc, 'M6 1.5a4.5 4.5 0 1 0 0 9a4.5 4.5 0 0 0 0-9Zm0 2v2.6l1.8 1.1'), activityText)

    const usage = el(doc, 'button', 'stat-pill')
    usage.type = 'button'
    usage.dataset.panel = 'usage'
    usage.title = 'token 用量与缓存命中'
    const usageText = el(doc, 'span', 'stat-text', '')
    usage.append(icon(doc, 'M2 3.2c0-1 1.8-1.8 4-1.8s4 .8 4 1.8-1.8 1.8-4 1.8-4-.8-4-1.8Zm0 0v5.6c0 1 1.8 1.8 4 1.8s4-.8 4-1.8V3.2'), usageText)

    const context = el(doc, 'button', 'stat-pill stat-pill-context')
    context.type = 'button'
    context.dataset.panel = 'context'
    context.title = '上下文占用'
    const ringParts = ring(doc)
    const contextText = el(doc, 'span', 'stat-text', '—')
    context.append(ringParts.svg, contextText)

    root.append(activity, usage, context)

    const pop = el(doc, 'div', 'stat-pop')
    pop.hidden = true
    pop.setAttribute('role', 'dialog')
    doc.body.append(pop)

    let view = null
    let openName = null

    const place = button => {
      const rect = button.getBoundingClientRect()
      // Measure after content exists; panel height varies by row count.
      const height = pop.offsetHeight
      const width = pop.offsetWidth
      const top = Math.max(8, rect.top - height - 8)
      const left = Math.min(Math.max(8, rect.left + rect.width / 2 - width / 2), doc.documentElement.clientWidth - width - 8)
      pop.style.top = `${String(top)}px`
      pop.style.left = `${String(left)}px`
    }

    const renderPanel = name => {
      if (view === null) return
      pop.replaceChildren()
      const title = el(doc, 'div', 'stat-pop-title', name === 'activity' ? '活动' : name === 'context' ? '上下文' : '用量')
      pop.append(title)
      if (name === 'activity') {
        pop.append(
          panelRow(doc, '轮次', String(view.activity.turnCount)),
          panelRow(doc, '步数', String(view.activity.stepCount)),
          panelRow(doc, '模型耗时', stats.formatSeconds(view.activity.modelMs)),
          panelRow(doc, '工具耗时', stats.formatSeconds(view.activity.toolMs)),
          panelRow(doc, '平均首字', view.activity.ttftMs === null ? '—' : stats.formatSeconds(view.activity.ttftMs)),
          panelRow(doc, '解码速度', view.activity.speed === null ? '—' : `${stats.formatSpeed(view.activity.speed)} tok/s`)
        )
      } else if (name === 'usage') {
        pop.append(
          panelRow(doc, '总 token', stats.formatTokens(view.usage.buckets.total)),
          panelRow(doc, '未缓存输入', stats.formatTokens(view.usage.buckets.uncachedInput)),
          panelRow(doc, '缓存读', stats.formatTokens(view.usage.buckets.cacheRead)),
          panelRow(doc, '缓存写', stats.formatTokens(view.usage.buckets.cacheWrite)),
          panelRow(doc, '输出', stats.formatTokens(view.usage.buckets.output)),
          panelRow(doc, '缓存命中', stats.formatPercent(view.usage.cachePercent)),
          panelRow(doc, '思考', stats.formatTokens(view.usage.reasoning))
        )
      } else {
        pop.append(
          panelRow(doc, '已用', stats.formatTokens(view.context.used)),
          panelRow(doc, '窗口', view.context.window > 0 ? stats.formatTokens(view.context.window) : '—'),
          panelRow(doc, '占比', view.label.context),
          el(doc, 'p', 'stat-note', '最近一次请求的 prompt 实报值；不含正在生成的输出。')
        )
      }
    }

    const toggle = name => {
      if (openName === name) {
        close()
        return
      }
      openName = name
      renderPanel(name)
      pop.hidden = false
      for (const pill of [activity, context, usage]) pill.classList.toggle('is-open', pill.dataset.panel === name)
      const button = name === 'activity' ? activity : name === 'context' ? context : usage
      place(button)
    }

    const close = () => {
      openName = null
      pop.hidden = true
      for (const pill of [activity, context, usage]) pill.classList.remove('is-open')
    }

    activity.addEventListener('click', event => { event.stopPropagation(); toggle('activity') })
    context.addEventListener('click', event => { event.stopPropagation(); toggle('context') })
    usage.addEventListener('click', event => { event.stopPropagation(); toggle('usage') })
    const onDocClick = () => close()
    const onKey = event => { if (event.key === 'Escape') close() }
    doc.addEventListener('click', onDocClick)
    doc.addEventListener('keydown', onKey)
    const onResize = () => close()
    doc.defaultView?.addEventListener('resize', onResize)

    function update(next) {
      view = next
      const empty = next === null || next.empty === true
      root.hidden = empty
      if (empty) {
        close()
        return
      }
      activityText.textContent = next.label.activity
      usageText.textContent = next.label.usage
      contextText.textContent = next.label.context
      const percent = next.context.percent === null ? 0 : next.context.percent
      ringParts.value.setAttribute('stroke-dashoffset', String(RING_CIRCUMFERENCE * (1 - percent / 100)))
      context.classList.toggle('is-warn', percent >= 60 && percent < 85)
      context.classList.toggle('is-danger', percent >= 85)
      usage.classList.toggle('is-dim', next.usage.cachePercent === null)
      if (openName !== null) {
        renderPanel(openName)
        const button = openName === 'activity' ? activity : openName === 'context' ? context : usage
        place(button)
      }
    }

    return {
      update,
      close,
      destroy() {
        doc.removeEventListener('click', onDocClick)
        doc.removeEventListener('keydown', onKey)
        doc.defaultView?.removeEventListener('resize', onResize)
        pop.remove()
      }
    }
  }

  return { create, RING_CIRCUMFERENCE }
})
