/**
 * 折叠组件（fold）的唯一实现：过程卡、资源视图长文、设置分组共用。
 *
 * 只接管「状态 + aria + hidden」三件事，节点由调用方创建；因此 `<li>` 过程行
 * 和 `<div>` 资源块都能用，不引入包装层，也不改各自布局。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.FoldCommon = factory()
})(globalThis, function () {
  'use strict'

  /**
   * @param {{ head: HTMLElement, body: HTMLElement, open?: boolean, anchor?: 'top'|'bottom', onChange?: (open: boolean) => void }} options
   */
  function bindFold(options) {
    const head = options.head
    const body = options.body
    let open = options.open === true

    function apply(next) {
      open = next
      body.hidden = !open
      head.setAttribute('aria-expanded', String(open))
      if (typeof options.onChange === 'function') options.onChange(open)
    }

    // 头部自己可能是按钮；只在点击非交互子节点时翻转，避免和内部按钮抢事件。
    head.addEventListener('click', event => {
      const target = event.target
      if (target !== null && typeof target.closest === 'function' && target.closest('[data-no-fold]') !== null) return
      apply(!open)
    })
    apply(open)

    return {
      get isOpen() {
        return open
      },
      setOpen(next) {
        apply(next)
      },
      toggle() {
        apply(!open)
      },
      /** 锚点保持：头部的屏幕位置在折叠/展开时不动。 */
      anchor() {
        if (options.anchor !== 'top') return
        const top = head.getBoundingClientRect().top
        const after = head.getBoundingClientRect().top
        if (after !== top && typeof head.scrollIntoView === 'function') head.scrollIntoView({ block: 'nearest' })
      }
    }
  }

  return { bindFold }
})
