/**
 * 更新视图模型：侧栏按钮只负责「有新版本」提示；设置页「通用」负责
 * 手动检查、状态文案与打开发布页的动作。主进程已完成网络与版本裁决。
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

  function checkedAtText(state) {
    const at = Number(state?.checkedAt)
    if (!Number.isFinite(at) || at <= 0) return ''
    const date = new Date(at)
    const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
    const today = new Date()
    const sameDay = date.getFullYear() === today.getFullYear()
      && date.getMonth() === today.getMonth()
      && date.getDate() === today.getDate()
    return sameDay ? `上次检查 ${time}` : `上次检查 ${String(date.getMonth() + 1)}-${String(date.getDate())} ${time}`
  }

  /**
   * 设置「通用」里的更新行。没有更新也给出明确结论，而不是让按钮消失。
   * @param state - 主进程状态；`null` 表示还没检查过。
   * @param currentVersion - 当前版本，用于「已是最新」文案。
   * @returns `{ status, hint, action, actionLabel, disabled }`
   */
  function settingsView(state, currentVersion = '') {
    const phase = state?.phase
    const current = String(currentVersion || '').trim()
    const suffix = current === '' ? '' : `（当前 ${current}）`
    if (phase === 'checking') {
      return {
        status: '正在检查更新…',
        hint: '正在请求远端最新 release。',
        action: 'check',
        actionLabel: '检查中',
        disabled: true
      }
    }
    if (phase === 'available' && usable(state)) {
      return {
        status: `发现新版本 ${state.version}`,
        hint: [checkedAtText(state), `当前 ${current || '未知'}`, '打开发布页下载安装包。'].filter(Boolean).join(' · '),
        action: 'open',
        actionLabel: '打开发布页',
        disabled: false
      }
    }
    if (phase === 'current') {
      return {
        status: `已是最新版本${suffix}`,
        hint: [checkedAtText(state), '远端没有更高的正式版本。'].filter(Boolean).join(' · '),
        action: 'check',
        actionLabel: '重新检查',
        disabled: false
      }
    }
    if (phase === 'error') {
      return {
        status: '检查更新失败',
        hint: '网络或远端 release 暂不可用；稍后重试，不会影响当前使用。',
        action: 'check',
        actionLabel: '重试',
        disabled: false
      }
    }
    return {
      status: '尚未检查',
      hint: '启动时会自动检查一次；也可以现在手动检查。',
      action: 'check',
      actionLabel: '检查更新',
      disabled: false
    }
  }

  return { view, settingsView }
})
