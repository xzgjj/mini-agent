/**
 * Pure workspace grouping for the sidebar. Loaded before app.js in the
 * renderer, and imported directly by unit tests; no DOM, no storage.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.WorkspaceState = factory()
})(typeof globalThis === 'undefined' ? this : globalThis, function () {
  const UNGROUPED = '__ungrouped'

  function pathKey(value) {
    const text = String(value ?? '').replaceAll('\\', '/').replace(/\/+$/, '')
    return text === '' ? '' : text.toLowerCase()
  }

  function samePath(left, right) {
    return pathKey(left) !== '' && pathKey(left) === pathKey(right)
  }

  function byTime(a, b) {
    return String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? ''))
  }

  /**
   * Workspace groups always render in registry order; empty groups stay.
   * Sessions whose cwd is no longer registered land in one Ungrouped group.
   */
  function groupSessions(sessions, workspaces, currentPath) {
    const groups = workspaces.map(workspace => ({
      id: workspace.id,
      path: workspace.path,
      title: workspace.title,
      exists: workspace.exists !== false,
      current: samePath(workspace.path, currentPath),
      ungrouped: false,
      sessions: []
    }))
    const byPath = new Map(groups.map(group => [pathKey(group.path), group]))
    const loose = []
    for (const session of Array.isArray(sessions) ? sessions : []) {
      const group = byPath.get(pathKey(session.cwd))
      if (group === undefined) loose.push(session)
      else group.sessions.push(session)
    }
    for (const group of groups) group.sessions.sort(byTime)
    const currentUnregistered = !groups.some(group => group.current)
    if (loose.length > 0 || currentUnregistered) {
      groups.push({
        id: UNGROUPED,
        path: '',
        title: currentUnregistered ? '当前工作区（未登记）' : '未分组',
        exists: true,
        current: currentUnregistered,
        ungrouped: true,
        sessions: loose.sort(byTime)
      })
    }
    return groups
  }

  function duplicateTitle(workspaces, title, exceptId) {
    const wanted = String(title ?? '').trim().toLowerCase()
    if (wanted === '') return false
    return (Array.isArray(workspaces) ? workspaces : [])
      .some(item => item.id !== exceptId && String(item.title ?? '').trim().toLowerCase() === wanted)
  }

  function shortPath(value, max) {
    const text = String(value ?? '')
    const limit = Number.isInteger(max) ? max : 34
    return text.length > limit ? `…${text.slice(-(limit - 1))}` : text
  }

  return { UNGROUPED, pathKey, samePath, groupSessions, duplicateTitle, shortPath }
})
