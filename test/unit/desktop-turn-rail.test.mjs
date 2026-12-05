// 桌面回合导航纯模型：预览预算、回合派生、身份稳定、阅读线与定距几何。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const require = createRequire(import.meta.url)
const Rail = require('../../desktop/renderer/turn-rail.cjs')
const css = readFileSync(resolve(ROOT, 'desktop', 'renderer', 'theme.css'), 'utf8')

function user(id, text) {
  return { id, role: 'user', text }
}

function assistant(id, text) {
  return { id, role: 'assistant', text }
}

describe('turn-rail 预览预算', () => {
  it('折叠空白并保留短文本', () => {
    assert.equal(Rail.previewText('  第一行\n\t第二行  ', 50), '第一行 第二行')
    assert.equal(Rail.previewText('', 50), '')
    assert.equal(Rail.previewText(null, 50), '')
  })

  it('超过预算时截到 limit-1 再补省略号', () => {
    const exact = 'a'.repeat(49)
    assert.equal(Rail.previewText(exact, 50), exact)
    assert.equal(Rail.previewText('a'.repeat(50), 50), `${'a'.repeat(49)}…`)
    assert.equal(Rail.previewText('中'.repeat(50), 50), `${'中'.repeat(49)}…`)
  })

  it('截断点落在空白上时先 trimEnd 再补省略号', () => {
    const text = `${'a'.repeat(48)} b`
    assert.equal(Rail.previewText(text, 50), `${'a'.repeat(48)}…`)
  })
})

describe('turn-rail 回合派生', () => {
  it('每个用户消息开一轮，助手文本与工具行归入当前轮', () => {
    const items = Rail.itemsFromMessages([
      { id: 's0', role: 'system', text: '启动' },
      user('u1', '第一个问题'),
      assistant('a1', '先读文件'),
      { id: 'c1', role: 'tool', name: 'read', text: '' },
      assistant('a2', '第一个回答'),
      user('u2', '第二个问题'),
      assistant('a3', '第二个回答')
    ])
    assert.equal(items.length, 2)
    assert.deepEqual(items.map(item => item.turn), [1, 2])
    assert.equal(items[0].prompt, '第一个问题')
    assert.equal(items[0].response, '第一个回答')
    assert.equal(items[1].response, '第二个回答')
  })

  it('助手分段回复取最后一段非空文本，空段落不覆盖', () => {
    const items = Rail.itemsFromMessages([
      user('u1', '问题'),
      assistant('a1', '过程'),
      assistant('a2', '  '),
      assistant('a3', '结论')
    ])
    assert.equal(items[0].response, '结论')
  })

  it('没有用户消息时返回稳定空数组', () => {
    assert.equal(Rail.itemsFromMessages([]).length, 0)
    assert.equal(Rail.itemsFromMessages(null), Rail.EMPTY_ITEMS)
    assert.equal(Rail.itemsFromMessages([{ id: 's0', role: 'system', text: 'x' }]), Rail.EMPTY_ITEMS)
  })

  it('回复按 120 字预算裁剪，提示词按 50 字预算裁剪', () => {
    const items = Rail.itemsFromMessages([
      user('u1', 'p'.repeat(80)),
      assistant('a1', 'r'.repeat(300))
    ])
    assert.equal(items[0].prompt.length, 50)
    assert.equal(items[0].response.length, 120)
    assert.ok(items[0].response.endsWith('…'))
  })

  it('身份比较只看回合与两段预览', () => {
    const left = Rail.itemsFromMessages([user('u1', '问'), assistant('a1', '答')])
    const right = Rail.itemsFromMessages([user('u1', '问'), assistant('a1', '答')])
    assert.equal(Rail.sameItems(left, right), true)
    const changed = Rail.itemsFromMessages([user('u1', '问'), assistant('a1', '答完')])
    assert.equal(Rail.sameItems(left, changed), false)
    assert.equal(Rail.sameItems(left, []), false)
  })
})

describe('turn-rail 阅读线高亮', () => {
  const anchors = [
    { turn: 1, top: 0 },
    { turn: 2, top: 120 },
    { turn: 3, top: 400 }
  ]

  it('取阅读线上方最近的一轮', () => {
    assert.equal(Rail.activeTurnAt(anchors, 0), 1)
    assert.equal(Rail.activeTurnAt(anchors, 119), 1)
    assert.equal(Rail.activeTurnAt(anchors, 120), 2)
    assert.equal(Rail.activeTurnAt(anchors, 399), 2)
    assert.equal(Rail.activeTurnAt(anchors, 900), 3)
  })

  it('阅读线在第一轮之前仍高亮第一轮，空轨返回 null', () => {
    assert.equal(Rail.activeTurnAt(anchors, -50), 1)
    assert.equal(Rail.activeTurnAt([], 10), null)
  })
})

describe('turn-rail 定距虚拟窗口', () => {
  it('按 10px 定距换算可见区间并留 overscan', () => {
    assert.deepEqual(Rail.visibleRange(100, 0, 100, 0), { start: 0, end: 9 })
    assert.deepEqual(Rail.visibleRange(100, 100, 100, 0), { start: 9, end: 19 })
    assert.deepEqual(Rail.visibleRange(100, 100, 100, 3), { start: 6, end: 22 })
    assert.deepEqual(Rail.visibleRange(3, 0, 100, 3), { start: 0, end: 2 })
    assert.deepEqual(Rail.visibleRange(0, 0, 100, 3), { start: 0, end: -1 })
  })

  it('高亮轮滚到轨道中线的目标受首尾夹紧', () => {
    assert.equal(Rail.railScrollTarget(0, 0, 100, 100), 0)
    assert.equal(Rail.railScrollTarget(50, 0, 100, 100), 461)
    assert.equal(Rail.railScrollTarget(99, 0, 100, 100), 912)
    assert.equal(Rail.railScrollTarget(50, 0, 0, 100), null)
  })

  it('遮罩只在可滚动的一端出现', () => {
    assert.deepEqual(Rail.fadeEdges(0, 100, 20), { top: false, bottom: true })
    assert.deepEqual(Rail.fadeEdges(100, 100, 20), { top: true, bottom: true })
    assert.deepEqual(Rail.fadeEdges(150, 100, 20), { top: true, bottom: false })
    assert.deepEqual(Rail.fadeEdges(0, 100, 3), { top: false, bottom: false })
  })
})

describe('turn-rail 样式契约', () => {
  it('轨道宽度、定距、最大高度与窄屏隐藏都有明确声明', () => {
    assert.match(css, /\.turn-rail-frame\s*\{[^}]*width:\s*28px/su)
    assert.match(css, /\.turn-rail-mark\s*\{[^}]*height:\s*10px/su)
    assert.match(css, /max-height:\s*min\(calc\(100%\s*-\s*64px\),\s*420px\)/u)
    assert.match(css, /@container\s*\(width\s*<=\s*900px\)/u)
    assert.match(css, /prefers-reduced-motion/u)
  })

  it('空回复的预览行必须真正隐藏，不被 -webkit-box 顶开', () => {
    assert.match(css, /\.turn-rail-preview-response\[hidden\]\s*\{\s*display:\s*none/u)
  })
})
