/**
 * 资源视图派发器：priority 降序 → detect 嗅探 → 扩展名 → exts 为空兜底。
 *
 * 纯函数，方便单测覆盖每条分支；容器只拿 `{viewer, why}` 的结果。
 */

/** 扩展名小写、去掉前导点；没有扩展名返回空串。 */
export function extensionOf(path) {
  const name = String(path ?? '').split(/[\\/]/).pop() ?? ''
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot === name.length - 1) return ''
  return name.slice(dot + 1).toLowerCase()
}

/**
 * 选一个 viewer。
 * @param {string} path
 * @param {Uint8Array | undefined} head 文件头（可空）；detect 自己决定用不用
 * @param {Array<Record<string, unknown>>} viewers 已按 priority 降序
 * @returns {{viewer: Record<string, unknown> | undefined, why: string}}
 */
export function matchViewer(path, head, viewers) {
  const list = Array.isArray(viewers) ? viewers : []
  const ext = extensionOf(path)
  return byDetect(path, head, list) ?? byExtension(ext, list) ?? fallback(list) ?? { viewer: undefined, why: 'no viewer' }
}

function byDetect(path, head, list) {
  for (const viewer of list) {
    if (typeof viewer?.detect === 'function' && viewer.detect(String(path), head) === true) {
      return { viewer, why: `detect:${String(viewer.id)}` }
    }
  }
  return null
}

function byExtension(ext, list) {
  if (ext === '') return null
  for (const viewer of list) {
    const exts = Array.isArray(viewer.exts) ? viewer.exts : []
    if (exts.includes(ext)) return { viewer, why: `exts:${ext}` }
  }
  return null
}

function fallback(list) {
  for (const viewer of list) {
    const exts = Array.isArray(viewer.exts) ? viewer.exts : []
    if (exts.length === 0 && typeof viewer.detect !== 'function') return { viewer, why: 'fallback' }
  }
  return null
}
