/**
 * 设置弹窗的分页模型：分页清单、当前页解析、键盘上下切换。
 *
 * 对齐 DSH `SettingsRoot`：居中弹窗 + 左侧分节导航 + 每次只显示一页。
 * 这里只管「哪一页」，不碰 DOM、不读配置。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.SettingsNav = factory()
})(globalThis, function () {
  'use strict'

  /** 分页顺序就是导航顺序（通用在最前，权限在最后）。 */
  const SECTIONS = [
    { id: 'general', label: '通用' },
    { id: 'plugins', label: '插件' },
    { id: 'models', label: '模型' },
    { id: 'balance', label: '余额' },
    { id: 'account', label: '登录' },
    { id: 'web', label: '联网' },
    { id: 'subagents', label: '子 Agent' },
    { id: 'permission', label: '权限' }
  ]

  const DEFAULT_SECTION = 'general'

  /** 未知 id 一律落到默认页，避免打开空白弹窗。 */
  function resolve(id) {
    return SECTIONS.some(section => section.id === id) ? id : DEFAULT_SECTION
  }

  /** 上下键在导航里循环，Home/End 直达两端。 */
  function step(current, delta) {
    const index = SECTIONS.findIndex(section => section.id === resolve(current))
    const count = SECTIONS.length
    const next = ((index + Number(delta)) % count + count) % count
    return SECTIONS[next].id
  }

  return { SECTIONS, DEFAULT_SECTION, resolve, step }
})
