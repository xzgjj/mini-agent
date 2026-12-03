/**
 * Docs policy gate.
 *
 * Project rule: under `docs/` only `testing.md` and `CI.md` may be tracked.
 * Every other document is local-only and must be covered by `.gitignore`.
 * The gate cross-checks both directions so a new doc cannot silently enter
 * the repository, and an allowed doc cannot silently fall out of it.
 */
import { spawnSync } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

import { isMain } from './ci/lib-ci.mjs'

const ROOT = resolve(import.meta.dirname, '..')
const DOCS = resolve(ROOT, 'docs')
const ALLOWED = new Set(['docs/testing.md', 'docs/CI.md'])

/** Run git in the repository root. */
function git(args) {
  return spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' })
}

/** Relative posix path for messages and matching. */
function relOf(abs) {
  return relative(ROOT, abs).replaceAll('\\', '/')
}

/** Collect every markdown/html file under docs. */
function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name)
    const st = statSync(abs)
    if (st.isDirectory()) walk(abs, out)
    else if (/\.(md|html)$/.test(name)) out.push(relOf(abs))
  }
  return out
}

/** Validate tracked and on-disk documents; returns the problem list. */
export function auditDocs(tracked, files, isIgnored) {
  const problems = []
  for (const path of tracked) {
    if (!ALLOWED.has(path)) problems.push(`docs 下不允许追踪：${path}（只有 testing.md 与 CI.md 可入库）`)
  }
  for (const path of files) {
    if (ALLOWED.has(path)) continue
    if (!isIgnored(path)) problems.push(`docs 文档未被忽略：${path}（新文档第一件事是加入 .gitignore）`)
  }
  return problems
}

function main() {
  const listed = git(['ls-files', 'docs'])
  if (listed.status !== 0) {
    console.error('docs-policy: 不是 git 仓库，跳过（CI 必须在仓库内运行）')
    process.exit(1)
  }
  const tracked = listed.stdout.split('\n').filter(Boolean).map(p => p.replaceAll('\\', '/'))
  const files = walk(DOCS)
  const problems = auditDocs(tracked, files, path => git(['check-ignore', '-q', path]).status === 0)
  if (problems.length > 0) {
    for (const problem of problems) console.error(`✗ ${problem}`)
    process.exit(1)
  }
  console.log(`docs-policy: 通过（追踪 ${tracked.length} 个，忽略 ${files.length - tracked.length} 个）`)
}

if (isMain(import.meta.url)) main()
