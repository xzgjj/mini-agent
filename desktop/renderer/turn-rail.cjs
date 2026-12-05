/**
 * Pure geometry and view-model for the desktop turn rail.
 *
 * Loaded as a classic script in the sandboxed renderer (`window.TurnRail`) and
 * required by unit tests. No DOM, no Electron, no timers: the rail's pitch,
 * preview budgets and read-line arithmetic are testable in isolation, while
 * `turn-rail-ui.cjs` owns nodes and events.
 *
 * Ported from DSH `dsh-session-turn-outline` + `dsh-client-ui-chat` with the
 * paging half removed: this renderer always holds the whole session, so every
 * mark is loaded and a jump is a plain scroll.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.TurnRail = factory()
})(globalThis, function () {
  'use strict'

  /** Prompt card shows one line; 50 characters is its ASCII worst case. */
  const PROMPT_LIMIT = 50
  /** Response card shows three lines; 120 characters is its ASCII worst case. */
  const RESPONSE_LIMIT = 120
  /** Distance between neighbouring marks, in pixels. */
  const PITCH_PX = 10
  /** Space above the first mark and below the last one, per end. */
  const INSET_PX = 6
  /** Fade band reserved at a scrollable end. */
  const FADE_PX = 24
  /** How many extra marks stay mounted beyond the viewport. */
  const OVERSCAN = 3

  const EMPTY_ITEMS = Object.freeze([])

  /** Collapse whitespace and cap at `limit` with a trailing ellipsis when clipped. */
  function previewText(value, limit) {
    const text = String(value ?? '').replace(/\s+/gu, ' ').trim()
    if (text.length > limit - 1) return `${text.slice(0, limit - 1).trimEnd()}…`
    return text
  }

  /**
   * Map renderer messages to ascending rail items.
   * A user row opens a Turn; later assistant text in that Turn is its preview.
   * @param {readonly {role?: string, text?: string}[] | null} messages
   * @returns {readonly {turn: number, prompt: string, response: string}[]}
   */
  function itemsFromMessages(messages) {
    const rows = Array.isArray(messages) ? messages : []
    const items = []
    let open = null
    for (const message of rows) {
      if (message === null || typeof message !== 'object') continue
      if (message.role === 'user') {
        open = {
          turn: items.length + 1,
          prompt: previewText(message.text, PROMPT_LIMIT),
          response: ''
        }
        items.push(open)
        continue
      }
      if (open === null || message.role !== 'assistant') continue
      const text = String(message.text ?? '')
      if (text.trim() !== '') open.response = previewText(text, RESPONSE_LIMIT)
    }
    return items.length === 0 ? EMPTY_ITEMS : items
  }

  /** Field-wise comparison so an unchanged rail keeps its array identity. */
  function sameItems(left, right) {
    if (left === right) return true
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    for (let index = 0; index < left.length; index += 1) {
      const a = left[index]
      const b = right[index]
      if (a.turn !== b.turn || a.prompt !== b.prompt || a.response !== b.response) return false
    }
    return true
  }

  /**
   * Turn crossing the reading line: the last anchor at or above it.
   * @param {readonly {turn: number, top: number}[]} anchors ascending by top
   * @param {number} readingLine offset from the transcript top
   * @returns {number | null}
   */
  function activeTurnAt(anchors, readingLine) {
    if (!Array.isArray(anchors) || anchors.length === 0) return null
    let low = 0
    let high = anchors.length - 1
    let found = 0
    while (low <= high) {
      const middle = (low + high) >> 1
      if (anchors[middle].top <= readingLine) {
        found = middle
        low = middle + 1
      } else {
        high = middle - 1
      }
    }
    return anchors[found].turn
  }

  /** Inclusive index window of marks to mount for a given scroll position. */
  function visibleRange(count, scrollTop, height, overscan = OVERSCAN) {
    if (count <= 0 || height <= 0) return { start: 0, end: -1 }
    const first = Math.floor((scrollTop - INSET_PX) / PITCH_PX)
    const last = Math.ceil((scrollTop + height - INSET_PX) / PITCH_PX) - 1
    return {
      start: Math.max(0, first - overscan),
      end: Math.min(count - 1, last + overscan)
    }
  }

  /** Scroll offset that centers one mark, clamped to the rail's own range. */
  function railScrollTarget(index, scrollTop, height, count) {
    if (height <= 0 || count <= 0) return null
    const total = count * PITCH_PX + INSET_PX * 2
    const center = INSET_PX + index * PITCH_PX + PITCH_PX / 2
    return Math.max(0, Math.min(Math.max(0, total - height), center - height / 2))
  }

  /** Which gradient masks the rail needs at the current offset. */
  function fadeEdges(scrollTop, height, count) {
    const total = count * PITCH_PX + INSET_PX * 2
    return {
      top: scrollTop > 1,
      bottom: scrollTop < total - height - 1
    }
  }

  /** Top of one mark inside the rail's content box. */
  function markTop(index) {
    return INSET_PX + index * PITCH_PX
  }

  return {
    PITCH_PX,
    INSET_PX,
    FADE_PX,
    OVERSCAN,
    EMPTY_ITEMS,
    previewText,
    itemsFromMessages,
    sameItems,
    activeTurnAt,
    visibleRange,
    railScrollTarget,
    fadeEdges,
    markTop
  }
})
