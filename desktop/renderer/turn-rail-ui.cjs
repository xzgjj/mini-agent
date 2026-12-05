/**
 * Desktop turn rail: nodes, scrolling and pointer/keyboard previews.
 *
 * Framework-free counterpart of DSH `TurnNavigator`. The whole session is
 * already in the renderer, so marks never page history: a click is a plain
 * transcript scroll. Geometry and preview budgets live in `turn-rail.cjs`;
 * this file only touches the DOM.
 *
 * Loaded as a classic script (`window.TurnRailUI`).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.TurnRailUI = factory()
})(globalThis, function () {
  'use strict'

  const TRANSCRIPT_TOP_OFFSET = 8
  const READING_LINE_PX = 24

  function scene() {
    if (typeof globalThis.document === 'undefined') throw new Error('turn-rail-ui 需要 DOM')
    return globalThis.document
  }

  function reducedMotion() {
    return typeof globalThis.matchMedia === 'function' && globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches
  }

  function motionBehavior() {
    return reducedMotion() ? 'auto' : 'smooth'
  }

  /**
   * Mount one rail into a slot element.
   * @param {{
   *   slot: HTMLElement,
   *   transcript: HTMLElement,
   *   rail: typeof import('./turn-rail.cjs'),
   *   onNavigate?: (item: {turn: number}) => void,
   *   labels?: {label?: string, jump?: (turn: number) => string, turn?: (turn: number) => string}
   * }} options
   */
  function createTurnRail(options) {
    const rail = options.rail
    const slot = options.slot
    const transcript = options.transcript
    if (rail === undefined || slot === null || slot === undefined || transcript === null || transcript === undefined) {
      throw new Error('turn-rail: 需要 rail、slot 与 transcript')
    }
    const onNavigate = typeof options.onNavigate === 'function' ? options.onNavigate : () => {}
    const labels = {
      label: options.labels?.label ?? '轮次导航',
      jump: options.labels?.jump ?? (turn => `跳到第 ${String(turn)} 轮`),
      turn: options.labels?.turn ?? (turn => `第 ${String(turn)} 轮`)
    }
    const doc = scene()

    const frame = doc.createElement('nav')
    frame.className = 'turn-rail-frame'
    frame.setAttribute('aria-label', labels.label)
    frame.hidden = true
    const scroller = doc.createElement('div')
    scroller.className = 'turn-rail-scroller'
    const marks = doc.createElement('div')
    marks.className = 'turn-rail-marks'
    const preview = doc.createElement('div')
    preview.className = 'turn-rail-preview'
    preview.id = 'turn-rail-preview'
    preview.setAttribute('role', 'tooltip')
    preview.hidden = true
    const previewPrompt = doc.createElement('div')
    previewPrompt.className = 'turn-rail-preview-prompt'
    const previewResponse = doc.createElement('div')
    previewResponse.className = 'turn-rail-preview-response'
    preview.append(previewPrompt, previewResponse)
    scroller.append(marks)
    frame.append(scroller, preview)
    slot.append(frame)

    let items = rail.EMPTY_ITEMS
    let activeTurn = null
    let previewTurn = null
    let pointerInside = false
    let frameRequest = null
    const nodes = new Map()
    let anchors = []
    let anchorsKey = ''

    function itemOf(turn) {
      return items.find(item => item.turn === turn)
    }

    function indexOf(turn) {
      return items.findIndex(item => item.turn === turn)
    }

    function paint() {
      for (const [turn, node] of nodes) {
        const active = turn === activeTurn
        const previewed = turn === previewTurn
        node.classList.toggle('is-active', active)
        node.classList.toggle('is-preview', !active && previewed)
        if (active) node.setAttribute('aria-current', 'true')
        else node.removeAttribute('aria-current')
        if (previewed) node.setAttribute('aria-describedby', preview.id)
        else node.removeAttribute('aria-describedby')
      }
    }

    function makeMark(item, index) {
      const button = doc.createElement('button')
      button.type = 'button'
      button.className = 'turn-rail-mark'
      button.dataset.turn = String(item.turn)
      button.style.top = `${String(rail.markTop(index))}px`
      button.setAttribute('aria-label', labels.jump(item.turn))
      button.setAttribute('aria-setsize', String(items.length))
      button.setAttribute('aria-posinset', String(index + 1))
      button.addEventListener('pointermove', () => showPreview(item.turn))
      button.addEventListener('focus', () => showPreview(item.turn))
      button.addEventListener('blur', () => hidePreview())
      button.addEventListener('click', () => onNavigate(item))
      marks.append(button)
      nodes.set(item.turn, button)
    }

    /** Mount only the marks near the scroll window, keeping focus and preview alive. */
    function renderWindow() {
      if (items.length < 2) {
        nodes.clear()
        marks.replaceChildren()
        return
      }
      const range = rail.visibleRange(items.length, scroller.scrollTop, scroller.clientHeight)
      const first = range.start
      const last = range.end
      const keep = new Set()
      for (let index = first; index <= last; index += 1) keep.add(items[index].turn)
      if (previewTurn !== null) keep.add(previewTurn)
      if (activeTurn !== null) keep.add(activeTurn)
      for (const [turn, node] of nodes) {
        if (keep.has(turn)) continue
        node.remove()
        nodes.delete(turn)
      }
      for (let index = first; index <= last; index += 1) {
        if (nodes.has(items[index].turn)) continue
        makeMark(items[index], index)
      }
      paint()
      positionPreview()
    }

    function scheduleWindow() {
      if (frameRequest !== null) return
      frameRequest = globalThis.requestAnimationFrame(() => {
        frameRequest = null
        renderWindow()
        paintFades()
      })
    }

    function paintFades() {
      const edges = rail.fadeEdges(scroller.scrollTop, scroller.clientHeight, items.length)
      scroller.classList.toggle('is-fade-top', edges.top)
      scroller.classList.toggle('is-fade-bottom', edges.bottom)
    }

    function showPreview(turn) {
      if (itemOf(turn) === undefined) return
      previewTurn = turn
      const item = itemOf(turn)
      previewPrompt.textContent = item.prompt === '' ? labels.turn(turn) : item.prompt
      previewResponse.textContent = item.response
      previewResponse.hidden = item.response === ''
      preview.hidden = false
      paint()
      positionPreview()
    }

    function hidePreview() {
      if (previewTurn === null) return
      previewTurn = null
      preview.hidden = true
      paint()
    }

    function positionPreview() {
      if (previewTurn === null) return
      const index = indexOf(previewTurn)
      if (index < 0) return
      const center = rail.markTop(index) + rail.PITCH_PX / 2 - scroller.scrollTop
      preview.style.setProperty('--turn-preview-center', `${String(center)}px`)
    }

    function setItems(next) {
      const list = Array.isArray(next) ? next : rail.EMPTY_ITEMS
      if (rail.sameItems(items, list)) return
      items = list
      if (activeTurn !== null && indexOf(activeTurn) < 0) activeTurn = null
      hidePreview()
      nodes.clear()
      marks.replaceChildren()
      marks.style.height = `${String(items.length * rail.PITCH_PX + rail.INSET_PX * 2)}px`
      frame.hidden = items.length < 2
      renderWindow()
      paintFades()
    }

    /** Clear the highlight and scroll offset when the transcript is replaced. */
    function resetView() {
      activeTurn = null
      hidePreview()
      scroller.scrollTop = 0
      paint()
      renderWindow()
      paintFades()
    }

    function setActive(turn) {
      const next = typeof turn === 'number' && indexOf(turn) >= 0 ? turn : null
      if (next === activeTurn) return
      activeTurn = next
      paint()
      if (activeTurn !== null && !pointerInside) revealActive()
    }

    function revealActive() {
      const index = indexOf(activeTurn)
      if (index < 0) return
      const height = scroller.clientHeight
      if (height <= 0) return
      const center = rail.markTop(index) + rail.PITCH_PX / 2
      const top = scroller.scrollTop
      if (center >= top + rail.FADE_PX && center <= top + height - rail.FADE_PX) return
      const target = rail.railScrollTarget(index, top, height, items.length)
      if (target === null || target === top) return
      scroller.scrollTo({ top: target, behavior: motionBehavior() })
    }

    /** Read `data-chat-turn` anchors once per transcript layout. */
    function readAnchors() {
      const key = `${String(transcript.scrollHeight)}:${String(transcript.clientHeight)}:${String(items.length)}`
      if (key === anchorsKey) return anchors
      const base = transcript.getBoundingClientRect().top - transcript.scrollTop
      const next = []
      for (const node of transcript.querySelectorAll('[data-chat-turn]')) {
        const turn = Number(node.dataset.chatTurn)
        if (!Number.isFinite(turn)) continue
        next.push({ turn, top: node.getBoundingClientRect().top - base })
      }
      anchors = next
      anchorsKey = key
      return anchors
    }

    /** Highlight the Turn on the reading line. */
    function sample() {
      if (items.length < 2) {
        setActive(null)
        return null
      }
      const anchorsNow = readAnchors()
      if (anchorsNow.length === 0) return null
      const turn = rail.activeTurnAt(anchorsNow, transcript.scrollTop + READING_LINE_PX)
      setActive(turn)
      return turn
    }

    /** Scroll the transcript so one Turn sits near the top, then mark it current. */
    function scrollToTurn(turn) {
      const node = transcript.querySelector(`[data-chat-turn="${String(turn)}"]`)
      if (node === null) return false
      const top = node.getBoundingClientRect().top - transcript.getBoundingClientRect().top + transcript.scrollTop - TRANSCRIPT_TOP_OFFSET
      transcript.scrollTo({ top: Math.max(0, top), behavior: motionBehavior() })
      setActive(turn)
      return true
    }

    /** Remeasure after the chat pane becomes visible again. */
    function refresh() {
      renderWindow()
      paintFades()
      sample()
    }

    scroller.addEventListener('scroll', () => {
      scheduleWindow()
    }, { passive: true })
    frame.addEventListener('pointerenter', () => {
      pointerInside = true
    })
    frame.addEventListener('pointerleave', () => {
      pointerInside = false
      hidePreview()
    })
    const observer = typeof globalThis.ResizeObserver === 'function' ? new globalThis.ResizeObserver(() => scheduleWindow()) : null
    if (observer !== null) observer.observe(slot)

    return {
      setItems,
      setActive,
      resetView,
      refresh,
      sample,
      scrollToTurn,
      destroy() {
        if (frameRequest !== null) globalThis.cancelAnimationFrame(frameRequest)
        observer?.disconnect()
        frame.remove()
        nodes.clear()
      }
    }
  }

  return { createTurnRail }
})

