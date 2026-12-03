import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const css = readFileSync(resolve(ROOT, 'desktop', 'renderer', 'theme.css'), 'utf8')
const html = readFileSync(resolve(ROOT, 'desktop', 'renderer', 'index.html'), 'utf8')
const app = readFileSync(resolve(ROOT, 'desktop', 'renderer', 'app.js'), 'utf8')

function token(name) {
  const match = new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`).exec(css)
  assert.notEqual(match, null, `缺少 token --${name}`)
  return match[1]
}

function luminance(hex) {
  const channels = [1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16) / 255)
  const linear = channels.map(value => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4))
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]
}

function contrast(a, b) {
  const high = Math.max(luminance(a), luminance(b))
  const low = Math.min(luminance(a), luminance(b))
  return (high + 0.05) / (low + 0.05)
}

describe('桌面主题与品牌', () => {
  it('浅色页面走蓝底，对话区与按钮面保持纯白', () => {
    assert.equal(token('bg').toLowerCase(), '#eef5ff')
    assert.equal(token('terminal-bg').toLowerCase(), '#ffffff')
    assert.equal(token('btn-bg').toLowerCase(), '#ffffff')
    assert.equal(token('btn-border').toLowerCase(), '#bad4f5')
  })

  it('白底按钮文字达到 WCAG AA', () => {
    assert.ok(contrast(token('btn-ink'), token('btn-bg')) >= 4.5)
    assert.ok(contrast(token('ink-strong'), token('btn-bg')) >= 4.5)
  })

  it('深色主题只换 token，并保留对比度', () => {
    assert.match(css, /prefers-color-scheme: dark/)
    const dark = css.slice(css.indexOf('prefers-color-scheme: dark'))
    assert.match(dark, /--bg: #0b1726/)
    assert.match(dark, /--ink: #e5f0fb/)
  })

  it('界面与脚本不出现 DeepSeek 品牌，产品名统一 mini-agent', () => {
    for (const text of [html, app, css]) assert.equal(/DeepSeek/.test(text), false)
    assert.match(html, /mini-agent/)
    assert.match(html, /<title>mini-agent<\/title>/)
    assert.equal(/dsh-min Desktop/.test(html), false)
  })
})
