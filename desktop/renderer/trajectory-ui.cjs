/**
 * 轨迹表：轮分组 + 固定行高的记录行 + 搜索/折叠，点击行交给详情抽屉。
 *
 * 行高由 CSS 固定（记录 30px、组头 30px、分隔 9px），所以滚动位置和折叠状态
 * 都稳定；这里只管把 `TrajectoryModel.build()` 的行放进 DOM。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.TrajectoryUI = factory()
})(globalThis, function () {
  'use strict'

  const MAX_ROWS = 2000

  function el(doc, tag, className, text) {
    const node = doc.createElement(tag)
    if (className !== '') node.className = className
    if (text !== undefined) node.textContent = text
    return node
  }

  const COLUMNS = ['#', '类型', '摘要', '输入', '输出', '思考', '时长', '模型 / 工具']

  function create(options) {
    const doc = options.mount.ownerDocument
    const stats = options.Stats
    const mount = options.mount
    const collapsed = new Set()
    let lastView = null

    const header = () => {
      const head = el(doc, 'div', 'traj-head')
      for (const label of COLUMNS) head.append(el(doc, 'span', 'traj-cell', label))
      return head
    }

    function render(view) {
      lastView = view
      mount.replaceChildren(header())
      if (view === null || view.groups.length === 0) {
        mount.append(el(doc, 'div', 'traj-empty', view !== null && view.searching ? '没有匹配的记录。' : '这个对话还没有可显示的记录。'))
        return
      }
      const searching = view.searching === true
      let index = 0
      let shown = 0
      for (const group of view.groups) {
        const isCollapsed = searching ? false : collapsed.has(group.id)
        const groupRow = el(doc, 'div', 'traj-group')
        groupRow.setAttribute('role', 'row')
        const toggle = el(doc, 'button', 'traj-toggle')
        toggle.type = 'button'
        toggle.setAttribute('aria-expanded', String(!isCollapsed))
        toggle.textContent = isCollapsed ? '▸' : '▾'
        const title = el(doc, 'span', 'traj-group-title', group.title)
        const meta = el(doc, 'span', 'traj-group-meta', group.meta)
        groupRow.append(toggle, title, meta)
        groupRow.addEventListener('click', () => {
          if (collapsed.has(group.id)) collapsed.delete(group.id)
          else collapsed.add(group.id)
          render(lastView)
        })
        mount.append(groupRow)
        if (isCollapsed) continue
        for (const row of group.rows) {
          if (shown >= MAX_ROWS) break
          index += 1
          shown += 1
          mount.append(recordRow(row, index))
        }
        if (shown >= MAX_ROWS) break
      }
      if (shown >= MAX_ROWS) {
        mount.append(el(doc, 'div', 'traj-empty', `记录过多，只显示前 ${String(MAX_ROWS)} 行；用搜索缩小范围。`))
      }
    }

    function recordRow(row, index) {
      const node = el(doc, 'div', `traj-row is-${row.tone}`)
      node.tabIndex = 0
      node.dataset.id = row.id
      node.setAttribute('role', 'row')
      node.append(
        el(doc, 'span', 'traj-cell traj-index', String(index)),
        el(doc, 'span', 'traj-cell traj-kind', row.label),
        el(doc, 'span', 'traj-cell traj-summary', row.summary),
        el(doc, 'span', 'traj-cell traj-num', row.input === null ? '—' : stats.formatTokens(row.input)),
        el(doc, 'span', 'traj-cell traj-num', row.output === null ? '—' : stats.formatTokens(row.output)),
        el(doc, 'span', 'traj-cell traj-num', row.think === null ? '—' : stats.formatTokens(row.think)),
        el(doc, 'span', 'traj-cell traj-num', row.seconds === null ? '—' : stats.formatSeconds(row.seconds)),
        el(doc, 'span', 'traj-cell traj-actor', row.actor === '' ? '—' : row.actor)
      )
      node.title = row.summary
      const open = () => options.onSelect(row)
      node.addEventListener('click', open)
      node.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          open()
        }
      })
      return node
    }

    return {
      render,
      /** 全部折叠 / 展开；搜索态下由模型强制展开，这里只改记录。 */
      foldAll(shouldCollapse) {
        collapsed.clear()
        if (shouldCollapse && lastView !== null) {
          for (const group of lastView.groups) collapsed.add(group.id)
        }
        if (lastView !== null) render(lastView)
      },
      isCollapsed: id => collapsed.has(id),
      reset() {
        collapsed.clear()
        lastView = null
        mount.replaceChildren()
      }
    }
  }

  return { create, MAX_ROWS, COLUMNS }
})
