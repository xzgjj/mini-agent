/**
 * Workspace authorisation. The renderer can only spawn inside an approved root;
 * `..` and symlink escapes are resolved with realpath before the comparison.
 */
import { realpath, stat } from 'node:fs/promises'
import { relative, resolve, sep } from 'node:path'

/** True when `candidate` is exactly `root` or one of its descendants. */
export function isInside(root, candidate) {
  const base = resolve(root)
  const target = resolve(candidate)
  if (base === target) return true
  const rel = relative(base, target)
  return rel !== '' && !rel.startsWith('..') && !rel.startsWith(`..${sep}`) && !rel.includes(`..${sep}`)
}

/** Resolve a directory and prove it is inside one of the allowed roots. */
export async function authorizeDirectory(candidate, roots) {
  if (typeof candidate !== 'string' || candidate.trim() === '') throw new TypeError('workspace is required')
  const resolved = resolve(candidate)
  const info = await stat(resolved).catch(() => null)
  if (info === null || !info.isDirectory()) throw new TypeError(`workspace is not a directory: ${candidate}`)
  const real = await realpath(resolved)
  const allowed = await Promise.all(roots.map(async root => {
    const rootInfo = await stat(root).catch(() => null)
    return rootInfo?.isDirectory() === true ? realpath(root) : root
  }))
  if (!allowed.some(root => isInside(root, real))) throw new TypeError(`workspace is outside allowed roots: ${candidate}`)
  return real
}
