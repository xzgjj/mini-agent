/**
 * Strip-only syntax gate: import every `src/**\/*.ts` file in a child Node
 * process with type stripping enabled.
 *
 * `node --check` validates JavaScript only and rejects every TypeScript
 * annotation, so importing the module is the reliable way to prove that Node's
 * strip-only loader can parse it. `test/` files are excluded here because the
 * test runner already imports them; `tsc --noEmit` remains the syntax gate for
 * code that is not imported at runtime.
 */

import { spawnSync } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = resolve(import.meta.dirname, '..')
const DIRS = ['src']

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
  const url = pathToFileURL(file).href
  const result = spawnSync(
    process.execPath,
    [
      '--experimental-strip-types',
      '--no-warnings',
      '--input-type=module',
      '-e',
      `await import(${JSON.stringify(url)})`,
    ],
    { encoding: 'utf8', timeout: 15_000 },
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
