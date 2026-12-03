// 渲染层：状态栏宽度、输入窗口横向滚动、覆盖层、条目格式。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { baseName, formatEntry, inputWindow, renderLive, renderStatus } from '../../src/tui/render.ts'
import { displayWidth } from '../../src/tui/width.ts'

const status = { model: 'deepseek-chat', permission: 'ask', tokens: 12, session: 'abcd1234', cwd: 'D:/x/y', busy: false }

test('状态栏不超宽且包含模型/权限/token', () => {
  const line = renderStatus(status, 60)
  assert.ok(displayWidth(line) <= 60)
  assert.match(line, /deepseek-chat/)
  assert.match(line, /ask/)
  assert.match(line, /12 tok/)
})

test('输入窗口保证光标可见（CJK 双宽）', () => {
  const input = '中文中文中文'
  const window = inputWindow(input, input.length, 6)
  assert.ok(displayWidth(window.text) <= 6)
  assert.ok(window.column <= 6)
})

test('覆盖层替换输入行，hint 仍在', () => {
  const lines = renderLive({ status, streaming: '', input: 'x', cursor: 1, overlay: '允许 write? [y/N]', hint: 'hint' }, 40, 24)
  assert.ok(lines.some(line => line.includes('允许 write')))
  assert.ok(lines.some(line => line.includes('hint')))
})

test('流式预览只保留最后几行', () => {
  const streaming = Array.from({ length: 20 }, (_, i) => `line-${String(i)}`).join('\n')
  const lines = renderLive({ status, streaming, input: '', cursor: 0, overlay: null, hint: 'hint' }, 40, 24)
  assert.ok(lines.length <= 23)
  assert.ok(lines.some(line => line.includes('line-19')))
})

test('条目格式：用户/助手/工具前缀', () => {
  assert.match(formatEntry({ role: 'user', text: 'hi' }, 40)[0]!, /hi/)
  assert.match(formatEntry({ role: 'assistant', text: 'yo' }, 40)[0]!, /⏺.*yo/)
  assert.match(formatEntry({ role: 'tool', text: 'read a' }, 40)[0]!, /read a/)
})

test('baseName 兼容 Windows 与 POSIX', () => {
  assert.equal(baseName('D:\\a\\b'), 'b')
  assert.equal(baseName('/a/b/'), 'b')
})
