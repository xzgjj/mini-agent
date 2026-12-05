/**
 * Workspace path guard shared by filesystem tools.
 *
 * Kept in its own module so `read_image` can reuse the exact same rule without
 * importing the whole tool dispatcher (which imports `read_image`).
 */
import { isAbsolute, relative, resolve } from 'node:path'

import { RuntimeError } from './errors.ts'

/** Resolve a workspace-relative path and refuse anything outside the allowed roots. */
export function resolveInside(cwd: string, path: string, readRoots: readonly string[] = []): string {
  const absolute = isAbsolute(path) ? resolve(path) : resolve(cwd, path)
  for (const root of [cwd, ...readRoots]) {
    const rel = relative(root, absolute)
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) return absolute
  }
  throw new RuntimeError('PERMISSION', `path escapes workspace: ${path}`)
}
