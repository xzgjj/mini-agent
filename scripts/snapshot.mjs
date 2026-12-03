/**
 * 无 git 时的栈上回溯：把当前源码快照到 `.snapshots/<时间戳>/`。
 *
 * 用法：
 *   node scripts/snapshot.mjs save
 *   node scripts/snapshot.mjs list
 *   node scripts/snapshot.mjs restore <快照名> --yes
 *
 * `save` 只保留最近 5 份；`restore` 会覆盖 src/test/README/package.json，
 * 必须显式加 `--yes`，否则只打印将覆盖的文件。
 */

import { cp, mkdir, readdir, rm, stat, copyFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const STORE = join(ROOT, '.snapshots')
const KEEP = 5
const FILES = ['src', 'test', 'scripts', 'docs', 'README.md', 'package.json']

/** Copy the tracked source set into a timestamped folder. */
async function save() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const target = join(STORE, stamp)
  await mkdir(target, { recursive: true })
  for (const name of FILES) {
    const from = join(ROOT, name)
    const to = join(target, name)
    const info = await stat(from).catch(() => undefined)
    if (info === undefined) continue
    if (info.isDirectory()) await cp(from, to, { recursive: true })
    else await copyFile(from, to)
  }
  const entries = await readdir(STORE, { withFileTypes: true })
  const snapshots = entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
  while (snapshots.length > KEEP) {
    const oldest = snapshots.shift()
    if (oldest !== undefined) await rm(join(STORE, oldest), { recursive: true, force: true })
  }
  console.log(`snapshot saved: ${target}`)
  console.log(`kept ${Math.min(snapshots.length, KEEP)} snapshot(s)`)
}

/** List snapshots, newest last. */
async function list() {
  const entries = await readdir(STORE, { withFileTypes: true }).catch(() => [])
  const names = entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
  if (names.length === 0) {
    console.log('no snapshots yet; run: node scripts/snapshot.mjs save')
    return
  }
  for (const name of names) console.log(name)
}

/**
 * Restore one snapshot over the working tree.
 *
 * @param {string} name - snapshot folder name.
 * @param {boolean} confirmed - true only when `--yes` was passed.
 */
async function restore(name, confirmed) {
  if (name === undefined || name === '') {
    console.error('usage: node scripts/snapshot.mjs restore <snapshot> --yes')
    process.exitCode = 2
    return
  }
  const source = join(STORE, name)
  const info = await stat(source).catch(() => undefined)
  if (info === undefined || !info.isDirectory()) {
    console.error(`snapshot not found: ${name}`)
    process.exitCode = 2
    return
  }
  if (!confirmed) {
    console.log(`would overwrite from ${source}:`)
    for (const file of FILES) console.log(`  ${file}`)
    console.log('re-run with --yes to apply')
    return
  }
  for (const file of FILES) {
    const from = join(source, file)
    const to = join(ROOT, file)
    const found = await stat(from).catch(() => undefined)
    if (found === undefined) continue
    if (found.isDirectory()) await rm(to, { recursive: true, force: true }).catch(() => {})
    await cp(from, to, { recursive: true, force: true })
  }
  console.log(`restored from ${name}; run: npm test`)
}

const [command, name] = process.argv.slice(2)
const confirmed = process.argv.includes('--yes')
if (command === 'save') await save()
else if (command === 'list') await list()
else if (command === 'restore') await restore(name, confirmed)
else {
  console.error('usage: node scripts/snapshot.mjs save|list|restore <snapshot> [--yes]')
  process.exitCode = 2
}
