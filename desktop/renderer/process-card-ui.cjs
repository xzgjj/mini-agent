/**
 * DOM host for the turn process card (回合过程卡).
 *
 * Owns nodes, timers and the two behaviours that cannot live in a pure model:
 * the 150 ms minimum residence for the live title, and the collapse anchor
 * that keeps the header still when the body disappears. All text comes from
 * `process-card.cjs`; this module never parses events or decides semantics.
 *
 * Loaded as a classic script in the sandboxed renderer (`window.ProcessCardUI`)
 * and by the zero-dependency demo page. No Node, no Electron, no framework.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./fold-common.cjs'))
  else root.ProcessCardUI = factory(root.FoldCommon)
})(globalThis, function (FoldCommon) {
  'use strict'

  /** Re-read the running clock once a second, like the source indicator. */
  const TICK_MS = 1_000
  /** Error rows open themselves once, so a failure is never hidden. */
  const AUTO_OPEN_ERROR = true
  /** Bodies need a unique id for `aria-controls`; two cards can share a turn. */
  let bodySeq = 0

  function element(tag, className, text) {
    const node = document.createElement(tag)
    if (className !== undefined && className !== '') node.className = className
    if (text !== undefined) node.textContent = text
    return node
  }

  /** Write text only when it changed: the streaming path calls this per frame. */
  function setText(node, value) {
    const next = String(value ?? '')
    if (node.textContent !== next) node.textContent = next
  }

  function create(options) {
    const opts = options ?? {}
    const scroller = opts.scroller ?? null
    const clock = typeof opts.now === 'function' ? opts.now : () => Date.now()
    const model = opts.model
    if (model === undefined || model === null) throw new Error('ProcessCardUI requires the ProcessCard model')

    const state = {
      timer: null,
      expanded: true,
      userToggled: false,
      finished: false,
      rows: new Map()
    }

    /** One title's minimum-residence bookkeeping (head and group run apart). */
    function slot() {
      return { title: '', lastSwapAt: 0, pending: null, timer: null }
    }
    const headSlot = slot()
    const groupSlot = slot()

    const head = element('button', 'process-head')
    head.type = 'button'
    head.setAttribute('aria-expanded', 'true')
    const chevron = element('span', 'process-chevron')
    chevron.setAttribute('aria-hidden', 'true')
    const title = element('span', 'process-title', '深度求索中')
    const dots = element('span', 'process-dots', '···')
    dots.setAttribute('aria-hidden', 'true')
    head.append(chevron, title, dots)

    const groupTitle = element('span', 'process-group-title', '正在准备')
    const groupHead = element('div', 'process-group-head')
    groupHead.append(groupTitle)
    const rows = element('ol', 'process-rows')
    const group = element('div', 'process-group')
    group.setAttribute('role', 'group')
    group.append(groupHead, rows)

    const body = element('div', 'process-body')
    bodySeq += 1
    body.id = `process-body-${String(bodySeq)}`
    body.append(group)
    head.setAttribute('aria-controls', body.id)

    const card = element('section', 'process-card')
    card.dataset.turn = String(opts.turn ?? '')
    card.dataset.status = 'running'
    card.append(head, body)

    head.addEventListener('click', () => {
      state.userToggled = true
      setExpanded(!state.expanded)
    })

    /** Collapse or expand with a one-frame anchor compensation. */
    function setExpanded(next) {
      if (next === state.expanded) return
      const anchorBefore = head.getBoundingClientRect().top
      const scrollBefore = scroller === null ? 0 : scroller.scrollTop
      state.expanded = next
      body.hidden = !next
      head.setAttribute('aria-expanded', String(next))
      card.classList.toggle('is-collapsed', !next)
      if (!next) body.classList.remove('is-scrollable')
      requestAnimationFrame(() => {
        syncOverflow()
        if (scroller === null) return
        const anchorAfter = head.getBoundingClientRect().top
        const max = scroller.scrollHeight - scroller.clientHeight
        scroller.scrollTop = model.anchorScroll(scrollBefore, anchorBefore, anchorAfter, max)
      })
    }

    function applyTitle(box, node, text) {
      const next = model.stableTitle(box, text, clock(), model.MIN_TITLE_MS)
      box.title = next.title
      box.lastSwapAt = next.lastSwapAt
      box.pending = next.pending
      setText(node, next.title)
      if (box.timer !== null) clearTimeout(box.timer)
      box.timer = null
      if (next.pending !== null) {
        const wait = Math.max(16, model.MIN_TITLE_MS - (clock() - next.lastSwapAt))
        box.timer = setTimeout(() => applyTitle(box, node, next.pending), wait)
      }
    }

    function refreshClock() {
      const card_ = state.card
      if (card_ === undefined || card_.status !== 'running') return
      applyTitle(headSlot, title, model.statusTitle(card_, clock()))
    }

    function startTimer() {
      if (state.timer !== null) return
      state.timer = setInterval(refreshClock, TICK_MS)
    }

    function stopTimer() {
      if (state.timer === null) return
      clearInterval(state.timer)
      state.timer = null
    }

    function rowNode(row) {
      if (row.kind === 'context') return contextNode(row)
      if (row.kind === 'reasoning') return reasoningNode(row)
      return toolNode(row)
    }

    function contextNode(row) {
      const line = element('li', 'process-row is-context')
      line.dataset.kind = 'context'
      const label = element('span', 'process-row-label', row.label)
      const detail = element('span', 'process-row-target', row.detail)
      line.append(label, detail)
      return { element: line, update: next => setText(detail, next.detail) }
    }

    function reasoningNode(row) {
      const line = element('li', 'process-row is-reasoning')
      line.dataset.kind = 'reasoning'
      const button = element('button', 'process-row-head')
      button.type = 'button'
      button.setAttribute('aria-expanded', 'false')
      const label = element('span', 'process-row-label', row.label)
      const summary = element('span', 'process-row-target', row.summary)
      const mark = element('span', 'process-row-meta', '思考中')
      button.append(label, summary, mark)
      const output = element('pre', 'process-row-body')
      line.append(button, output)
      const fold = FoldCommon.bindFold({ head: button, body: output, open: false })
      const local = { summary: row.summary }
      return {
        element: line,
        update(next) {
          local.summary = model.reasoningSummary(local.summary, next.text, next.streaming !== true)
          setText(summary, local.summary === '' ? '思考中…' : local.summary)
          setText(mark, next.streaming === true ? '思考中' : '已思考')
          setText(output, next.text)
          line.classList.toggle('is-streaming', next.streaming === true)
          if (next.streaming !== true && fold.isOpen) fold.anchor()
        }
      }
    }

    function toolNode(row) {
      const line = element('li', 'process-row is-tool')
      line.dataset.kind = 'tool'
      line.dataset.status = row.status
      const button = element('button', 'process-row-head')
      button.type = 'button'
      button.setAttribute('aria-expanded', 'false')
      const dot = element('span', 'process-row-dot')
      const label = element('span', 'process-row-label', row.label)
      const target = element('span', 'process-row-target', row.target)
      const meta = element('span', 'process-row-meta')
      button.append(dot, label, target, meta)
      if ((row.category === 'read' || row.category === 'image') && row.target !== '' && typeof opts.onOpenResource === 'function') {
        const open = element('span', 'process-row-open', '打开')
        open.setAttribute('role', 'button')
        open.title = '在资源视图中打开'
        open.addEventListener('click', event => {
          event.stopPropagation()
          opts.onOpenResource({ path: row.target, name: row.name })
        })
        button.append(open)
      }
      const output = element('pre', 'process-row-body')
      line.append(button, output)
      const fold = FoldCommon.bindFold({ head: button, body: output, open: false })
      return {
        element: line,
        update(next) {
          line.dataset.status = next.status
          setText(target, next.target)
          setText(meta, toolMeta(next))
          setText(output, next.output === '' ? '没有输出' : next.output)
          if (next.status === 'error' && AUTO_OPEN_ERROR && !fold.isOpen) fold.setOpen(true)
        }
      }
    }

    /** One short badge: running / duration / exit code / failure. */
    function toolMeta(row) {
      if (row.status === 'running') return '执行中'
      if (row.status === 'error') return row.exitCode === null ? '失败' : `退出码 ${String(row.exitCode)}`
      const duration = model.formatDuration(row.durationMs)
      return duration === '' || row.durationMs < 1_000 ? '完成' : duration
    }

    function syncRows(list) {
      const seen = new Set()
      let cursor = rows.firstChild
      for (const row of list) {
        seen.add(row.id)
        let entry = state.rows.get(row.id)
        if (entry === undefined) {
          entry = rowNode(row)
          state.rows.set(row.id, entry)
        }
        entry.update(row)
        if (entry.element === cursor) cursor = cursor.nextSibling
        else rows.insertBefore(entry.element, cursor)
      }
      while (cursor !== null) {
        const next = cursor.nextSibling
        cursor.remove()
        cursor = next
      }
      for (const [id, entry] of state.rows) {
        if (seen.has(id)) continue
        entry.element.remove()
        state.rows.delete(id)
      }
    }

    /** Fade only when the body really overflows; short cards stay crisp. */
    function syncOverflow() {
      if (body.hidden) return
      body.classList.toggle('is-scrollable', body.scrollHeight - body.clientHeight > 1)
    }

    /** Apply one card snapshot. Every call is idempotent. */
    function update(next) {
      state.card = next
      card.dataset.status = next.status
      card.classList.toggle('is-running', next.status === 'running')
      card.classList.toggle('is-error', next.status === 'error')
      card.classList.toggle('is-canceled', next.status === 'canceled')
      dots.hidden = next.status !== 'running'
      group.classList.toggle('is-live', next.status === 'running')
      applyTitle(groupSlot, groupTitle, next.status === 'running' ? next.liveTitle : next.summary.title)
      if (next.status === 'running') {
        applyTitle(headSlot, title, model.statusTitle(next, clock()))
        startTimer()
      } else {
        stopTimer()
        applyTitle(headSlot, title, model.statusTitle(next, clock()))
        if (!state.finished && !state.userToggled) {
          state.finished = true
          setExpanded(false)
        }
        state.finished = true
      }
      syncRows(next.rows)
      requestAnimationFrame(syncOverflow)
    }

    function destroy() {
      stopTimer()
      for (const box of [headSlot, groupSlot]) {
        if (box.timer !== null) clearTimeout(box.timer)
        box.timer = null
      }
      card.remove()
      state.rows.clear()
    }

    return { element: card, update, destroy, isExpanded: () => state.expanded }
  }

  return { create, TICK_MS }
})
