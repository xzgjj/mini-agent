/**
 * Pure composer completion tokens shared by the desktop renderer and unit tests.
 *
 * `@` follows REA: the token must start at the beginning of a line/word; a quoted
 * `@"path with space"` stays one token. `/` only matches at the very start while
 * the line has no whitespace yet.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.Completion = factory()
})(globalThis, function () {
  'use strict'

  const SLASH_COMMANDS = Object.freeze([
    { name: '/help', args: '', description: '列出可用斜杠命令' },
    { name: '/new', args: '', description: '新建会话' },
    { name: '/model', args: '', description: '打开模型设置' },
    { name: '/permission', args: '', description: '打开权限设置' },
    { name: '/goal', args: '[objective|edit|pause|resume|clear]', description: '长期目标：查看、创建、暂停或恢复' },
    { name: '/compact', args: '[关注点]', description: '压缩上下文' },
    { name: '/trace', args: '', description: '切换工具轨迹视图' },
    { name: '/tools', args: '', description: '查看工具源与权限' },
    { name: '/exit', args: '', description: '关闭窗口' },
  ])

  function atToken(text, cursor) {
    if (typeof text !== 'string' || typeof cursor !== 'number') return null
    const end = Math.max(0, Math.min(cursor, text.length))
    const prefix = text.slice(0, end)
    const at = prefix.lastIndexOf('@')
    if (at < 0) return null
    if (at > 0 && !/\s/u.test(prefix[at - 1] ?? '')) return null
    const raw = prefix.slice(at + 1)
    if (raw.startsWith('"')) return { start: at, end, query: raw.slice(1).replace(/"$/u, ''), quoted: true }
    if (/\s/u.test(raw)) return null
    return { start: at, end, query: raw, quoted: false }
  }

  function slashToken(text, cursor) {
    if (typeof text !== 'string' || typeof cursor !== 'number') return null
    const prefix = text.slice(0, Math.max(0, Math.min(cursor, text.length)))
    if (!prefix.startsWith('/') || /\s/u.test(prefix)) return null
    return { start: 0, end: prefix.length, query: prefix, quoted: false }
  }

  function slashItems(query) {
    const normalized = String(query ?? '').toLowerCase()
    return SLASH_COMMANDS.filter(command => command.name.startsWith(normalized))
  }

  function applyFileToken(token, item) {
    const path = String(item?.path ?? '')
    const needsQuote = /\s/u.test(path)
    const text = needsQuote ? `@"${path}"` : `@${path}`
    return { text, cursor: text.length, keepOpen: item?.directory === true }
  }

  function applySlashToken(item) {
    const name = String(item?.name ?? '')
    return item?.args === '' ? `${name} ` : `${name} `
  }

  return { SLASH_COMMANDS, atToken, slashToken, slashItems, applyFileToken, applySlashToken }
})
