/**
 * 桌面主进程的文件日志（warn 及以上，不做历史轮转）。
 *
 * 与 `src/runtime/log-file.ts` 同一套磁盘约定，但桌面端是独立的 `.mjs` 世界，
 * 不 import TS 源码；位置固定为 `<userData>/logs/desktop-YYYYMMDD.log`。
 * 打包版崩了只有终端可看，这份文件是用户报障时唯一能拿到的现场。
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

export const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, off: 100 }
export const MAX_BYTES = 10 * 1024 * 1024

/** 环境变量 → 级别；未知值回落到 warn。 */
export function resolveLevel(raw) {
  const value = String(raw ?? '').trim().toLowerCase()
  return value in LEVELS ? value : 'warn'
}

/** 当天文件名。 */
export function dailyFile(dir, name, date = new Date()) {
  const day = `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}${String(date.getDate()).padStart(2, '0')}`
  return join(dir, `${name}-${day}.log`)
}

/** 一行日志。 */
export function formatEntry(level, message, date = new Date()) {
  return `${date.toISOString()} [${level}] ${String(message).replace(/\r?\n/gu, ' ⏎ ')}\n`
}

/** 删掉同名前缀、非当天的日志：只留今天一份。 */
export function pruneStale(dir, name, keepFile) {
  if (!existsSync(dir)) return []
  const removed = []
  for (const entry of readdirSync(dir)) {
    if (!entry.startsWith(`${name}-`) || !entry.endsWith('.log')) continue
    const file = join(dir, entry)
    if (file === keepFile) continue
    rmSync(file, { force: true })
    removed.push(file)
  }
  return removed
}

/** 建日志句柄；写失败一律吞掉，绝不打断启动或退出。 */
export function createFileLog({ dir, name = 'desktop', maxBytes = MAX_BYTES, level } = {}) {
  const threshold = level ?? resolveLevel(process.env.DSH_LOG_LEVEL)
  const file = dailyFile(dir, name)
  const silent = { file, warn: () => undefined, error: () => undefined }
  if (threshold === 'off') return silent
  mkdirSync(dir, { recursive: true })
  pruneStale(dir, name, file)
  let bytes = existsSync(file) ? statSync(file).size : 0
  const write = (entryLevel, message) => {
    if (LEVELS[entryLevel] < LEVELS[threshold]) return
    try {
      if (bytes > maxBytes) {
        rmSync(file, { force: true })
        appendFileSync(file, `[log reset at ${String(Math.round(maxBytes / 1024 / 1024))}MB]\n`, 'utf8')
        bytes = 0
      }
      const line = formatEntry(entryLevel, message)
      appendFileSync(file, line, 'utf8')
      bytes += Buffer.byteLength(line)
    } catch {
      // 日志是旁路，磁盘满/权限不足都不该让应用崩。
    }
  }
  return { file, warn: message => { write('warn', message) }, error: message => { write('error', message) } }
}
