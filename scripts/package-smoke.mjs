/**
 * Package smoke: the published tarball must contain the bin and the bin must
 * run. This catches "works in the repo, broken after `npm pack`" drift.
 */
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')

/** Run a command and return its exit status/output. */
function run(command, args, options = {}) {
  return spawnSync(command, args, { cwd: ROOT, encoding: 'utf8', ...options })
}

/** `npm pack --dry-run --json` prints one JSON array of file records. */
function packedFiles() {
  const result = run('npm', ['pack', '--dry-run', '--json', '--loglevel=error'], { shell: true })
  if (result.status !== 0) {
    console.error(result.stderr.trim())
    throw new Error('npm pack --dry-run failed')
  }
  const json = result.stdout.slice(result.stdout.indexOf('['))
  const records = JSON.parse(json)
  const files = new Set()
  for (const record of records) for (const file of record.files ?? []) files.add(file.path)
  return files
}

const files = packedFiles()
for (const required of ['bin/dsh-min.mjs', 'src/cli/main.ts', 'LICENSE']) {
  if (!files.has(required)) throw new Error(`packed tarball is missing ${required}`)
}

const help = run(process.execPath, ['bin/dsh-min.mjs', 'help'], { shell: false })
if (help.status !== 0 || !help.stdout.includes('dsh-min')) {
  throw new Error(`bin help failed: ${help.stderr.trim()}`)
}
console.log(`package: ${String(files.size)} files, bin ok`)
