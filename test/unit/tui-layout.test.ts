// 布局层：多行输入框、光标几何、流式行数与菜单替换输入行。
// 这组用例对应 2026-12 "输入看不见 / 画面错位" 的回归面。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { clearSequence, frameText, inputBox, layoutLive } from '../../src/tui/render.ts'
import { displayWidth } from '../../src/tui/width.ts'

const status = { model: 'deepseek-chat', permission: 'manual', tokens: 0, session: 'abcd1234', cwd: 'D:/x/y', busy: false }

test('输入框按显示宽度折行（CJK 双宽）', () => {
  const input = '中文中文中文中文' // 8 个字 = 16 cells
  const box = inputBox(input, input.length, 6)
  assert.equal(box.lines.length, 3)
  for (const line of box.lines) assert.ok(displayWidth(line) <= 6)
  assert.equal(box.row, 2)
  assert.equal(box.column, 4)
})

test('光标落在软换行边界时归属下一行', () => {
  const box = inputBox('abcdefg', 6, 6)
  assert.equal(box.row, 1)
  assert.equal(box.column, 0)
})

test('整行填满时光标另起一行，避免列号越过终端宽度', () => {
  const box = inputBox('abcdef', 6, 6)
  assert.deepEqual(box.lines, ['abcdef', ''])
  assert.equal(box.row, 1)
  assert.equal(box.column, 0)
})

test('显式换行产生独立行，光标位置正确', () => {
  const box = inputBox('a\nbc', 4, 10)
  assert.deepEqual(box.lines, ['a', 'bc'])
  assert.equal(box.row, 1)
  assert.equal(box.column, 2)
})

test('超出可视行数时窗口滚动，光标留在最后一行', () => {
  const box = inputBox('x'.repeat(20), 20, 6, 2)
  assert.equal(box.lines.length, 2)
  assert.equal(box.row, 1)
  assert.equal(box.column, 2)
})

test('布局把光标算在输入行内（状态栏+分隔线之后）', () => {
  const layout = layoutLive({ status, streaming: '', input: '你好', cursor: 2, overlay: null, hint: 'hint' }, 40, 24)
  assert.deepEqual(layout.cursor, { row: 2, column: 3 + 4 })
  const inputLine = layout.lines[2]!
  assert.match(inputLine, /›/)
  assert.match(inputLine, /你好/)
})

test('流式预览的行数与光标行号一致', () => {
  const streaming = Array.from({ length: 20 }, (_, i) => `line-${String(i)}`).join('\n')
  const layout = layoutLive({ status, streaming, input: 'x', cursor: 1, overlay: null, hint: 'hint' }, 40, 24)
  assert.equal(layout.lines.length, 1 + 8 + 1 + 1 + 1)
  assert.equal(layout.cursor?.row, 1 + 8 + 1)
})

test('菜单替换输入行并隐藏光标', () => {
  const layout = layoutLive({
    status,
    streaming: '',
    input: 'ignored',
    cursor: 3,
    overlay: null,
    hint: '↑↓ 选择',
    menu: { title: '模型', items: ['a', 'b', 'c'], index: 1 },
  }, 40, 24)
  assert.equal(layout.cursor, null)
  assert.ok(layout.lines.some(line => line.includes('↑↓ 选择')))
  assert.ok(layout.lines.some(line => line.includes(' b')))
})

test('帧文本只用 CRLF（裸 LF 会让下一行沿用上一行末列）', () => {
  const text = frameText(['status', 'input'])
  assert.equal(text, 'status\r\ninput')
  assert.ok(!/\n/.test(text.replaceAll('\r\n', '')))
})

test('清理序列先下移回底部再上移整帧（避免每次重绘整体错一行）', () => {
  assert.equal(clearSequence(0, 0), '')
  assert.equal(clearSequence(4, 0), '\u001B[3A\r\u001B[J')
  const withCursor = clearSequence(4, 1)
  assert.equal(withCursor, '\u001B[1B\r\u001B[3A\r\u001B[J')
  assert.ok(withCursor.indexOf('\u001B[1B') < withCursor.indexOf('\u001B[3A'))
})

test('所有行不超过终端宽度', () => {
  const layout = layoutLive({ status, streaming: '', input: 'x'.repeat(200), cursor: 200, overlay: null, hint: 'hint' }, 40, 24)
  for (const line of layout.lines) assert.ok(displayWidth(line) <= 40, `width ${String(displayWidth(line))}`)
})
