// 桌面复制纯模型：文本准入、选区锚点、浮层摆位、反馈状态机、样式与装配契约。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { assertClipboardText } from '../../desktop/lib/contracts.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const require = createRequire(import.meta.url)
const Copy = require('../../desktop/renderer/copy-model.cjs')
const css = readFileSync(resolve(ROOT, 'desktop', 'renderer', 'copy-actions.css'), 'utf8')
const html = readFileSync(resolve(ROOT, 'desktop', 'renderer', 'index.html'), 'utf8')

describe('copy-model 文本准入', () => {
  it('非字符串与空白一律拒绝', () => {
    assert.deepEqual(Copy.acceptText(null), { ok: false, text: '', reason: 'type' })
    assert.deepEqual(Copy.acceptText(42), { ok: false, text: '', reason: 'type' })
    assert.deepEqual(Copy.acceptText('   \n\t '), { ok: false, text: '', reason: 'empty' })
    assert.equal(Copy.acceptText('').ok, false)
  })

  it('去掉拖选带出的首尾空白，保留内部换行', () => {
    assert.deepEqual(Copy.acceptText('\n  第一行\n第二行  \n'), { ok: true, text: '第一行\n第二行', reason: null })
    assert.equal(Copy.acceptText('  单个词  ').text, '单个词')
  })

  it('CRLF 归一为 LF，避免粘贴出双倍空行', () => {
    assert.equal(Copy.acceptText('a\r\nb').text, 'a\nb')
  })

  it('上限与 IPC 契约一致：20 万字符放行，多一个就拒', () => {
    const limit = Copy.MAX_COPY_CHARS
    assert.equal(Copy.acceptText('a'.repeat(limit)).ok, true)
    assert.deepEqual(Copy.acceptText('a'.repeat(limit + 1)), { ok: false, text: '', reason: 'too-long' })
    assert.equal(assertClipboardText('a'.repeat(limit)).length, limit)
    assert.throws(() => assertClipboardText('a'.repeat(limit + 1)), /too large/)
  })
})

describe('copy-model 整条回答的准入', () => {
  it('生成中（有 caret）不给复制', () => {
    assert.equal(Copy.answerCopyable({ text: '半句', streaming: true }), false)
    assert.equal(Copy.answerCopyable({ text: '', streaming: false }), false)
    assert.equal(Copy.answerCopyable(null), false)
    assert.equal(Copy.answerCopyable({ text: '整段回答', streaming: false }), true)
  })
})

describe('copy-model 选区锚点', () => {
  it('没有矩形时返回 null', () => {
    assert.equal(Copy.anchorOf(null), null)
    assert.equal(Copy.anchorOf([]), null)
    assert.equal(Copy.anchorOf([{ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }]), null)
  })

  it('多行选段取最后一个可见行，而不是并集框', () => {
    const anchor = Copy.anchorOf([
      { left: 10, right: 300, top: 100, bottom: 120, width: 290, height: 20 },
      { left: 10, right: 140, top: 120, bottom: 140, width: 130, height: 20 },
      { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }
    ])
    assert.deepEqual(anchor, { left: 10, right: 140, top: 120, bottom: 140 })
  })
})

describe('copy-model 浮层摆位', () => {
  const size = { width: 60, height: 30 }
  const viewport = { width: 800, height: 600 }

  it('上方有位置就压在选区上沿', () => {
    const spot = Copy.place({ left: 100, right: 200, top: 300, bottom: 320 }, size, viewport)
    assert.equal(spot.placement, 'above')
    assert.equal(spot.top, 300 - 8 - 30)
    assert.equal(spot.left, 150 - 30)
  })

  it('贴顶时翻到选区下方', () => {
    const spot = Copy.place({ left: 100, right: 200, top: 4, bottom: 24 }, size, viewport)
    assert.equal(spot.placement, 'below')
    assert.equal(spot.top, 24 + 8)
  })

  it('左右越界被夹进视口边距', () => {
    assert.equal(Copy.place({ left: 0, right: 20, top: 300, bottom: 320 }, size, viewport).left, 8)
    assert.equal(Copy.place({ left: 780, right: 800, top: 300, bottom: 320 }, size, viewport).left, 800 - 60 - 8)
  })

  it('视口比浮层还小时退化到上边距，不产生负坐标', () => {
    const spot = Copy.place({ left: 10, right: 20, top: 100, bottom: 110 }, { width: 60, height: 30 }, { width: 40, height: 20 })
    assert.equal(spot.top, 8)
    assert.equal(spot.left, 8)
  })
})

