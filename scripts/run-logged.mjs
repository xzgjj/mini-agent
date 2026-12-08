/**
 * 开发期统一日志入口：需要留证据的命令都从这里跑，不再手工 `> xxx.log`。
 *
 * 用法（命令放在 `--` 之后，按 shell 解析）：
 *   npm run log -- ci    -- npm run ci
 *   npm run log -- build -- npm run build
 *   npm run log -- test  -- npm run test:e2e
 *   npm run log -- clean            清理 logs/（按保留策略）
 *
 * 落盘位置：logs/<kind>/<YYYYMMDD-HHMMSS>-<task>.log（logs/ 整体 gitignore）
 * 保留策略：单次 5MB 截断；每类最近 3 份；7 天过期；logs/ 总量 50MB。
 */
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import path from 'node:path'

export const KINDS = ['ci', 'build', 'test', 'audit', 'dev']
export const MAX_FILE_BYTES = 5 * 1024 * 1024
export const MAX_TOTAL_BYTES = 50 * 1024 * 1024
export const MAX_AGE_MS = 7 * 86_400_000
export const KEEP_PER_KIND = 3
export const ROOT = path.resolve(import.meta.dirname, '..')
export const LOG_ROOT = path.join(ROOT, 'logs')

export const USAGE = `用法: node scripts/run-logged.mjs <${KINDS.join('|')}> -- <命令>
       node scripts/run-logged.mjs clean`

/** 两位补零。 */
export function pad2(value) {
  return String(value).padStart(2, '0')
}

/** 本地时间戳，便于 `ls -t` 直接排序。 */
export function stamp(date) {
  const day = `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}`
  const time = `${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`
  return `${day}-${time}`
}

/** 命令 → 文件名片段；只留字母数字，避免 `-final2` 这类靠人记的后缀。 */
export function taskSlug(argv) {
  const slug = argv
    .join('-')
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 40)
  return slug === '' ? 'task' : slug
}

/** 本次运行的日志路径。 */
export function logPath(kind, argv, date = new Date(), root = LOG_ROOT) {
  return path.join(root, kind, `${stamp(date)}-${taskSlug(argv)}.log`)
}

/** 某目录下所有文件（递归），按 mtime 新→旧；总量统计也用它，报告类文件一并计入。 */
export function listFiles(dir) {
  if (!existsSync(dir)) return []
  const found = []
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const file = path.join(current, entry.name)
      if (entry.isDirectory()) {
        walk(file)
        continue
      }
      const info = statSync(file)
      found.push({ file, mtime: info.mtimeMs, size: info.size })
    }
  }
  walk(dir)
  return found.sort((a, b) => b.mtime - a.mtime)
}

/** 单类目录清理：超出份数或超过寿命的删除。 */
export function pruneDir(dir, { now = Date.now(), maxAgeMs = MAX_AGE_MS, keep = KEEP_PER_KIND } = {}) {
  const removed = []
  for (const [index, entry] of listFiles(dir).entries()) {
    if (index >= keep || now - entry.mtime > maxAgeMs) {
      rmSync(entry.file, { force: true })
      removed.push(entry.file)
    }
  }
  return removed
}

/** logs/ 现占字节（含报告类文件）。 */
export function totalBytes(root = LOG_ROOT) {
  return listFiles(root).reduce((sum, entry) => sum + entry.size, 0)
}

/** 总量超限时从最旧的删起。 */
export function trimTotal(root = LOG_ROOT, maxBytes = MAX_TOTAL_BYTES) {
  const all = listFiles(root).sort((a, b) => a.mtime - b.mtime)
  let total = all.reduce((sum, entry) => sum + entry.size, 0)
  const removed = []
  for (const entry of all) {
    if (total <= maxBytes) break
    rmSync(entry.file, { force: true })
    total -= entry.size
    removed.push(entry.file)
  }
  return removed
}

/** 清理全部类别，再收紧总量。 */
export function pruneAll(root = LOG_ROOT, now = Date.now()) {
  const removed = KINDS.flatMap(kind => pruneDir(path.join(root, kind), { now }))
  return removed.concat(trimTotal(root))
}

/** 带硬上限的写盘 sink：超过上限截断并打标记，之后不再写。 */
export function createSink(file, maxBytes = MAX_FILE_BYTES) {
  mkdirSync(path.dirname(file), { recursive: true })
  const marker = `\n[truncated: 单次上限 ${String(maxBytes)} bytes]\n`
  const markerBytes = Buffer.byteLength(marker)
  let bytes = 0
  let truncated = false
  return {
    write(chunk) {
      if (truncated) return
      const buffer = Buffer.from(String(chunk), 'utf8')
      const room = maxBytes - bytes
      if (buffer.length > room) {
        const keep = Math.max(room - markerBytes, 0)
        appendFileSync(file, buffer.subarray(0, keep))
        appendFileSync(file, marker)
        bytes += keep + markerBytes
        truncated = true
        return
      }
      appendFileSync(file, buffer)
      bytes += buffer.length
    },
    get truncated() {
      return truncated
    },
  }
}

/** 跑一条 shell 命令，输出同时进终端与文件。 */
function run(kind, command) {
  const target = logPath(kind, command)
  const sink = createSink(target)
  sink.write(`# ${new Date().toISOString()} ${command.join(' ')}\n`)
  console.log(`log → ${path.relative(ROOT, target)}`)
  const child = spawn(command.join(' '), {
    cwd: ROOT,
    shell: true,
    stdio: ['inherit', 'pipe', 'pipe'],
  })
  const consume = (stream, mirror) => stream.on('data', (chunk) => { mirror.write(chunk); sink.write(chunk) })
  consume(child.stdout, process.stdout)
  consume(child.stderr, process.stderr)
  return new Promise((resolve) => {
    child.on('close', (code) => {
      sink.write(`# exit ${String(code)}\n`)
      for (const file of pruneAll()) console.log(`pruned ${path.relative(ROOT, file)}`)
      if (sink.truncated) console.log(`log truncated: ${path.relative(ROOT, target)}`)
      resolve(code ?? 1)
    })
  })
}

/** 命令行入口。 */
export async function main(argv) {
  const [kind, ...rest] = argv
  if (kind === undefined || kind === 'help' || kind === '--help') {
    console.log(USAGE)
    return 0
  }
  if (kind === 'clean') {
    for (const file of pruneAll()) console.log(`pruned ${path.relative(ROOT, file)}`)
    console.log(`logs/: ${(totalBytes() / 1024 / 1024).toFixed(1)} MB`)
    return 0
  }
  if (!KINDS.includes(kind)) {
    console.error(`未知类别: ${kind}\n${USAGE}`)
    return 2
  }
  const separator = rest.indexOf('--')
  const command = separator === -1 ? rest : rest.slice(separator + 1)
  if (command.length === 0) {
    console.error(USAGE)
    return 2
  }
  return await run(kind, command)
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  process.exitCode = await main(process.argv.slice(2))
}
