/**
 * 窗口生命周期决策（纯函数，不依赖 Electron）。
 *
 * 与 DeepSeek Harness 桌面端一致：点标题栏 × 只是把窗口收进托盘，进程继续活着；
 * 真正退出走托盘菜单的「退出」。没有托盘时不能照搬这条规则——窗口藏起来用户就
 * 再也找不到它，所以退化为直接关窗退出。
 */

/** 托盘菜单：显示主窗口 / 退出。 */
export const TRAY_MENU = Object.freeze([
  { id: 'show', label: '显示 mini-agent' },
  { type: 'separator' },
  { id: 'quit', label: '退出' }
])

/**
 * 关窗按钮（或 `window-all-closed`）该做什么。
 *
 * @param {{ quitting: boolean, trayReady: boolean }} state
 * @returns {'hide' | 'close'}
 */
export function closeAction(state) {
  if (state.quitting) return 'close'
  return state.trayReady ? 'hide' : 'close'
}

/** 托盘菜单项对应的动作；未知 id 不做任何事。 */
export function trayAction(id) {
  if (id === 'show') return 'show'
  if (id === 'quit') return 'quit'
  return null
}
