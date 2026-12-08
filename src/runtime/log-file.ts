/**
 * 运行期文件日志（CLI 侧）：只落盘 warn 及以上，默认不做历史轮转。
 *
 * 位置：`<dir>/<name>-YYYYMMDD.log`，dir 由调用方给（CLI 传 $DSH_MIN_HOME/logs）。
 * 保留策略：启动时删掉非当天的同名日志；超过 10MB 就重置文件（不保留溢出历史）。
 * 级别：`DSH_LOG_LEVEL=debug|info|warn|error|off`，未设置时取 warn。
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'off'

const RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, off: 100 }
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024

export interface FileLogOptions {
  dir: string
  name?: string
  level?: LogLevel
  maxBytes?: number
}

export interface FileLog {
  readonly file: string
  warn(message: string): void
  error(message: string): void
}

/** 环境变量 → 受控级别；未知值回落到 warn。 */
export function resolveLevel(raw: string | undefined): LogLevel {
  const value = (raw ?? '').trim().toLowerCase()
  return value === 'debug' || value === 'info' || value === 'warn' || value === 'error' || value === 'off'
    ? value
    : 'warn'
}

/** 当天的文件名。 */
export function dailyFile(dir: string, name: string, date = new Date()): string {
  const day = `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}${String(date.getDate()).padStart(2, '0')}`
  return join(dir, `${name}-${day}.log`)
}

/** 一行日志：ISO 时间 + 级别 + 正文。 */
export function formatEntry(level: LogLevel, message: string, date = new Date()): string {
  return `${date.toISOString()} [${level}] ${message.replace(/\r?\n/gu, ' ⏎ ')}\n`
}

/** 该级别是否达到落盘阈值。 */
export function shouldWrite(level: LogLevel, threshold: LogLevel): boolean {
  return RANK[level] >= RANK[threshold] && threshold !== 'off'
}

/** 删掉同名前缀、非当天的日志（“不保留”只留今天一份）。 */
export function pruneStale(dir: string, name: string, keepFile: string): string[] {
  if (!existsSync(dir)) return []
  const removed: string[] = []
  for (const entry of readdirSync(dir)) {
    const stale = entry.startsWith(`${name}-`) && entry.endsWith('.log') && join(dir, entry) !== keepFile
    if (!stale) continue
    rmSync(join(dir, entry), { force: true })
    removed.push(join(dir, entry))
  }
  return removed
}

function sizeOf(file: string): number {
  return existsSync(file) ? statSync(file).size : 0
}

/** 建一个文件日志；任何写失败都被吞掉，绝不影响主流程与退出码。 */
export function createFileLog(options: FileLogOptions): FileLog {
  const { dir, name = 'main', maxBytes = DEFAULT_MAX_BYTES } = options
  const threshold = options.level ?? resolveLevel(process.env['DSH_LOG_LEVEL'])
  const file = dailyFile(dir, name)
  if (threshold === 'off') return { file, warn: () => undefined, error: () => undefined }

  mkdirSync(dir, { recursive: true })
  pruneStale(dir, name, file)
  let bytes = sizeOf(file)

  const write = (level: LogLevel, message: string): void => {
    if (!shouldWrite(level, threshold)) return
    try {
      if (bytes > maxBytes) {
        rmSync(file, { force: true })
        appendFileSync(file, `[log reset at ${String(Math.round(maxBytes / 1024 / 1024))}MB]\n`, 'utf8')
        bytes = 0
      }
      const line = formatEntry(level, message)
      appendFileSync(file, line, 'utf8')
      bytes += Buffer.byteLength(line)
    } catch {
      // 日志是旁路：磁盘满、权限不足都不该把命令弄挂。
    }
  }

  return {
    file,
    warn: message => { write('warn', message) },
    error: message => { write('error', message) },
  }
}
