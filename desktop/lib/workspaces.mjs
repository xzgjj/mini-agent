/**
 * Desktop workspace registry: the sidebar's durable list of project folders.
 *
 * Deleting an entry is logical only. The folder, session logs, and model
 * credentials are never touched; sessions whose cwd loses its registration
 * simply fall into the Ungrouped bucket.
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'

const ID = /^[a-f0-9]{8}$/i
const VERSION = 1
const MAX_TITLE = 60

class WorkspaceError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'WorkspaceError'
    this.code = code
  }
}

/** Normalize a path for equality; Windows is case-insensitive. */
function pathKey(value) {
  const text = String(value ?? '').replaceAll('\\', '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? text.toLowerCase() : text
}

export function samePath(left, right) {
  return pathKey(left) !== '' && pathKey(left) === pathKey(right)
}

function titleFromPath(value) {
  const text = basename(String(value ?? '').replaceAll('\\', '/'))
  return text === '' ? '工作区' : text.slice(0, MAX_TITLE)
}

/** First free `name`, `name (2)`, ... ignoring `exceptId` for rename checks. */
export function nextTitle(workspaces, desired, exceptId = '') {
  const base = String(desired ?? '').trim().replaceAll(/\s+/g, ' ').slice(0, MAX_TITLE)
  if (base === '') throw new WorkspaceError('TITLE', 'workspace title is empty')
  const taken = new Set(
    workspaces
      .filter(item => item.id !== exceptId)
      .map(item => item.title.toLowerCase())
  )
  if (!taken.has(base.toLowerCase())) return base
  let index = 2
  while (taken.has(`${base} (${String(index)})`.toLowerCase())) index += 1
  return `${base} (${String(index)})`
}

function hasTitle(workspaces, title, exceptId = '') {
  const wanted = String(title ?? '').trim().toLowerCase()
  return wanted !== '' && workspaces.some(item => item.id !== exceptId && item.title.toLowerCase() === wanted)
}

/** Drop malformed rows and duplicate paths; keep registry order. */
function normalizeRow(row) {
  if (row === null || typeof row !== 'object') return null
  const id = String(row.id ?? '')
  const path = String(row.path ?? '')
  if (!ID.test(id) || path.trim() === '') return null
  return {
    id,
    path,
    title: String(row.title ?? '').trim().slice(0, MAX_TITLE) || titleFromPath(path),
    createdAt: validDate(row.createdAt)
  }
}

export function normalizeRegistry(raw) {
  const rows = Array.isArray(raw?.workspaces) ? raw.workspaces : []
  const seen = new Set()
  const workspaces = []
  for (const row of rows) {
    const item = normalizeRow(row)
    if (item === null || seen.has(pathKey(item.path))) continue
    seen.add(pathKey(item.path))
    workspaces.push(item)
  }
  return { version: VERSION, workspaces }
}

function validDate(value) {
  const date = new Date(String(value ?? ''))
  return Number.isNaN(date.getTime()) ? new Date(0).toISOString() : date.toISOString()
}

export class WorkspaceRegistry {
  constructor(filePath) {
    this.filePath = filePath
  }

  async list() {
    return (await this.#read()).workspaces
  }

  async find(id) {
    return (await this.list()).find(item => item.id === String(id ?? '')) ?? null
  }

  async findByPath(path) {
    return (await this.list()).find(item => samePath(item.path, path)) ?? null
  }

  /** Register `path` once; repeated calls are idempotent. */
  async ensure(path, title) {
    const existing = await this.findByPath(path)
    if (existing !== null) return existing
    const info = await stat(path).catch(() => null)
    if (info === null || !info.isDirectory()) throw new WorkspaceError('PATH', `workspace is not a directory: ${path}`)
    const data = await this.#read()
    const resolved = resolve(path)
    const item = {
      id: randomUUID().slice(0, 8),
      path: resolved,
      title: nextTitle(data.workspaces, title ?? titleFromPath(resolved)),
      createdAt: new Date().toISOString()
    }
    data.workspaces.unshift(item)
    await this.#write(data)
    return item
  }

  async rename(id, title) {
    const data = await this.#read()
    const target = data.workspaces.find(item => item.id === String(id ?? ''))
    if (target === undefined) throw new WorkspaceError('MISSING', `no workspace ${String(id)}`)
    const clean = String(title ?? '').trim().replaceAll(/\s+/g, ' ')
    if (clean === '' || clean.length > MAX_TITLE) throw new WorkspaceError('TITLE', 'workspace title must be 1-60 chars')
    if (hasTitle(data.workspaces, clean, target.id)) throw new WorkspaceError('DUPLICATE', `workspace title already exists: ${clean}`)
    target.title = clean
    await this.#write(data)
    return { ...target }
  }

  /** Remove the registration only; the folder and session logs stay put. */
  async remove(id) {
    const data = await this.#read()
    const before = data.workspaces.length
    data.workspaces = data.workspaces.filter(item => item.id !== String(id ?? ''))
    if (data.workspaces.length === before) return false
    await this.#write(data)
    return true
  }

  async #read() {
    let raw
    try {
      raw = JSON.parse(await readFile(this.filePath, 'utf8'))
    } catch {
      return { version: VERSION, workspaces: [] }
    }
    return normalizeRegistry(raw)
  }

  async #write(data) {
    await mkdir(dirname(this.filePath), { recursive: true })
    const temp = `${this.filePath}.${randomUUID().slice(0, 8)}.tmp`
    await writeFile(temp, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
    await rename(temp, this.filePath)
  }
}
