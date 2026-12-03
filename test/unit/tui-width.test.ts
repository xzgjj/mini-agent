// 终端宽度：CJK 双宽、组合符零宽、截断与换行。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { charWidth, displayWidth, tailFit, truncate, wrap } from '../../src/tui/width.ts'

test('CJK 与 emoji 占两格，组合符不占格', () => {
  assert.equal(charWidth('中'.codePointAt(0)!), 2)
  assert.equal(charWidth('a'.codePointAt(0)!), 1)
  assert.equal(charWidth('😀'.codePointAt(0)!), 2)
  assert.equal(charWidth('\u0301'.codePointAt(0)!), 0)
  assert.equal(displayWidth('a中😀'), 5)
})

test('ANSI 序列不参与宽度', () => {
  assert.equal(displayWidth('\u001B[31mred\u001B[0m'), 3)
})

test('truncate 不超预算并带省略号', () => {
  assert.equal(truncate('abcdef', 3), 'ab…')
  assert.equal(displayWidth(truncate('中文中文', 5)), 5)
  assert.equal(truncate('short', 10), 'short')
})

test('wrap 按显示宽度断行，保留显式换行', () => {
  assert.deepEqual(wrap('中中中', 4), ['中中', '中'])
  assert.deepEqual(wrap('a\nb', 10), ['a', 'b'])
  assert.deepEqual(wrap('abc', 2), ['ab', 'c'])
})

test('tailFit 取最后一行', () => {
  assert.equal(tailFit('aa\nbb', 5), 'bb')
})
