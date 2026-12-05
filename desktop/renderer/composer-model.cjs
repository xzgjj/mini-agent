/**
 * 输入区纯模型：高度夹取与主按钮状态。
 *
 * 卡片高度由 textarea 决定（DSH `InputBar` 的同一思路：内容长高、到顶滚动），
 * 这里只给两条边界和「发送 ↔ 停止」的唯一主按钮状态，DOM 与 IPC 都不碰。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.ComposerModel = factory()
})(globalThis, function () {
  'use strict'

  /** 空输入时的卡片高度：约三行正文，填满窗口底部留白。 */
  const MIN_HEIGHT = 104
  /** 到顶之后内部滚动，不再顶掉对话区。 */
  const MAX_HEIGHT = 260

  /**
   * 内容高度 → 实际高度。
   * @param contentHeight - `textarea.scrollHeight`（可能为 0 或 NaN）。
   * @returns 夹在 [MIN_HEIGHT, MAX_HEIGHT] 之间的整数像素。
   */
  function clampHeight(contentHeight) {
    const height = Number(contentHeight)
    if (!Number.isFinite(height) || height <= 0) return MIN_HEIGHT
    return Math.round(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, height)))
  }

  /**
   * 一轮是否在进行：决定唯一主按钮的身份。
   * @param busy - 回合进行中。
   * @returns `{ primary, sendHidden, stopHidden, label, hint }`
   */
  function submitState(busy) {
    const running = busy === true
    return {
      primary: running ? 'stop' : 'send',
      sendHidden: running,
      stopHidden: !running,
      label: running ? '停止' : '发送',
      hint: running ? '生成中 · Esc 停止' : 'Shift+Enter 换行 · Esc 停止'
    }
  }

  /** 发出去之后草稿必须清空，但纯空白不当作有效输入。 */
  function hasPrompt(text) {
    return typeof text === 'string' && text.trim() !== ''
  }

  return { MIN_HEIGHT, MAX_HEIGHT, clampHeight, submitState, hasPrompt }
})
