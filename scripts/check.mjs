/**
 * Syntax gate: `node --check` every TypeScript file with type stripping on.
 *
 * `--check` validates one file at a time, so this script walks `src/` and
 * `test/` and fails on the first file Node cannot parse.
 */

import { spawnSync } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const DIRS = ['src', 'test', 'scripts']

/** Collect every `.ts` file under the given directories. */
function collect(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) collect(path, out)
    else if (entry.name.endsWith('.ts')) out.push(path)
  }
  return out
}

const files = []
for (const dir of DIRS) {
  const path = join(ROOT, dir)
  if (statSync(path, { throwIfNoEntry: false })?.isDirectory() === true) collect(path, files)
 
}
files.sort()

let failed = 0
for (const file of files) {
  const result = spawnSync(
    process.execPath,
    ['--experimental-strip-types', '--check', file],
    { encoding: 'utf8' },
  )
  if (result.status !== 0) {
    failed += 1
    console.error(`✗ ${relative(ROOT, file)}`)
    console.error((result.stderr || result.stdout).trim())
  }
}

if (failed === 0) {
  console.log(`check ok: ${String(files.length)} file(s)`)
} else {
  console.error(`check failed: ${String(failed)} file(s)`)
  process.exitCode = 1
}
