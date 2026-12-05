// 桌面 CLI 白名单的结构性回归。
//
// 背景（2026-12-06 真实故障）：`settingsState()` 用 Promise.all 并发取模型、
// 联网与设置；白名单漏登记 `settings show --json` 后该路直接抛 TypeError，
// 整个设置页停在静态占位（当前模型显示 `—`、切换列表为空），而单测与
// `npm run check` 全绿——因为没人断言「main.mjs 里真实发出的命令都能放行」。
//
// 这个用例扫 main.mjs 的字面量调用（动态参数由 IPC 契约用例覆盖），
// 任何新增命令忘记登记白名单都会在这里失败。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'

import { assertCliRun } from '../../desktop/lib/contracts.mjs'

const SOURCE = readFileSync(new URL('../../desktop/main.mjs', import.meta.url), 'utf8')

/** 从 `cli.run('cmd', ['a', 'b'])` 里取字面量 command/args；动态参数返回 null。 */
function parseLiteralCall(text) {
  const match = /^'([a-z][a-z0-9-]*)'\s*,\s*\[([\s\S]*)\]$/u.exec(text.trim())
  if (match === null) return null
  const inner = match[2].trim()
  const args = []
  if (inner !== '') {
    for (const part of inner.split(',').map(item => item.trim())) {
      const literal = /^'([^'\\]*)'$/u.exec(part)
      if (literal === null) return null
      args.push(literal[1].trim())
    }
  }
  return { command: match[1], args }
}

describe('桌面 CLI 白名单', () => {
  it('main.mjs 里所有字面量 cli.run 都能通过白名单', () => {
    const calls = [...SOURCE.matchAll(/cli\.run\(([^)]*)\)/gu)].map(match => parseLiteralCall(match[1]))
    const literal = calls.filter(call => call !== null)
    // 至少覆盖 settingsState 的并发读命令；数字回退防止正则失配后静默变绿。
    assert.ok(literal.length >= 6, `只解析到 ${String(literal.length)} 条字面量调用，扫描规则可能失效`)
    for (const call of literal) {
      assert.doesNotThrow(
        () => assertCliRun(call.command, call.args),
        `未放行的 CLI 调用：${call.command} ${call.args.join(' ')}`
      )
    }
  })

  it('设置页聚合读取的四个命令都在白名单里', () => {
    for (const [command, args] of [['doctor', ['--json']], ['model', ['list', '--json']], ['web', ['status', '--json']], ['settings', ['show', '--json']]]) {
      assert.doesNotThrow(() => assertCliRun(command, args), `${command} 未放行，设置页会整体失败`)
    }
  })

  it('提示图片空数组视为无附件，不必走非空校验', () => {
    // 故障现场：纯文本回合传 images: []，旧实现抛
    // "attachment paths must not be empty"，消息发不出去。
    const calls = [...SOURCE.matchAll(/assertOptionalAttachmentPaths\(/gu)]
    assert.equal(calls.length, 1, 'prompt 通道应只经可空校验入口')
  })
})
