/**
 * 侧栏更新按钮的纯视图模型。
 *
 * 主进程已经把「有没有更新」裁决完；这里只决定显示不显示、文案与提示，
 * 不解析版本、不碰 URL、不发请求。非 available 一律隐藏。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.UpdateModel = factory()
})(globalThis, function () {
  'use strict'

  function usable(state) {
    return state !== null
      && typeof state === 'object'
      && state.phase === 'available'
      && typeof state.version === 'string'
      && state.version !== ''
      && typeof state.url === 'string'
      && state.url.startsWith('https://')
  }

  /**
   * @param state - 主进程 `app.update` 返回的展示状态。
   * @returns `{ visible, label, tooltip }`
   */
  function view(state) {
    if (!usable(state)) return { visible: false, label: '', tooltip: '' }
    return {
      visible: true,
      label: `更新 ${state.version}`,
      tooltip: `发现新版本 ${state.version}，点击打开发布页`
    }
  }

  return { view }
})
