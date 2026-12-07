// 设置弹窗分页模型：分页清单、未知页回退、上下键循环。
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'

const require = createRequire(import.meta.url)
const Nav = require('../../desktop/renderer/settings-nav.cjs')

describe('设置分页', () => {
  it('顺序固定：通用在最前，权限在最后', () => {
    assert.deepEqual(Nav.SECTIONS.map(section => section.id), ['general', 'plugins', 'models', 'balance', 'account', 'web', 'subagents', 'permission'])
    assert.equal(Nav.SECTIONS[0].label, '通用')
  })

  it('默认页是通用', () => {
    assert.equal(Nav.DEFAULT_SECTION, 'general')
    assert.equal(Nav.resolve(undefined), 'general')
    assert.equal(Nav.resolve('nope'), 'general')
  })

  it('合法 id 原样返回，模型页、余额页、子 Agent 页和权限页都能直达', () => {
    assert.equal(Nav.resolve('models'), 'models')
    assert.equal(Nav.resolve('plugins'), 'plugins')
    assert.equal(Nav.resolve('balance'), 'balance')
    assert.equal(Nav.resolve('subagents'), 'subagents')
    assert.equal(Nav.resolve('permission'), 'permission')
  })

  it('上下键在两端循环', () => {
    assert.equal(Nav.step('general', 1), 'plugins')
    assert.equal(Nav.step('permission', 1), 'general')
    assert.equal(Nav.step('general', -1), 'permission')
    assert.equal(Nav.step('balance', -1), 'models')
  })

  it('当前页无效时从通用起步', () => {
    assert.equal(Nav.step('bogus', 1), 'plugins')
  })
})
