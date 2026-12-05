// 输入区纯模型：高度夹取、主按钮身份、空草稿判定。
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'

const require = createRequire(import.meta.url)
const Composer = require('../../desktop/renderer/composer-model.cjs')

describe('输入区高度', () => {
  it('空内容落到最小高度，填满底部留白', () => {
    assert.equal(Composer.clampHeight(0), Composer.MIN_HEIGHT)
    assert.equal(Composer.clampHeight(Number.NaN), Composer.MIN_HEIGHT)
    assert.equal(Composer.clampHeight(38), Composer.MIN_HEIGHT)
  })

  it('多行内容按 scrollHeight 长高', () => {
    assert.equal(Composer.clampHeight(180), 180)
  })

  it('到顶之后夹住，改由内部滚动', () => {
    assert.equal(Composer.clampHeight(900), Composer.MAX_HEIGHT)
  })

  it('小数取整，避免亚像素抖动', () => {
    assert.equal(Composer.clampHeight(131.6), 132)
  })
})

describe('主按钮身份', () => {
  it('空闲时只有发送', () => {
    const state = Composer.submitState(false)
    assert.equal(state.primary, 'send')
    assert.equal(state.sendHidden, false)
    assert.equal(state.stopHidden, true)
    assert.equal(state.label, '发送')
  })

  it('生成中换成停止，且占同一个位置', () => {
    const state = Composer.submitState(true)
    assert.equal(state.primary, 'stop')
    assert.equal(state.sendHidden, true)
    assert.equal(state.stopHidden, false)
    assert.equal(state.label, '停止')
    assert.match(state.hint, /停止/)
  })

  it('非布尔值按空闲处理', () => {
    assert.equal(Composer.submitState(undefined).primary, 'send')
  })
})

describe('草稿判定', () => {
  it('纯空白不算有效输入', () => {
    assert.equal(Composer.hasPrompt('   \n\t '), false)
    assert.equal(Composer.hasPrompt(''), false)
    assert.equal(Composer.hasPrompt(null), false)
  })

  it('有字就算', () => {
    assert.equal(Composer.hasPrompt(' 你好 '), true)
  })
})
