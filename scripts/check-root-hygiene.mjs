/**
 * 仓库根目录洁净检查：根目录只放源码与配置，运行副产物一律进 logs/。
 *
 * 规则（只拦“跑出来的东西”，不维护易过期的白名单）：
 *   1. 根目录不得出现 *.log / *.err / *.tmp / *.bak / *.orig / *.dump
 *   2. 根目录的 *.json 只能是仓库配置：package.json / package-lock.json / tsconfig.json / knip.json
 *   3. 头部时间戳式日志（如 20261207-100812-ci.log）同样命中规则 1
 */
import { readdirSync, existsSync } from 'node:fs'
import path from 'node:path'

export const ROOT = path.resolve(import.meta.dirname, '..')
export const FORBIDDEN_SUFFIXES = ['.log', '.err', '.tmp', '.bak', '.orig', '.dump']
export const ALLOWED_ROOT_JSON = new Set(['package.json', 'package-lock.json', 'tsconfig.json', 'knip.json'])

/** 纯函数：输入根目录文件名，返回违规清单。 */
export function auditRoot(names) {
  const problems = []
  for (const name of names) {
    const lower = name.toLowerCase()
    if (FORBIDDEN_SUFFIXES.some(suffix => lower.endsWith(suffix))) {
      problems.push(`根目录出现运行副产物：${name} —— 改走 npm run log -- <kind> -- <命令>，落盘到 logs/<kind>/`)
      continue
    }
    if (lower.endsWith('.json') && !ALLOWED_ROOT_JSON.has(name)) {
      problems.push(`根目录出现生成物 JSON：${name} —— 报告类输出请落盘到 logs/audit/`)
    }
  }
  return problems
}

/** 命令入口。 */
function main() {
  const names = readdirSync(ROOT, { withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => entry.name)
  const problems = auditRoot(names)
  if (problems.length > 0) {
    for (const problem of problems) console.error(`✗ ${problem}`)
    process.exit(1)
  }
  const logs = path.join(ROOT, 'logs')
  console.log(`root-hygiene: 通过（logs/ ${existsSync(logs) ? '存在' : '尚未创建'}，根目录 0 个副产物）`)
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  main()
}
