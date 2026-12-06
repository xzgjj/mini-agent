// 对话滚动：只有发送/回答结束/切会话强制贴底，其余帧尊重用户的阅读位置。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const ScrollPolicy = require('../../desktop/renderer/scroll-policy.cjs')

const box = (scrollTop, scrollHeight = 1_000, clientHeight = 300) => ({ scrollTop, scrollHeight, clientHeight })

test('贴底判定：24px 带内算贴底，超出即视为在读历史', () => {
  assert.equal(ScrollPolicy.stickAfterScroll(box(700)), true)
  assert.equal(ScrollPolicy.stickAfterScroll(box(676)), true)
  assert.equal(ScrollPolicy.stickAfterScroll(box(600)), false)
})

test('内容还没铺满一屏时也算贴底', () => {
  assert.equal(ScrollPolicy.stickAfterScroll({ scrollHeight: 200, scrollTop: 0, clientHeight: 300 }), true)
})

test('渲染帧沿用用户意图：上翻时不被新内容拽走', () => {
  assert.equal(ScrollPolicy.shouldPin('frame', false), false)
  assert.equal(ScrollPolicy.shouldPin('frame', true), true)
})

test('发送、回答结束、切会话强制落底，即使之前在上翻', () => {
  for (const reason of ['send', 'turn-end', 'open']) {
    assert.equal(ScrollPolicy.shouldPin(reason, false), true, reason)
  }
})
