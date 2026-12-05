/**
 * Pure model for the desktop copy affordances.
 *
 * Two entries share it: the per-answer copy button (aligned with DSH
 * `MessageIconActions`) and the floating copy capsule that follows a text
 * selection. Nodes, events and the clipboard bridge stay in `copy-ui.cjs`, so
 * text admission, selection anchoring, placement and the feedback machine are
 * testable in plain node.
 *
 * Loaded as a classic script (`window.CopyModel`) and required by unit tests.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.CopyModel = factory()
})(globalThis, function () {
  'use strict'

  /** Mirrors `assertClipboardText` in desktop/lib/contracts.mjs. */
  const MAX_COPY_CHARS = 200000
  /** Gap between the selection and the capsule. */
  const POPUP_GAP = 8
  /** Smallest distance the capsule keeps from any viewport edge. */
  const VIEWPORT_MARGIN = 8
  /** How long "已复制" stays before the capsule hides (DSH uses 1s). */
  const FEEDBACK_MS = 1000

  const IDLE = 'idle'
  const COPIED = 'copied'
  const FAILED = 'failed'

  const LABELS = Object.freeze({ idle: '复制', copied: '已复制', failed: '复制失败' })

  /**
   * Decide what may be copied. Surrounding whitespace from a selection drag is
   * dropped; inner line breaks are preserved exactly as the reader sees them.
   * @param value - candidate text from a message body or a selection.
   * @returns `{ ok, text, reason }`; `text` is empty whenever `ok` is false.
   */
  function acceptText(value) {
    if (typeof value !== 'string') return { ok: false, text: '', reason: 'type' }
    const text = value.replace(/\r\n/g, '\n').trim()
    if (text === '') return { ok: false, text: '', reason: 'empty' }
    if (text.length > MAX_COPY_CHARS) return { ok: false, text: '', reason: 'too-long' }
    return { ok: true, text, reason: null }
  }

  /**
   * An answer is copyable once its text exists and the streaming caret is gone:
   * copying half a reply would silently paste a truncated answer.
   * @param message - `{ text, streaming }` read from the rendered bubble.
   */
  function answerCopyable(message) {
    if (message === null || message === undefined || message.streaming === true) return false
    return acceptText(message.text ?? '').ok
  }

  /**
   * The capsule hugs the end of the selection, so a multi-line drag anchors on
   * its last visible line instead of the union box (which can span the pane).
   * @param rects - `Range.getClientRects()` or any rect array.
   * @returns `{ left, right, top, bottom }` of the last painted rect, else null.
   */
  function anchorOf(rects) {
    if (rects === null || rects === undefined) return null
    let anchor = null
    for (const rect of rects) {
      if (rect === null || rect === undefined) continue
      const width = Number(rect.width)
      const height = Number(rect.height)
      if (!(width > 0) || !(height > 0)) continue
      anchor = {
        left: Number(rect.left),
        right: Number(rect.right),
        top: Number(rect.top),
        bottom: Number(rect.bottom)
      }
    }
    return anchor
  }

  /**
   * Place the capsule above the anchor when there is room, below otherwise, and
   * keep it inside the viewport either way.
   * @param anchor - rect from `anchorOf`.
   * @param size - capsule `{ width, height }` measured after it became visible.
   * @param viewport - `{ width, height }` of the window.
   * @returns `{ left, top, placement }` in viewport pixels.
   */
  function place(anchor, size, viewport) {
    const width = Math.max(0, Number(size.width) || 0)
    const height = Math.max(0, Number(size.height) || 0)
    const viewWidth = Math.max(0, Number(viewport.width) || 0)
    const viewHeight = Math.max(0, Number(viewport.height) || 0)
    const placement = anchor.top - POPUP_GAP >= VIEWPORT_MARGIN ? 'above' : 'below'
    const preferredTop = placement === 'above' ? anchor.top - POPUP_GAP - height : anchor.bottom + POPUP_GAP
    const top = clamp(preferredTop, VIEWPORT_MARGIN, viewHeight - height - VIEWPORT_MARGIN)
    const centered = (anchor.left + anchor.right) / 2 - width / 2
    const left = clamp(centered, VIEWPORT_MARGIN, viewWidth - width - VIEWPORT_MARGIN)
    return { left: Math.round(left), top: Math.round(top), placement }
  }

  /** Keep a value inside `[min, max]`; degenerate viewports collapse to `min`. */
  function clamp(value, min, max) {
    const ceiling = Math.max(min, max)
    return Math.min(Math.max(value, min), ceiling)
  }

  /**
   * Feedback machine shared by both entries: a click is honoured only from
   * idle, and any settle/dismiss returns to idle.
   * @param phase - current phase (`idle` | `copied` | `failed`).
   * @param event - `accept` (clipboard answered) | `settle` | `reset`.
   * @param ok - clipboard verdict for `accept`.
   */
  function nextPhase(phase, event, ok) {
    if (event === 'settle' || event === 'reset') return IDLE
    if (event !== 'accept' || phase !== IDLE) return phase
    return ok === true ? COPIED : FAILED
  }

  /** Visible label for a phase. */
  function labelOf(phase) {
    return LABELS[phase] ?? LABELS[IDLE]
  }

  return {
    MAX_COPY_CHARS,
    POPUP_GAP,
    VIEWPORT_MARGIN,
    FEEDBACK_MS,
    IDLE,
    COPIED,
    FAILED,
    acceptText,
    answerCopyable,
    anchorOf,
    place,
    nextPhase,
    labelOf
  }
})
