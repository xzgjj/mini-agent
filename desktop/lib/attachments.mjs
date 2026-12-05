/**
 * 附件唯一落点：校验文件、读取文本内容。
 *
 * 渲染层只能递路径进来，所有 `fs` 都收在 main 进程。上限与类型表跟渲染层
 * 共用 `renderer/attachment-model.cjs`（同一份来源，避免两边数字漂移），
 * 主进程再用 `stat` 复核真实大小 —— 渲染层被改坏也进不来。
 * 错误一律走返回值 `{ ok, error }`，不把异常穿过 IPC。
 */
import { readFile, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename } from 'node:path'

const require = createRequire(import.meta.url)
const model = require('../renderer/attachment-model.cjs')

export const LIMITS = model.LIMITS
export const extensionOf = model.extensionOf
export const kindOf = model.kindOf

/** 一条路径 → 附件描述或拒绝原因。 */
export async function inspectFile(path) {
  const name = basename(String(path ?? ''))
  const kind = kindOf(name)
  if (kind === 'other') return { ok: false, name, error: { code: 'TYPE', message: '不支持这种类型' } }
  let info
  try {
    info = await stat(path)
  } catch {
    return { ok: false, name, error: { code: 'MISSING', message: '文件读不到（可能已被移走）' } }
  }
  if (!info.isFile()) return { ok: false, name, error: { code: 'TYPE', message: '只接受文件，不接受文件夹' } }
  const size = info.size
  if (kind === 'image' && size > LIMITS.maxImageBytes) {
    return { ok: false, name, error: { code: 'TOO_LARGE', message: '单张图片超过 5 MB' } }
  }
  if (kind === 'text' && size > LIMITS.maxTextBytes) {
    return { ok: false, name, error: { code: 'TOO_LARGE', message: '文本超过 256 KB' } }
  }
  return { ok: true, item: { path: String(path), name, size, kind, mime: model.mimeOf(name) } }
}

/** 一批路径 → `{ accepted, rejected }`，数量与总量在这里收口。 */
export async function acceptFiles(paths) {
  const accepted = []
  const rejected = []
  let imageBytes = 0
  for (const path of Array.isArray(paths) ? paths : []) {
    if (accepted.length >= LIMITS.maxFiles) {
      rejected.push({ name: basename(String(path)), reason: `最多 ${String(LIMITS.maxFiles)} 个附件` })
      continue
    }
    const result = await inspectFile(path)
    if (!result.ok) {
      rejected.push({ name: result.name, reason: result.error.message })
      continue
    }
    if (result.item.kind === 'image') {
      if (imageBytes + result.item.size > LIMITS.maxImageTotalBytes) {
        rejected.push({ name: result.item.name, reason: '图片总量超过 100 MB' })
        continue
      }
      imageBytes += result.item.size
    }
    accepted.push(result.item)
  }
  return { ok: true, accepted, rejected }
}

/**
 * 读文本附件内容（只给文本类；图片直接拒）。
 * @returns `{ ok, text }` 或 `{ ok: false, error }`
 */
export async function readAttachmentText(path) {
  const name = basename(String(path ?? ''))
  if (kindOf(name) !== 'text') return { ok: false, error: { code: 'TYPE', message: '只有文本附件需要读取内容' } }
  try {
    const info = await stat(path)
    if (info.size > LIMITS.maxTextBytes) return { ok: false, error: { code: 'TOO_LARGE', message: '文本超过 256 KB' } }
    const text = await readFile(path, 'utf8')
    return { ok: true, text }
  } catch {
    return { ok: false, error: { code: 'MISSING', message: '文件读不到（可能已被移走）' } }
  }
}
