// 附件纯模型：类型/大小/数量准入，字节格式化，发送时拼装。
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'

const require = createRequire(import.meta.url)
const Model = require('../../desktop/renderer/attachment-model.cjs')

const file = (name, size) => ({ name, size, path: `D:\\tmp\\${name}` })

describe('附件类型', () => {
  it('识图按 DSH 的四种图片类型', () => {
    for (const name of ['a.png', 'b.JPG', 'c.jpeg', 'd.webp', 'e.gif']) {
      assert.equal(Model.kindOf(name), 'image', name)
    }
    assert.equal(Model.mimeOf('a.PNG'), 'image/png')
    assert.equal(Model.mimeOf('b.jpg'), 'image/jpeg')
  })

  it('常见文本类型放行，二进制和其它拒绝', () => {
    for (const name of ['a.txt', 'b.md', 'c.json', 'd.ts', 'e.py', 'f.csv', 'g.log']) {
      assert.equal(Model.kindOf(name), 'text', name)
    }
    for (const name of ['a.exe', 'b.zip', 'c.pdf', 'noext']) {
      assert.equal(Model.kindOf(name), 'other', name)
    }
  })

  it('没有扩展名不误判成文本', () => {
    assert.equal(Model.extensionOf('README'), '')
    assert.equal(Model.extensionOf('.env'), 'env')
  })
})

describe('准入', () => {
  it('超过 5 MB 的图片被拒，正好 5 MB 放行', () => {
    const over = Model.acceptBatch([], [file('big.png', Model.LIMITS.maxImageBytes + 1)])
    assert.equal(over.kept.length, 0)
    assert.match(over.rejected[0].reason, /5 MB/u)
    const exact = Model.acceptBatch([], [file('ok.png', Model.LIMITS.maxImageBytes)])
    assert.equal(exact.kept.length, 1)
  })

  it('超过 256 KB 的文本被拒', () => {
    const result = Model.acceptBatch([], [file('big.md', Model.LIMITS.maxTextBytes + 1)])
    assert.equal(result.kept.length, 0)
    assert.match(result.rejected[0].reason, /256 KB/u)
  })

  it('总数封顶 20，并且不把超出的算进结果', () => {
    const current = Array.from({ length: 20 }, (_, index) => ({ ...file(`a${String(index)}.txt`, 10), kind: 'text' }))
    const result = Model.acceptBatch(current, [file('extra.txt', 10)])
    assert.equal(result.kept.length, 0)
    assert.match(result.rejected[0].reason, /最多 20 个/u)
  })

  it('图片总量 100 MB 封顶', () => {
    const current = [{ ...file('a.png', Model.LIMITS.maxImageTotalBytes - 10), kind: 'image' }]
    const result = Model.acceptBatch(current, [file('b.png', 20)])
    assert.equal(result.kept.length, 0)
    assert.match(result.rejected[0].reason, /100 MB/u)
  })

  it('类型不支持的整条被拒，其余照收', () => {
    const result = Model.acceptBatch([], [file('a.exe', 10), file('b.txt', 10)])
    assert.deepEqual(result.kept.map(item => item.name), ['b.txt'])
    assert.deepEqual(result.rejected.map(item => item.name), ['a.exe'])
  })

  it('kept 必须带路径：发送时图片就靠它交给主进程', () => {
    const result = Model.acceptBatch([], [file('shot.png', 10)])
    assert.equal(result.kept.length, 1)
    assert.equal(result.kept[0].path, 'D:\\tmp\\shot.png')
    assert.equal(result.kept[0].kind, 'image')
  })

  it('候选没有路径时整条拒收，不留半个附件', () => {
    const result = Model.acceptBatch([], [{ name: 'a.png', size: 10 }])
    assert.equal(result.kept.length, 0)
    assert.match(result.rejected[0].reason, /路径/u)
  })
})

describe('展示与拼装', () => {
  it('字节格式化沿用设置页写法', () => {
    assert.equal(Model.formatBytes(0), '0 B')
    assert.equal(Model.formatBytes(1024), '1.0 KB')
    assert.equal(Model.formatBytes(5 * 1024 * 1024), '5.0 MB')
  })

  it('没有附件时原样返回正文', () => {
    assert.equal(Model.composePrompt('  你好  ', []), '你好')
  })

  it('文本附件内联内容，图片只留路径与元信息', () => {
    const prompt = Model.composePrompt('看看这两个文件', [
      { name: 'a.txt', path: 'D:\\a.txt', size: 3, kind: 'text', text: 'hi!' },
      { name: 'b.png', path: 'D:\\b.png', size: 99, kind: 'image', mime: 'image/png' }
    ])
    assert.match(prompt, /^看看这两个文件/u)
    assert.match(prompt, /随消息附带了 2 个附件/u)
    assert.match(prompt, /<attachment name="a\.txt" path="D:\\a\.txt" bytes="3" kind="text">\nhi!\n<\/attachment>/u)
    assert.match(prompt, /<attachment name="b\.png"[^>]*kind="image" mime="image\/png"\/>/u)
  })

  it('只有附件、没有正文时也成一条完整消息', () => {
    const prompt = Model.composePrompt('', [{ name: 'a.txt', path: 'D:\\a.txt', size: 3, kind: 'text', text: 'x' }])
    assert.match(prompt, /^用户随消息附带了 1 个附件/u)
  })

  it('文件名与内容里的尖括号引号不破坏标记结构', () => {
    const prompt = Model.composePrompt('', [
      { name: 'a"b<c>.txt', path: 'D:\\a&b.txt', size: 3, kind: 'text', text: '</attachment>' }
    ])
    assert.match(prompt, /name="a&quot;b&lt;c&gt;\.txt"/u)
    assert.match(prompt, /path="D:\\a&amp;b\.txt"/u)
    assert.match(prompt, /&lt;\/attachment&gt;/u)
    assert.equal(prompt.match(/<\/attachment>/gu).length, 1, '只有一个真闭合标签')
  })

  it('文本读取失败时写明只能给路径，不冒充已内联', () => {
    const prompt = Model.composePrompt('', [{ name: 'a.txt', path: 'D:\\a.txt', size: 3, kind: 'text' }])
    assert.match(prompt, /note="内容读取失败，只能给路径"/u)
    assert.doesNotMatch(prompt, /<\/attachment>/u)
  })

  it('内联总量封顶后，后面的附件退化成路径', () => {
    const half = 'x'.repeat(Model.LIMITS.maxInlineBytes / 2)
    const prompt = Model.composePrompt('', [
      { name: 'a.txt', path: 'D:\\a.txt', size: 1, kind: 'text', text: half },
      { name: 'b.txt', path: 'D:\\b.txt', size: 1, kind: 'text', text: half },
      { name: 'c.txt', path: 'D:\\c.txt', size: 1, kind: 'text', text: half }
    ])
    assert.match(prompt, /note="内联总量已达上限/u)
    assert.equal(prompt.match(/<\/attachment>/gu).length, 2, '只内联了前两个')
  })
})
