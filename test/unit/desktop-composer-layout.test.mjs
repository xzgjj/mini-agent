// 输入区布局契约：JS 高度常量与 CSS 必须同值，且底部不再保留 50px 空行。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const Composer = require('../../desktop/renderer/composer-model.cjs')
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const theme = readFileSync(join(ROOT, 'desktop', 'renderer', 'theme.css'), 'utf8')

/** 取一个选择器的声明块；找不到直接失败，避免测试静默跳过。 */
function block(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`${escaped}\\s*\\{([\\s\\S]*?)\\}`).exec(theme)
  assert.ok(match, `theme.css 缺少 ${selector}`)
  return match[1].replace(/\/\*[\s\S]*?\*\//g, '')
}

describe('输入区布局契约', () => {
  it('textarea 的上下限与模型常量同值（104/260 的 80%）', () => {
    assert.equal(Composer.MIN_HEIGHT, 83)
    assert.equal(Composer.MAX_HEIGHT, 208)
    const textarea = block('.composer textarea')
    assert.match(textarea, /min-height:\s*83px/)
    assert.match(textarea, /max-height:\s*208px/)
  })

  it('输入卡贴底：上下内边距各 6px，横向留白不变', () => {
    const composer = block('.composer')
    assert.match(composer, /padding:\s*6px 18px 6px/)
  })

  it('聊天网格不再保留固定 50px 空行', () => {
    const pane = block('.chat-pane')
    assert.doesNotMatch(pane, /minmax\(50px/)
    assert.match(pane, /grid-template-rows:\s*38px minmax\(0,\s*1fr\) auto/)
  })
})
