/**
 * Why an agent child died, in words the chat window can show.
 *
 * The child writes its failures to stderr, but a GUI has no stderr: a bare
 * `agent exited with code 1` told the user nothing and sent them hunting for a
 * login problem that was really a missing runtime file. This module keeps the
 * tail of that stream and turns the common causes into one actionable line.
 */

/** How much stderr to keep per child; three lines are plenty for a hint. */
export const STDERR_TAIL_LIMIT = 4000

/** Append `chunk` and keep only the last `limit` characters. */
export function tailAppend(current, chunk, limit = STDERR_TAIL_LIMIT) {
  const next = `${current}${String(chunk)}`
  return next.length <= limit ? next : next.slice(next.length - limit)
}

/** Last non-blank stderr line, or `''` when the child said nothing. */
export function lastStderrLine(tail) {
  const lines = String(tail).split(/\r?\n/u).map(line => line.trim()).filter(line => line !== '')
  return lines.length === 0 ? '' : lines[lines.length - 1]
}

/**
 * Message for a finished child.
 *
 * Keeps the old prefix (tests and logs grep for it) and appends the failing
 * line so a support report carries the cause without asking for a log file.
 */
export function exitMessage(code, tail) {
  const line = lastStderrLine(tail)
  const prefix = `agent exited with code ${String(code)}`
  return line === '' ? prefix : `${prefix}: ${line.slice(0, 300)}`
}

/** One pattern table; order matters, the first match wins. */
const HINTS = [
  {
    test: /ERR_MODULE_NOT_FOUND|Cannot find module|MODULE_NOT_FOUND/u,
    hint: '运行时文件缺失（安装不完整）。请重新安装，或改用便携版解压后再运行。',
  },
  {
    test: /not valid JSON/u,
    hint: '配置文件损坏：已保留上一次的 config.json.bak，可用它覆盖恢复（配置文件在 ~/.dsh-min）。',
  },
  {
    test: /CONFIG/u,
    hint: '配置无效：按提示修正 ~/.dsh-min/config.json，或删除该文件回到默认配置。',
  },
  {
    test: /\b(401|403)\b|Unauthorized|invalid[_ -]?api[_ -]?key|API key/iu,
    hint: 'API key 无效或已过期：到「设置 → 登录」重新写入，或运行 dsh-min login。',
  },
  {
    test: /ENOENT|not a directory|no such file/iu,
    hint: '路径不存在：检查当前工作区目录是否被移动或删除。',
  },
  {
    test: /EACCES|EPERM|access is denied/iu,
    hint: '权限不足：换一个可写的工作区，或以有权限的账户运行。',
  },
]

/**
 * Actionable hint for one failed child.
 *
 * `signal` wins over `code` because a killed child has no meaningful exit
 * number; `stderr` decides the rest. Unknown output still gets the raw line, so
 * the message is never less informative than before.
 */
export function failureHint({ signal = null, stderr = '' } = {}) {
  if (typeof signal === 'string' && signal !== '') return `进程被信号 ${signal} 终止。`
  for (const rule of HINTS) {
    if (rule.test.test(String(stderr))) return rule.hint
  }
  const line = lastStderrLine(stderr)
  return line === '' ? '进程没有输出就退出了：可能是运行时文件被杀毒软件隔离，请重新安装。' : line.slice(0, 300)
}

/**
 * Full sentence for the chat window: what happened, then what to do.
 *
 * The hint is skipped when it would only repeat the stderr line, because
 * "agent exited with code 1: ENOENT … —— 路径不存在" says the same thing twice.
 */
export function describeExit({ code = null, signal = null, stderr = '' } = {}) {
  const base = typeof signal === 'string' && signal !== ''
    ? `agent exited on signal ${signal}`
    : exitMessage(code, stderr)
  const hint = failureHint({ signal, stderr })
  if (hint === '' || base.endsWith(hint)) return base
  return `${base}。${hint}`
}

/**
 * Files the child needs before spawn is worth attempting.
 *
 * `exists` is injected so the check stays pure and testable; the caller passes
 * `existsSync`. A missing node.exe is reported separately from a missing entry
 * script: the first means a broken install, the second means a stripped build.
 */
export function preflightRuntime({ nodePath, binPath, exists }) {
  const missing = []
  if (exists(nodePath) !== true) missing.push(`node 运行时：${nodePath}`)
  if (exists(binPath) !== true) missing.push(`入口脚本：${binPath}`)
  return { ok: missing.length === 0, missing }
}
