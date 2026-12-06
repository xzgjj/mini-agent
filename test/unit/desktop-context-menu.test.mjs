// 桌面右键菜单：输入框可粘贴，只读区域只给复制/全选，空白处不弹。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { contextMenuTemplate } from '../../desktop/lib/context-menu.mjs'

const ids = template => template.filter(item => item.id !== undefined).map(item => item.id)

test('输入框：包含撤销/剪切/复制/粘贴/全选，且粘贴默认可用', () => {
  const template = contextMenuTemplate({ isEditable: true })
  assert.deepEqual(ids(template), ['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll'])
  const paste = template.find(item => item.id === 'paste')
  assert.equal(paste.enabled, true)
  assert.equal(paste.role, 'paste')
})

test('输入框：editFlags 决定单项可用性（剪贴板为空时粘贴置灰）', () => {
  const template = contextMenuTemplate({
    isEditable: true,
    editFlags: { canUndo: false, canRedo: false, canCut: false, canCopy: false, canPaste: false, canSelectAll: true }
  })
  const byId = new Map(template.filter(item => item.id !== undefined).map(item => [item.id, item]))
  assert.equal(byId.get('paste').enabled, false)
  assert.equal(byId.get('selectAll').enabled, true)
})

test('只读区域：有选中文本才出菜单，且只有复制与全选', () => {
  assert.deepEqual(ids(contextMenuTemplate({ isEditable: false, selectionText: 'hello' })), ['copy', 'selectAll'])
  assert.deepEqual(contextMenuTemplate({ isEditable: false, selectionText: '   ' }), [])
  assert.deepEqual(contextMenuTemplate({}), [])
})

test('只读区域：canCopy 缺省时按「有选区即可复制」', () => {
  const copy = contextMenuTemplate({ selectionText: 'x' }).find(item => item.id === 'copy')
  assert.equal(copy.enabled, true)
  const denied = contextMenuTemplate({ selectionText: 'x', editFlags: { canCopy: false } }).find(item => item.id === 'copy')
  assert.equal(denied.enabled, false)
})
