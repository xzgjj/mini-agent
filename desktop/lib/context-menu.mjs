/**
 * 右键菜单模板（纯数据，不依赖 Electron）。
 *
 * 主进程把 `webContents` 的 `context-menu` 参数交给这里，再交给 `Menu.buildFromTemplate`。
 * 只给「输入中」和「有选中文本」两种情形出菜单：聊天正文右键不会弹出无意义的项。
 * 角色（role）由 Electron 执行，粘贴因此落在当前焦点控件上，不需要读剪贴板。
 */

/** 可编辑区域的完整菜单；顺序与系统惯例一致。 */
const EDIT_ITEMS = [
  { id: 'undo', role: 'undo', label: '撤销', flag: 'canUndo' },
  { id: 'redo', role: 'redo', label: '重做', flag: 'canRedo' },
  { type: 'separator' },
  { id: 'cut', role: 'cut', label: '剪切', flag: 'canCut' },
  { id: 'copy', role: 'copy', label: '复制', flag: 'canCopy' },
  { id: 'paste', role: 'paste', label: '粘贴', flag: 'canPaste' },
  { type: 'separator' },
  { id: 'selectAll', role: 'selectAll', label: '全选', flag: 'canSelectAll' }
]

/** 只读区域的菜单：只保留能作用于选中文本的项。 */
const SELECTION_ITEMS = [
  { id: 'copy', role: 'copy', label: '复制', flag: 'canCopy' },
  { type: 'separator' },
  { id: 'selectAll', role: 'selectAll', label: '全选', flag: 'canSelectAll' }
]

function item(entry, params, hasSelection) {
  if (entry.type === 'separator') return { type: 'separator' }
  const flags = params.editFlags ?? {}
  const declared = flags[entry.flag]
  // Electron 会给全量 editFlags；手写参数（测试、旧版本）缺项时按「选区存在即可复制」兜底。
  const fallback = entry.flag === 'canCopy' ? hasSelection : true
  return { id: entry.id, role: entry.role, label: entry.label, enabled: declared === undefined ? fallback : declared === true }
}

/**
 * @param {{
 *   isEditable?: boolean,
 *   selectionText?: string,
 *   editFlags?: Record<string, boolean>
 * }} params
 * @returns {Array<{ id?: string, role?: string, label?: string, enabled?: boolean, type?: string }>}
 */
export function contextMenuTemplate(params = {}) {
  const editable = params.isEditable === true
  const hasSelection = typeof params.selectionText === 'string' && params.selectionText.trim() !== ''
  if (!editable && !hasSelection) return []
  const source = editable ? EDIT_ITEMS : SELECTION_ITEMS
  return source.map(entry => item(entry, params, hasSelection))
}
