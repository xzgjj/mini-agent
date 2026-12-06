/**
 * Markdown 渲染的纯函数层：解析块、行内语法、代码着色。
 * DOM 装配（增量复用、代码卡按钮）交给端到端，纯逻辑在这里锁死。
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'

const require = createRequire(import.meta.url)
const Markdown = require('../../desktop/renderer/markdown.cjs')

const kinds = blocks => blocks.map(block => block.kind)

describe('Markdown 块解析', () => {
  it('标题、段落、分隔线与围栏代码各就各位', () => {
    const blocks = Markdown.parseBlocks('# 标题\n\n正文一段\n\n---\n\n```python\nprint(1)\n```')
    assert.deepEqual(kinds(blocks), ['heading', 'p', 'hr', 'code'])
    assert.equal(blocks[0].depth, 1)
    assert.equal(blocks[0].text, '标题')
    assert.equal(blocks[1].text, '正文一段')
    assert.equal(blocks[3].lang, 'python')
    assert.equal(blocks[3].code, 'print(1)')
    assert.equal(blocks[3].closed, true)
  })

  it('未闭合的围栏也成块，closed 为 false（流式正写到一半）', () => {
    const [block] = Markdown.parseBlocks('```js\nconst a = 1')
    assert.equal(block.kind, 'code')
    assert.equal(block.lang, 'js')
    assert.equal(block.closed, false)
  })

  it('列表支持有序起始值、任务框与嵌套', () => {
    const blocks = Markdown.parseBlocks('3. 第三\n4. 第四\n\n- [x] 已办\n  - 子项')
    assert.equal(blocks[0].kind, 'list')
    assert.equal(blocks[0].ordered, true)
    assert.equal(blocks[0].start, 3)
    const task = blocks[1]
    assert.equal(task.items[0].checked, true)
    const nested = task.items[0].children[1]
    assert.equal(nested.kind, 'list')
    assert.equal(nested.items.length, 1)
  })

  it('表格解析出表头、对齐与数据行', () => {
    const [table] = Markdown.parseBlocks('| 城市 | 温度 |\n| :--- | ---: |\n| 成都 | 12 |')
    assert.equal(table.kind, 'table')
    assert.deepEqual(table.header, ['城市', '温度'])
    assert.deepEqual(table.align, ['left', 'right'])
    assert.deepEqual(table.rows, [['成都', '12']])
  })

  it('引用内部再解析成块', () => {
    const [quote] = Markdown.parseBlocks('> ## 小标题\n> 引用正文')
    assert.equal(quote.kind, 'quote')
    assert.deepEqual(kinds(quote.children), ['heading', 'p'])
  })

  it('追加文本不改变已有块的 key，只有尾部会新增', () => {
    const first = Markdown.parseBlocks('# 甲\n\n乙')
    const grown = Markdown.parseBlocks('# 甲\n\n乙\n\n丙')
    assert.equal(first[0].key, grown[0].key)
    assert.equal(first[1].key, grown[1].key)
    assert.equal(grown.length, 3)
  })

  it('空文本与纯空白不产生块', () => {
    assert.deepEqual(Markdown.parseBlocks(''), [])
    assert.deepEqual(Markdown.parseBlocks('\n\n  \n'), [])
  })
})

describe('Markdown 行内语法', () => {
  it('中文紧邻的加粗也能闭合（宁可宽松，不露星号）', () => {
    const html = Markdown.renderInline('**“早晚温差近 10℃”**这点要注意')
    assert.equal(html, '<strong>“早晚温差近 10℃”</strong>这点要注意')
  })

  it('行内码里的星号不当加粗', () => {
    assert.equal(Markdown.renderInline('`**不是加粗**`'), '<code>**不是加粗**</code>')
  })

  it('裸 HTML 只当文本', () => {
    assert.equal(Markdown.renderInline('<img src=x onerror=alert(1)>'), '&lt;img src=x onerror=alert(1)&gt;')
  })

  it('链接只放行 http/https/mailto，其它退化成文字', () => {
    assert.match(Markdown.renderInline('[文档](https://example.com/a)'), /<a href="https:\/\/example\.com\/a" target="_blank" rel="noopener noreferrer">文档<\/a>/)
    assert.match(Markdown.renderInline('[邮件](mailto:a@b.c)'), /<a href="mailto:a@b\.c">邮件<\/a>/)
    assert.equal(Markdown.renderInline('[坏](javascript:alert(1))'), '坏')
    assert.equal(Markdown.renderInline('[相对](/local/path)'), '相对')
  })

  it('图片只放行绝对 http(s)，相对地址退化成 alt', () => {
    assert.match(Markdown.renderInline('![图](https://a.com/x.png)'), /<img src="https:\/\/a\.com\/x\.png" alt="图"/)
    assert.equal(Markdown.renderInline('![图](./x.png)'), '图')
  })

  it('斜体、删除线与行尾双空格换行', () => {
    assert.equal(Markdown.renderInline('*斜* 和 ~~删~~'), '<em>斜</em> 和 <del>删</del>')
    assert.equal(Markdown.renderInline('第一行  \n第二行'), '第一行<br>第二行')
  })
})

describe('代码着色', () => {
  it('python 的关键字、字符串与注释各上各的色', () => {
    const html = Markdown.highlight('def f():\n    # 注释\n    return "x"', 'python')
    assert.match(html, /<span class="t-kw">def<\/span>/)
    assert.match(html, /<span class="t-com"># 注释<\/span>/)
    assert.match(html, /<span class="t-str">"x"<\/span>/)
  })

  it('未知语言原样转义，不报错也不上色', () => {
    assert.equal(Markdown.highlight('<b>&</b>', 'brainfuck'), '&lt;b&gt;&amp;&lt;/b&gt;')
  })

  it('围栏语言写成原型链名字也不会命中原型', () => {
    assert.equal(Markdown.highlight('x', '__proto__'), 'x')
    assert.equal(Markdown.highlight('x', 'constructor'), 'x')
  })

  it('空代码块与纯文本都安全', () => {
    assert.equal(Markdown.highlight('', 'python'), '')
    assert.equal(Markdown.highlight('普通文字', 'text'), '普通文字')
  })
})

describe('增量块解析', () => {
  it('逐字追加的结果与一次性解析完全一致', () => {
    const text = '# 标题\n\n第一段\n\n- [x] 项\n  - 子项\n\n| 甲 | 乙 |\n| --- | --- |\n| 1 | 2 |\n\n```js\nconst a = 1\n```\n\n> 引用\n\n末尾一段'
    const parser = Markdown.createBlockParser()
    for (let end = 1; end <= text.length; end += 1) {
      const view = text.slice(0, end)
      assert.deepEqual(parser.parse(view), Markdown.parseBlocks(view), `第 ${String(end)} 个字符处不一致`)
    }
  })

  it('文本回退或改写时重新全量解析，不残留旧块', () => {
    const parser = Markdown.createBlockParser()
    parser.parse('# 甲\n\n乙')
    const rewritten = '# 丙'
    assert.deepEqual(parser.parse(rewritten), Markdown.parseBlocks(rewritten))
    assert.equal(parser.parse(rewritten).length, 1)
  })
})
