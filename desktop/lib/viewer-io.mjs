/**
 * 资源视图读路径（主进程侧）。
 *
 * 三层校验一条都不能少：契约层拒绝绝对路径与 `..`；这里 realpath 后按
 * allowedRoots 做前缀匹配，符号链接逃逸因此无效；最后 stat 确认是文件。
 * 读文本有字节上限，图片只签发 data URL，不把字节交给渲染层解码。
 */
import { readFile, realpath, stat } from 'node:fs/promises'
import { extname, resolve } from 'node:path'

import { isInside } from './paths.mjs'

export const VIEWER_LIMITS = Object.freeze({ maxTextBytes: 2 * 1024 * 1024, maxImageBytes: 8 * 1024 * 1024 })

const IMAGE_MIME = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif'
})

/** Resolve a workspace-relative path and prove it is a real file under a root. */
export async function resolveViewerFile(workspace, roots, relativePath) {
  if (typeof relativePath !== 'string' || relativePath.trim() === '') throw new TypeError('viewer path is required')
  const candidate = resolve(workspace, relativePath)
  const real = await realpath(candidate).catch(() => null)
  if (real === null) throw new Error(`viewer file not found: ${relativePath}`)
  const allowed = await Promise.all((roots ?? [workspace]).map(async root => {
    const info = await stat(root).catch(() => null)
    return info?.isDirectory() === true ? realpath(root) : root
  }))
  if (!allowed.some(root => isInside(root, real))) throw new Error('viewer path is outside allowed roots')
  const info = await stat(real)
  if (!info.isFile()) throw new Error('viewer path is not a file')
  return { path: real, size: info.size }
}

/** Read one text file; binary detection is a NUL in the first 8 KiB. */
export async function readViewerText(workspace, roots, relativePath) {
  const file = await resolveViewerFile(workspace, roots, relativePath)
  if (file.size > VIEWER_LIMITS.maxTextBytes) {
    return { ok: false, error: { code: 'TOO_LARGE', message: '文件超过 2 MB，已改用分页只读' }, size: file.size }
  }
  const bytes = await readFile(file.path)
  if (bytes.subarray(0, 8 * 1024).includes(0)) return { ok: true, binary: true, size: file.size, text: '' }
  return { ok: true, binary: false, size: file.size, text: bytes.toString('utf8') }
}

/** Image bytes → data URL (a restricted URL stands in for a real signer). */
export async function viewerMediaDataUrl(workspace, roots, relativePath) {
  const mime = IMAGE_MIME[extname(relativePath).toLowerCase()]
  if (mime === undefined) throw new Error('viewer media channel only serves png/jpeg/webp/gif')
  const file = await resolveViewerFile(workspace, roots, relativePath)
  if (file.size > VIEWER_LIMITS.maxImageBytes) throw new Error('image exceeds 8 MB preview budget')
  const bytes = await readFile(file.path)
  return { ok: true, url: `data:${mime};base64,${bytes.toString('base64')}`, size: file.size }
}
