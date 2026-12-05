/**
 * Desktop copy affordances: one button per finished answer, plus a capsule that
 * follows a text selection inside the transcript.
 *
 * Framework-free counterpart of DSH `MessageIconActions` (per-message copy with
 * a 1s check mark) and `HoverCard`'s copy feedback. Decisions live in
 * `copy-model.cjs`; this file owns nodes, listeners and the injected clipboard
 * writer, so it never touches Electron or the agent bridge directly.
 *
 * Loaded as a classic script (`window.CopyUI`). `mount` wires both entries once.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.CopyUI = factory()
})(globalThis, function () {
  'use strict'

  /** Copy icon + check icon; the phase attribute picks which one paints. */
  const ICONS = [
    '<svg class="is-copy" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">',
    '<rect x="5.6" y="5.6" width="7.8" height="7.8" rx="2"></rect>',
    '<path d="M10.4 3.9v-.4A1.5 1.5 0 0 0 8.9 2H4.1A1.5 1.5 0 0 0 2.6 3.5v4.8A1.5 1.5 0 0 0 4.1 9.8h.4"></path>',
    '</svg>',
    '<svg class="is-check" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">',
    '<path d="M3.4 8.6 6.2 11.4 12.6 4.8"></path>',
    '</svg>'
  ].join('')

  /** Spoken outcome for the two non-idle phases. */
  const OUTCOME_ARIA = Object.freeze({ copied: '已复制到剪贴板', failed: '复制失败' })

  const model = () => globalThis.CopyModel

  /** The document, or a clear failure instead of a half-built UI. */
  function scene() {
    if (typeof globalThis.document === 'undefined') throw new Error('copy-ui 需要 DOM')
    return globalThis.document
  }

  /**
   * Copy through the injected writer; a rejected bridge counts as failure so the
   * control never claims a success it did not get.
   * @param write - `(text) => Promise<boolean>`.
   * @param text - accepted text.
   */
  async function attempt(write, text) {
    try {
      return (await write(text)) === true
    } catch {
      return false
    }
  }

  /** Paint the answer button: icons only, label carried by aria/title. */
  function paintRow(row, button, phase, idleAria) {
    row.dataset.state = phase
    const label = model().labelOf(phase)
    button.title = label
    button.setAttribute('aria-label', phase === model().IDLE ? idleAria : OUTCOME_ARIA[phase])
  }

  /** Paint the capsule: the label is the button's own text. */
  function paintCapsule(capsule, button, phase, idleAria) {
    capsule.dataset.state = phase
    const label = model().labelOf(phase)
    button.textContent = label
    button.title = label
    button.setAttribute('aria-label', phase === model().IDLE ? idleAria : OUTCOME_ARIA[phase])
  }

  /**
   * One hover-revealed copy row, appended inside a finished answer.
   * @param bubble - the `.bubble.assistant` node to decorate.
   * @param write - clipboard writer.
   */
  function createRow(bubble, write) {
    const Model = model()
    const doc = scene()
    const row = doc.createElement('div')
    row.className = 'bubble-actions'
    row.hidden = true
    const button = doc.createElement('button')
    button.type = 'button'
    button.className = 'bubble-action'
    button.innerHTML = ICONS
    paintRow(row, button, Model.IDLE, '复制这条回答')
    row.append(button)

    let timer = null
    let pending = false
    const settle = () => {
      clearTimeout(timer)
      timer = globalThis.setTimeout(() => paintRow(row, button, Model.IDLE, '复制这条回答'), Model.FEEDBACK_MS)
    }

    button.addEventListener('click', async () => {
      if (pending || row.dataset.state !== Model.IDLE) return
      const body = bubble.querySelector('.bubble-text')
      // `.mdSource` 是渲染层保留的原文：复制出去要能再贴回 Markdown 语境。
      const source = typeof body?.mdSource === 'string' ? body.mdSource : body?.textContent ?? ''
      const text = Model.acceptText(source)
      if (!text.ok) return
      pending = true
      const ok = await attempt(write, text.text)
      pending = false
      paintRow(row, button, Model.nextPhase(Model.IDLE, 'accept', ok), '复制这条回答')
      settle()
    })

    return { row, destroy: () => clearTimeout(timer) }
  }

  /**
   * Keep one copy row in sync with every assistant bubble. The row lives inside
   * the bubble, so both renderers keep it attached: a wholesale
   * `replaceChildren` re-adds it with the new node, a keyed `append` leaves the
   * existing one in place.
   * @param log - transcript container.
   * @param write - clipboard writer.
   */
  function mountAnswerRows(log, write) {
    const Model = model()
    const rows = new WeakMap()
    const live = new Set()
    let busy = false

    const sync = () => {
      if (busy) return
      busy = true
      try {
        for (const bubble of log.querySelectorAll('.bubble.assistant')) {
          const known = rows.get(bubble)
          // A revealed row never hides again, so finished answers cost nothing per frame.
          if (known !== undefined && known.row.hidden === false) continue
          const text = bubble.querySelector('.bubble-text')
          // A streaming answer still carries the caret: copying it would paste half a reply.
          const streaming = text === null || text.querySelector('.caret') !== null
          const want = Model.answerCopyable({ text: text?.textContent ?? '', streaming })
          if (known !== undefined) {
            known.row.hidden = !want
            continue
          }
          if (!want) continue
          const entry = createRow(bubble, write)
          rows.set(bubble, entry)
          live.add(entry)
          entry.row.hidden = false
          bubble.append(entry.row)
        }
        for (const entry of live) {
          if (entry.row.isConnected === true) continue
          entry.destroy()
          live.delete(entry)
        }
      } finally {
        busy = false
      }
    }

    const observer = typeof globalThis.MutationObserver === 'function' ? new globalThis.MutationObserver(sync) : null
    observer?.observe(log, { childList: true, subtree: true, characterData: true })
    sync()

    return {
      destroy() {
        observer?.disconnect()
        for (const entry of live) entry.destroy()
        live.clear()
      }
    }
  }

  /**
   * Floating capsule anchored to a transcript selection. Shows on a settled
   * selection and hides on collapse, scroll, resize, Escape or an outside press.
   * @param log - transcript container; only selections inside it qualify.
   * @param write - clipboard writer.
   */
  function mountSelectionCapsule(log, write) {
    const Model = model()
    const doc = scene()
    const win = doc.defaultView
    const capsule = doc.createElement('div')
    capsule.className = 'selection-copy'
    capsule.hidden = true
    const button = doc.createElement('button')
    button.type = 'button'
    button.className = 'selection-copy-btn'
    paintCapsule(capsule, button, Model.IDLE, '复制选中文本')
    capsule.append(button)
    doc.body.append(capsule)

    let pendingText = ''
    let timer = null
    let frame = null
    let fallback = null
    let copying = false

    const cancelScheduled = () => {
      if (frame !== null) globalThis.cancelAnimationFrame(frame)
      frame = null
      if (fallback !== null) globalThis.clearTimeout(fallback)
      fallback = null
    }

    const hide = () => {
      clearTimeout(timer)
      cancelScheduled()
      pendingText = ''
      capsule.hidden = true
      paintCapsule(capsule, button, Model.IDLE, '复制选中文本')
    }

    /** The live selection, but only when it sits inside the transcript. */
    const current = () => {
      const selection = win.getSelection()
      if (selection === null || selection.rangeCount === 0 || selection.isCollapsed) return null
      const range = selection.getRangeAt(0)
      if (!log.contains(range.commonAncestorContainer)) return null
      const accepted = Model.acceptText(selection.toString())
      if (!accepted.ok) return null
      const anchor = Model.anchorOf(range.getClientRects())
      return anchor === null ? null : { text: accepted.text, anchor }
    }

    const show = () => {
      frame = null
      if (fallback !== null) {
        globalThis.clearTimeout(fallback)
        fallback = null
      }
      if (copying) return
      const found = current()
      if (found === null) {
        hide()
        return
      }
      pendingText = found.text
      paintCapsule(capsule, button, Model.IDLE, '复制选中文本')
      capsule.hidden = false
      const size = capsule.getBoundingClientRect()
      const spot = Model.place(found.anchor, { width: size.width, height: size.height }, { width: win.innerWidth, height: win.innerHeight })
      capsule.style.left = `${spot.left}px`
      capsule.style.top = `${spot.top}px`
    }

    const schedule = () => {
      if (frame !== null || fallback !== null) return
      frame = globalThis.requestAnimationFrame(show)
      // 窗口被遮挡时 rAF 会被暂停（打包版尤其明显）；定时器兜底，保证选中后胶囊仍会出现。
      fallback = globalThis.setTimeout(show, 80)
    }

    const onPointerUp = event => {
      if (capsule.contains(event.target)) return
      schedule()
    }
    const onKeyUp = event => {
      if (event.key !== 'Shift' && event.shiftKey !== true) return
      schedule()
    }
    const onSelectionChange = () => {
      const selection = win.getSelection()
      if (selection === null || selection.rangeCount === 0 || selection.isCollapsed) hide()
    }
    const onPointerDown = event => {
      if (!capsule.contains(event.target)) hide()
    }
    const onKeyDown = event => {
      // Escape dismisses the capsule before it reaches the shell, where the same
      // key stops a running turn: the transient popup owns the key while it shows.
      if (event.key !== 'Escape' || capsule.hidden) return
      event.preventDefault()
      event.stopPropagation()
      hide()
    }

    const copy = async () => {
      if (copying || capsule.dataset.state !== Model.IDLE || pendingText === '') return
      copying = true
      const ok = await attempt(write, pendingText)
      copying = false
      paintCapsule(capsule, button, Model.nextPhase(Model.IDLE, 'accept', ok), '复制选中文本')
      clearTimeout(timer)
      timer = globalThis.setTimeout(hide, Model.FEEDBACK_MS)
    }

    // Keep the selection alive under the press, then copy on click.
    capsule.addEventListener('mousedown', event => event.preventDefault())
    button.addEventListener('click', copy)
    doc.addEventListener('pointerup', onPointerUp)
    doc.addEventListener('keyup', onKeyUp)
    doc.addEventListener('selectionchange', onSelectionChange)
    doc.addEventListener('pointerdown', onPointerDown)
    doc.addEventListener('keydown', onKeyDown, true)
    log.addEventListener('scroll', hide, true)
    win.addEventListener('resize', hide)
    win.addEventListener('scroll', hide, true)

    return {
      destroy() {
        hide()
        capsule.remove()
        doc.removeEventListener('pointerup', onPointerUp)
        doc.removeEventListener('keyup', onKeyUp)
        doc.removeEventListener('selectionchange', onSelectionChange)
        doc.removeEventListener('pointerdown', onPointerDown)
        doc.removeEventListener('keydown', onKeyDown, true)
        log.removeEventListener('scroll', hide, true)
        win.removeEventListener('resize', hide)
        win.removeEventListener('scroll', hide, true)
      }
    }
  }

  /**
   * Wire both copy entries to one transcript.
   * @param options.log - transcript container (`#chat-log`).
   * @param options.write - `(text) => Promise<boolean>` clipboard writer.
   * @returns `{ destroy }` releasing every listener and timer.
   */
  function mount({ log, write }) {
    if (log === null || log === undefined) throw new Error('copy-ui 需要对话容器')
    if (typeof write !== 'function') throw new Error('copy-ui 需要 write(text) 剪贴板写入器')
    const rows = mountAnswerRows(log, write)
    const capsule = mountSelectionCapsule(log, write)
    return {
      destroy() {
        rows.destroy()
        capsule.destroy()
      }
    }
  }

  return { mount }
})
