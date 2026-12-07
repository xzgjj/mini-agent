/**
 * 回合输出尾部的 DOM：状态 · 步数/用量 · 时间 · 复制。
 *
 * 只消费 `TurnTail.view()` 的纯结果；剪贴板由宿主注入 `write(text)`，
 * 因此这里不 import Electron、不读全局 state，也能在普通页面里单测。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.TurnTailUI = factory()
})(globalThis, function () {
  'use strict'

  const COPY_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5" y="5" width="8" height="8" rx="1.6"></rect><path d="M11 5V4.2A1.2 1.2 0 0 0 9.8 3H4.2A1.2 1.2 0 0 0 3 4.2v5.6A1.2 1.2 0 0 0 4.2 11H5"></path></svg>'
  const CHECK_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="m3.5 8.5 3 3 6-7"></path></svg>'

  function span(className, role) {
    const node = document.createElement('span')
    node.className = className
    if (role !== undefined) node.dataset.role = role
    return node
  }

  /**
   * 建一行尾部。
   * @param options.write - `(text) => Promise<boolean>`，成功才换成对勾。
   * @returns `{ element, update(view), destroy() }`
   */
  function create(options = {}) {
    const write = typeof options.write === 'function' ? options.write : async () => false
    const element = document.createElement('div')
    element.className = 'turn-tail'
    element.hidden = true

    const state = span('turn-tail-state')
    const dot = span('turn-tail-dot')
    const status = document.createElement('span')
    state.append(dot, status)

    const meta = span('turn-tail-meta')
    const clock = span('turn-tail-clock')
    const spacer = span('turn-tail-spacer')

    const copy = document.createElement('button')
    copy.type = 'button'
    copy.className = 'turn-tail-copy'
    copy.title = '复制回答'
    copy.setAttribute('aria-label', '复制回答')
    copy.innerHTML = COPY_ICON

    element.append(state, spacer, meta, clock, copy)

    let timer = null
    let text = ''
    let copied = false

    function resetCopy() {
      if (timer !== null) clearTimeout(timer)
      timer = null
      copied = false
      copy.classList.remove('is-copied')
      copy.innerHTML = COPY_ICON
      copy.setAttribute('aria-label', '复制回答')
    }

    async function onCopy() {
      if (copied || text === '') return
      const ok = await write(text).catch(() => false)
      if (!ok || copied) return
      copied = true
      copy.classList.add('is-copied')
      copy.innerHTML = CHECK_ICON
      copy.setAttribute('aria-label', '已复制')
      timer = setTimeout(resetCopy, 1200)
    }

    copy.addEventListener('click', () => { void onCopy() })

    function update(view) {
      const next = view !== null && typeof view === 'object' ? view : { visible: false }
      element.hidden = next.visible !== true
      if (next.visible !== true) return
      element.dataset.status = String(next.status ?? 'done')
      if (status.textContent !== next.statusText) status.textContent = String(next.statusText ?? '')
      const nextMeta = String(next.metaText ?? '')
      meta.hidden = nextMeta === ''
      if (meta.textContent !== nextMeta) meta.textContent = nextMeta
      const nextClock = String(next.clockText ?? '')
      clock.hidden = nextClock === ''
      if (clock.textContent !== nextClock) clock.textContent = nextClock
      const nextText = String(next.copyText ?? '')
      if (nextText !== text) resetCopy()
      text = nextText
      copy.hidden = text === ''    }

    function destroy() {
      if (timer !== null) clearTimeout(timer)
      timer = null
    }

    return { element, update, destroy }
  }

  return { create }
})
