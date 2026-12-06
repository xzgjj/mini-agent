/**
 * 对话区滚动策略（纯函数）。
 *
 * 规则只有一条：**跟着用户走，不跟内容走**。
 * - 用户停在底部 → 新内容继续贴底；
 * - 用户往上翻去读历史 → 不再打扰，位置保持不动；
 * - 用户自己发消息、回答结束、切换会话 → 强制回到底部（此时「对齐最后一条」就是底部）。
 *
 * 之前的实现每帧用渲染前的 `scrollHeight` 判断一次，新消息还没进 DOM，于是被判定为
 * 「没在底部」，随后把视图拉回上一轮。
 *
 * 沙箱渲染层以经典脚本加载（`window.ScrollPolicy`），单测直接 require。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.ScrollPolicy = factory()
})(globalThis, function () {
  'use strict'

  /** 距离底部多少像素内仍算「贴底」。 */
  const BOTTOM_BAND_PX = 24

  /**
   * 用户滚动后是否仍应贴底。
   * @param {{ scrollHeight: number, scrollTop: number, clientHeight: number }} box
   * @param {number} band
   */
  function stickAfterScroll(box, band = BOTTOM_BAND_PX) {
    const distance = Number(box.scrollHeight) - Number(box.scrollTop) - Number(box.clientHeight)
    return distance <= band
  }

  /**
   * 这一帧是否要把滚动条钉到底部。
   * @param {'frame' | 'send' | 'turn-end' | 'open'} reason
   * @param {boolean} stick 用户当前是否贴底
   */
  function shouldPin(reason, stick) {
    if (reason === 'send' || reason === 'turn-end' || reason === 'open') return true
    return stick === true
  }

  return { BOTTOM_BAND_PX, stickAfterScroll, shouldPin }
})