describe('copy-model 反馈状态机', () => {
  it('空闲点击成功进 copied，失败进 failed', () => {
    assert.equal(Copy.nextPhase(Copy.IDLE, 'accept', true), Copy.COPIED)
    assert.equal(Copy.nextPhase(Copy.IDLE, 'accept', false), Copy.FAILED)
  })

  it('已反馈或复制中再点被吞掉，避免连发写入', () => {
    assert.equal(Copy.nextPhase(Copy.COPIED, 'accept', true), Copy.COPIED)
    assert.equal(Copy.nextPhase(Copy.FAILED, 'accept', true), Copy.FAILED)
  })

  it('settle / reset 都回空闲，未知事件不改状态', () => {
    assert.equal(Copy.nextPhase(Copy.COPIED, 'settle', true), Copy.IDLE)
    assert.equal(Copy.nextPhase(Copy.FAILED, 'reset', false), Copy.IDLE)
    assert.equal(Copy.nextPhase(Copy.COPIED, 'hover', true), Copy.COPIED)
  })

  it('标签按阶段切换，未知阶段回落到「复制」', () => {
    assert.equal(Copy.labelOf(Copy.IDLE), '复制')
    assert.equal(Copy.labelOf(Copy.COPIED), '已复制')
    assert.equal(Copy.labelOf(Copy.FAILED), '复制失败')
    assert.equal(Copy.labelOf('nope'), '复制')
  })
})

describe('copy 样式契约', () => {
  it('按钮 22px 幽灵态，复选图标由 data-state 切换', () => {
    assert.match(css, /\.bubble-action\s*\{[^}]*width: 22px/u)
    assert.match(css, /\.bubble-actions\[data-state="copied"\] \.is-check\s*\{[^}]*display: block/u)
    assert.match(css, /\.bubble-actions\[data-state="failed"\] \.bubble-action\s*\{[^}]*var\(--danger\)/u)
  })

  it('浮层固定定位且低于抽屉，不抢占弹窗层级', () => {
    assert.match(css, /\.selection-copy\s*\{[^}]*position: fixed/u)
    assert.match(css, /\.selection-copy\s*\{[^}]*z-index: 12/u)
  })

  it('悬停才显形，且尊重减动效偏好', () => {
    assert.match(css, /@media \(hover: hover\)/u)
    assert.match(css, /\.bubble:hover \.bubble-actions/u)
    assert.match(css, /@media \(prefers-reduced-motion: reduce\)/u)
  })
})

describe('copy 装配契约', () => {
  it('两份脚本与样式都在 app.js 之前登记', () => {
    const model = html.indexOf('<script src="copy-model.cjs">')
    const ui = html.indexOf('<script src="copy-ui.cjs">')
    const app = html.indexOf('<script src="app.js">')
    assert.ok(model > 0 && ui > model && app > ui, `脚本顺序异常：${String(model)}/${String(ui)}/${String(app)}`)
    assert.ok(html.includes('<link rel="stylesheet" href="copy-actions.css">'), '缺少样式表')
  })

  it('选区胶囊的显示有定时器兜底（窗口被遮挡时 rAF 会停）', () => {
    const ui = readFileSync(resolve(ROOT, 'desktop', 'renderer', 'copy-ui.cjs'), 'utf8')
    assert.match(ui, /requestAnimationFrame\(show\)/u)
    assert.match(ui, /setTimeout\(show,/u)
    assert.match(ui, /cancelScheduled\(\)/u)
  })
})
