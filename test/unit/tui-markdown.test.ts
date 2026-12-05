// 终端 Markdown：回答在 CLI 里也要能看出结构（标题、列表、代码块、表格）。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { formatMarkdown } from '../../src/tui/markdown.ts'
import { displayWidth, wrap } from '../../src/tui/width.ts'

const strip = (line: string): string => line.replace(/\u001B\[[0-9;]*m/g, '')

test('纯文本走 wrap 原路，行为不变', () => {
  const text = '一段没有标记的普通中文回答，长度足够触发折行。'
  assert.deepEqual(formatMarkdown(text, 12), wrap(text, 12))
})

test('词里的连字符与下划线不算标记，仍按纯文本折行', () => {
  const text = 'state-of-the-art 的 file_name 与 snake_case 都不该被当成 Markdown。'
  assert.deepEqual(formatMarkdown(text, 20), wrap(text, 20))
})

test('标题去掉井号并加粗', () => {
  const [line] = formatMarkdown('## 成都天气', 40)
  assert.equal(strip(line), '成都天气')
  assert.match(line, /^\u001B\[1m/)
})

test('列表换成小圆点，任务框换成勾选框', () => {
  const lines = formatMarkdown('- 白天 12℃\n- [x] 已核对\n1. 第一条', 40).map(strip)
  assert.equal(lines[0], '• 白天 12℃')
  assert.equal(lines[1], '☑ 已核对')
  assert.equal(lines[2], '1. 第一条')
})

test('代码块有语言条与竖线正文，正文不解析行内语法', () => {
  const lines = formatMarkdown('```python\nprint("**不是加粗**")\n```', 40).map(strip)
  assert.equal(lines[0].trim(), '┌ python')
  assert.match(lines[1], /│ print\("\*\*不是加粗\*\*"\)/)
  assert.equal(lines.at(-1)?.trim(), '└')
})

test('行内加粗与行内码上色，但不留标记', () => {
  const [line] = formatMarkdown('白天 **晴**，用 `pip` 装', 60)
  const plain = strip(line)
  assert.equal(plain, '白天 晴，用 pip 装')
  assert.match(line, /\u001B\[1m晴\u001B\[0m/)
  assert.match(line, /\u001B\[36mpip\u001B\[0m/)
})

test('表格拼成竖线，表头加粗，分隔行丢掉', () => {
  const lines = formatMarkdown('| 日期 | 天气 |\n| --- | --- |\n| 12/6 | 多云 |', 60)
  assert.equal(strip(lines[0]), '日期 │ 天气')
  assert.equal(strip(lines[1]), '12/6 │ 多云')
  assert.match(lines[0], /\u001B\[1m/)
  assert.equal(lines.some(line => strip(line).includes('---')), false)
})

test('折行按显示宽度算，CJK 记两列且不超宽', () => {
  const lines = formatMarkdown('**成都**今天白天晴，夜间多云转小雨，最高气温 21℃。', 16)
  for (const line of lines) assert.ok(displayWidth(strip(line)) <= 16, `超宽: ${strip(line)}`)
  assert.ok(lines.length > 1)
})

test('引用与分隔线各有各的形态', () => {
  const quoted = formatMarkdown('> 注意保暖', 20).map(strip)
  assert.equal(quoted[0], '│ 注意保暖')
  const ruled = formatMarkdown('---', 6).map(strip)
  assert.equal(ruled[0], '──────')
})
