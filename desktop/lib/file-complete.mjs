/**
 * Workspace-scoped `@` file completion for the desktop IPC layer.
 *
 * Only direct children are listed; absolute paths, `..` escapes and symlinks that
 * resolve outside the authorized workspace are rejected. Hidden entries are
 * omitted unless the fragment itself starts with a dot.
 */
import { readdir, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import { assertCompletionQuery } from './contracts.mjs'

const EMPTY = Object.freeze({ ok: true, items: [] })

export async function completeFiles(workspace, rawQuery) {
  const { dirPart, prefix } = parseQuery(assertCompletionQuery(rawQuery ?? ''))
  if (isAbsolute(dirPart)) return EMPTY
  const target = await withinWorkspace(workspace, dirPart)
  if (target === null) return EMPTY
  let entries
  try {
    entries = await readdir(target, { withFileTypes: true })
  } catch {
    return EMPTY
  }
  return { ok: true, items: listItems(entries, dirPart, prefix) }
}

function parseQuery(query) {
  const normalized = query.replace(/\\/gu, '/')
  const slash = normalized.lastIndexOf('/')
  return {
    dirPart: slash < 0 ? '' : normalized.slice(0, slash + 1),
    prefix: slash < 0 ? normalized : normalized.slice(slash + 1),
  }
}

/** Resolve a directory fragment and prove both its lexical and real path stay inside. */
async function withinWorkspace(workspace, dirPart) {
  const target = resolve(workspace, dirPart === '' ? '.' : dirPart)
  if (!isWithin(workspace, target)) return null
  try {
    const realWorkspace = await realpath(workspace)
    const realTarget = await realpath(target)
    return isWithin(realWorkspace, realTarget) ? realTarget : null
  } catch {
    return null
  }
}

function listItems(entries, dirPart, prefix) {
  const lower = prefix.toLowerCase()
  const allowHidden = prefix.startsWith('.')
  return entries
    .filter(entry => (allowHidden || !entry.name.startsWith('.')) && entry.name.toLowerCase().startsWith(lower))
    .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
    .slice(0, 30)
    .map(entry => ({
      path: `${dirPart}${entry.name}${entry.isDirectory() ? '/' : ''}`,
      directory: entry.isDirectory()
    }))
}

function isWithin(root, candidate) {
  const rel = relative(root, candidate)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}
