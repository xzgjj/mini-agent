// 关窗/退出：× 收进托盘，托盘退出才真关；没有托盘时不能让窗口消失。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { closeAction, TRAY_MENU, trayAction } from '../../desktop/lib/window-lifecycle.mjs'

test('点 × 只收起窗口（托盘可用且不是真退出）', () => {
  assert.equal(closeAction({ quitting: false, trayReady: true }), 'hide')
})

test('托盘发起退出时放行关窗', () => {
  assert.equal(closeAction({ quitting: true, trayReady: true }), 'close')
})

test('没有托盘就老实退出，不把窗口藏到找不回', () => {
  assert.equal(closeAction({ quitting: false, trayReady: false }), 'close')
})

test('托盘菜单只有显示与退出，动作映射固定', () => {
  const ids = TRAY_MENU.filter(item => item.id !== undefined).map(item => item.id)
  assert.deepEqual(ids, ['show', 'quit'])
  assert.equal(trayAction('show'), 'show')
  assert.equal(trayAction('quit'), 'quit')
  assert.equal(trayAction('unknown'), null)
})
