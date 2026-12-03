// 按键解码：方向键、控制键、回车/换行、粘贴界符。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { decodeKeys } from '../../src/tui/keys.ts'

test('普通文本与回车', () => {
  assert.deepEqual(decodeKeys('hi\r'), [{ type: 'text', text: 'h' }, { type: 'text', text: 'i' }, { type: 'enter' }])
})

test('方向键与 Home/End/Delete', () => {
  assert.deepEqual(decodeKeys('\u001B[A\u001B[B\u001B[C\u001B[D'), [
    { type: 'up' }, { type: 'down' }, { type: 'right' }, { type: 'left' },
  ])
  assert.deepEqual(decodeKeys('\u001B[H\u001B[F\u001B[3~'), [{ type: 'home' }, { type: 'end' }, { type: 'delete' }])
})

test('控制键映射', () => {
  assert.deepEqual(decodeKeys('\u0003\u0004\u000C\u0015\u0017'), [
    { type: 'ctrl-c' }, { type: 'ctrl-d' }, { type: 'ctrl-l' }, { type: 'ctrl-u' }, { type: 'ctrl-w' },
  ])
})

test('Ctrl+J 是换行，不是提交', () => {
  assert.deepEqual(decodeKeys('\n'), [{ type: 'newline' }])
})

test('Shift+Tab 与 Home/End 的 VT 变体；Tab 单独识别', () => {
  assert.deepEqual(decodeKeys('\u001B[Z'), [{ type: 'shift-tab' }])
  assert.deepEqual(decodeKeys('\t'), [{ type: 'tab' }])
  assert.deepEqual(decodeKeys('\u001B[1~\u001B[4~'), [{ type: 'home' }, { type: 'end' }])
})

test('Bracketed paste 整体成为一个 paste 键', () => {
  assert.deepEqual(decodeKeys('a\u001B[200~x\ny\u001B[201~'), [
    { type: 'text', text: 'a' },
    { type: 'paste', text: 'x\ny' },
  ])
})

test('未知 CSI 被丢弃而不是泄漏成文本', () => {
  assert.deepEqual(decodeKeys('\u001B[9;9Z'), [])
})
