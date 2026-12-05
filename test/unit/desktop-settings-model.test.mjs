// 设置·模型页纯逻辑：可切换模型过滤、可删除性、二次确认。
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'

const require = createRequire(import.meta.url)
const Model = require('../../desktop/renderer/settings-model.cjs')

const providers = [
  {
    id: 'deepseek',
    label: 'DeepSeek',
    configured: true,
    custom: false,
    models: [{ id: 'v4', label: 'V4', current: true }, { id: 'v4-pro', label: 'V4 Pro' }]
  },
  {
    id: 'openai',
    label: 'OpenAI',
    configured: false,
    custom: false,
    models: [{ id: 'gpt-4o', label: 'GPT-4o' }]
  },
  {
    id: 'moonshot',
    label: 'Moonshot',
    configured: true,
    custom: true,
    models: [{ id: 'kimi', label: 'Kimi' }]
  }
]

describe('切换下拉', () => {
  it('只列已配置凭据的提供商的模型', () => {
    const result = Model.switchableModels(providers, { provider: 'deepseek', model: 'v4' })
    assert.deepEqual(result.models.map(item => item.value), ['deepseek/v4', 'deepseek/v4-pro', 'moonshot/kimi'])
    assert.equal(result.selected, 'deepseek/v4')
  })

  it('当前模型不在可切换集合里时退回第一个', () => {
    const result = Model.switchableModels(providers, { provider: 'openai', model: 'gpt-4o' })
    assert.equal(result.selected, 'deepseek/v4')
  })

  it('一个都没配置时返回空清单与空选中', () => {
    const result = Model.switchableModels([providers[1]], { provider: 'openai', model: 'gpt-4o' })
    assert.deepEqual(result.models, [])
    assert.equal(result.selected, '')
  })

  it('脏数据不炸', () => {
    assert.deepEqual(Model.switchableModels(null, null).models, [])
    assert.deepEqual(Model.switchableModels([null, { id: 'x', configured: true }], null).models, [])
  })
  it('被移除的提供商即使是自定义也不出现在切换清单', () => {
    const disabled = [...providers, { id: 'zai', label: 'Z.AI', configured: true, custom: false, disabled: true, models: [{ id: 'glm-4.6', label: 'GLM' }] }]
    const result = Model.switchableModels(disabled, { provider: 'deepseek', model: 'v4' })
    assert.ok(result.models.every(item => !item.value.startsWith('zai/')))
  })
})

describe('删除', () => {
  it('只有置顶 deepseek 与已移除的行不可删，其它内置和自定义都可删', () => {
    assert.equal(Model.removable(providers[0]), false)
    assert.equal(Model.removable(providers[1]), true)
    assert.equal(Model.removable(providers[2]), true)
    assert.equal(Model.removable({ id: 'zai', custom: false, disabled: true }), false)
    assert.equal(Model.removable(null), false)
  })

  it('第一次点只进入确认，同一个再点一次才删', () => {
    const armed = Model.nextConfirm({ id: '', at: 0 }, 'moonshot')
    assert.equal(armed.confirmed, false)
    assert.equal(armed.id, 'moonshot')
    const confirmed = Model.nextConfirm(armed, 'moonshot')
    assert.equal(confirmed.confirmed, true)
    assert.equal(confirmed.id, '')
  })

  it('换成另一个目标不会误删', () => {
    const armed = Model.nextConfirm({ id: '', at: 0 }, 'moonshot')
    const other = Model.nextConfirm(armed, 'other')
    assert.equal(other.confirmed, false)
    assert.equal(other.id, 'other')
  })

  it('超过确认窗口要重新点两次', () => {
    const stale = { id: 'moonshot', at: Date.now() - Model.CONFIRM_MS - 1 }
    assert.equal(Model.nextConfirm(stale, 'moonshot').confirmed, false)
  })
})
