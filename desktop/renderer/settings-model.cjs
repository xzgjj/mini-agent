/**
 * 设置·模型页的纯逻辑：可切换模型清单、可删除性、二次确认状态。
 *
 * 规则（对齐 DSH 的「只列出可用的模型」）：
 *   - 切换下拉只列「已配置凭据」的提供商的模型；缺 key 的整组不出现。
 *   - 内置提供商不可删除，自定义提供商删除要连点两次确认。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.SettingsModel = factory()
})(globalThis, function () {
  'use strict'

  /** 删除确认保持时长：3 秒内不点第二次就自动收回。 */
  const CONFIRM_MS = 3000

  /** 提供商的 model 项 → 下拉选项（仅已配置的提供商）。 */
  function switchableModels(providers, current) {
    const list = Array.isArray(providers) ? providers : []
    const models = list
      .filter(provider => provider !== null && typeof provider === 'object' && provider.configured === true)
      .flatMap(provider => (Array.isArray(provider.models) ? provider.models : []).map(item => ({
        value: `${provider.id}/${item.id}`,
        label: `${provider.label} / ${item.label}${item.current === true ? '（当前）' : ''}`
      })))
    const preferred = current !== null && typeof current === 'object' && typeof current.model === 'string'
      ? `${current.provider}/${current.model}`
      : ''
    return { models, selected: models.some(item => item.value === preferred) ? preferred : (models[0]?.value ?? '') }
  }

  /** 内置提供商不可删除；自定义的才可以。 */
  function removable(provider) {
    return provider !== null && typeof provider === 'object' && provider.custom === true
  }

  /** 点第一下进入确认，点同一个再点一下才是真删；点别的就换目标。 */
  function nextConfirm(state, id) {
    const armed = state !== null && typeof state === 'object' ? state : { id: '', at: 0 }
    const now = Date.now()
    if (armed.id === id && now - armed.at < CONFIRM_MS) return { id: '', at: 0, confirmed: true }
    return { id, at: now, confirmed: false }
  }

  return { CONFIRM_MS, switchableModels, removable, nextConfirm }
})
