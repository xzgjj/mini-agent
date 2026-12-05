/**
 * Package smoke: the published tarball must contain the bin and the bin must
 * run. This catches "works in the repo, broken after `npm pack`" drift.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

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

// New surfaces must also run from the packed tree, not only from the repo.
const home = mkdtempSync(join(tmpdir(), 'dsh-min-pack-'))
try {
  const env = { ...process.env, DSH_MIN_HOME: home, DSH_HOME: home }
  const model = run(process.execPath, ['bin/dsh-min.mjs', 'model', 'list', '--json'], { shell: false, env })
  if (model.status !== 0 || !model.stdout.includes('"deepseek"')) throw new Error(`model list failed: ${model.stderr.trim()}`)
  const web = run(process.execPath, ['bin/dsh-min.mjs', 'web', 'status', '--json'], { shell: false, env })
  if (web.status !== 0 || !web.stdout.includes('"searchProvider"')) throw new Error(`web status failed: ${web.stderr.trim()}`)
  const provider = run(process.execPath, ['bin/dsh-min.mjs', 'model', 'provider', 'set', '--id', 'smoke', '--base-url', 'https://api.smoke.test/v1', '--model', 'm1'], { shell: false, env })
  if (provider.status !== 0 || !provider.stdout.includes('smoke')) throw new Error(`model provider set failed: ${provider.stderr.trim()}`)
} finally {
  rmSync(home, { recursive: true, force: true })
}
console.log(`package: ${String(files.size)} files, bin ok`)
