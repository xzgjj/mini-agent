/**
 * Markdown 渲染（零依赖）：把模型输出变成气泡里的 DOM。
 *
 * 三层对应 DSH `packages/client/ui-primitives/src/markdown/`：
 *   1. 解析：文本 → 块（heading / p / list / table / quote / code / hr）
 *   2. 渲染：块 → 元素（表头、代码卡、任务框、行内码、链接）
 *   3. 增量：流式只重建尾部 2 块，其余按块 key 复用；定稿整树重建一次
 *
 * 安全边界：所有正文先转义再插标签，只放行 http/https/mailto 链接与绝对
 * http(s) 图片，裸 HTML 永远当文本。剪贴板由调用方注入（渲染层没有权限）。
 *
 * 经典脚本加载（`window.MiniMarkdown`），也可在 Node 里 require 做纯函数单测。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.MiniMarkdown = factory()
})(globalThis, function () {
  'use strict'

  /** 超过这个长度不再解析：极长回答按纯文本落，避免每帧重排卡住滚动。 */
  const PLAIN_TEXT_LIMIT = 120_000
  /** 流式期间允许变化的尾部块数：更靠前的块一旦成形就不再重建。 */
  const UNSTABLE_TAIL = 2

  const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }
  const escapeHtml = value => String(value).replace(/[&<>"]/g, char => ESCAPES[char])
  /** 代码里只需防标签：引号保持原样，`pre.textContent` 复制出来才是源码本身。 */
  const escapeCode = value => String(value).replace(/[&<>]/g, char => ESCAPES[char])

  /** 链接/图片地址：允许一层配对的圆括号（`javascript:alert(1)` 这种也要整段吃进来）。 */
  const URL_PATTERN = '((?:[^()\\s]|\\([^()\\s]*\\))+)'

  const IMAGE = new RegExp(`!\\[([^\\]]*)\\]\\(${URL_PATTERN}(?:\\s+"[^"]*")?\\)`, 'g')
  const LINK = new RegExp(`\\[([^\\]]+)\\]\\(${URL_PATTERN}(?:\\s+"[^"]*")?\\)`, 'g')

  /** 只放行 http/https/mailto；其余（相对、javascript:、data:）返回空串。 */
  function safeUrl(raw) {
    try {
      const url = new URL(raw)
      return ['http:', 'https:', 'mailto:'].includes(url.protocol) ? raw : ''
    } catch {
      return ''
    }
  }

  /* ------------------------------------------------------------------
   * 行内
   * ---------------------------------------------------------------- */

  const CODE_SLOT = '\uE000CODE'

  /**
   * 行内语法 → HTML 片段，只含 strong/em/del/code/a/img/br。
   * @param source - 原始文本（未转义）。
   */
  function renderInline(source) {
    const slots = []
    // 先转义，再插标签：后续替换只处理我们自己生成的标记，模型文本不可能变成标签。
    let text = escapeHtml(source)
    // 行内码先占位，避免里面的 ** 被当成加粗。
    text = text.replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (_whole, _fence, code) => {
      slots.push(`<code>${code.trim()}</code>`)
      return `${CODE_SLOT}${String(slots.length - 1)}\uE000`
    })
    text = text.replace(IMAGE, (whole, alt, url) => {
      const safe = safeUrl(url)
      if (safe === '') return alt
      return `<img src="${escapeHtml(safe)}" alt="${alt}" loading="lazy" decoding="async">`
    })
    text = text.replace(LINK, (whole, label, url) => {
      const safe = safeUrl(url)
      if (safe === '') return label
      const target = safe.startsWith('mailto:') ? '' : ' target="_blank" rel="noopener noreferrer"'
      return `<a href="${escapeHtml(safe)}"${target}>${label}</a>`
    })
    // 中文旁不闭合是常态：宁可宽松匹配，也别让用户看到星号。
    text = text
      .replace(/\*\*(?!\s)([\s\S]*?\S)\*\*/g, '<strong>$1</strong>')
      .replace(/__(?!\s)([\s\S]*?\S)__/g, '<strong>$1</strong>')
      .replace(/(^|[^*\w])\*(?!\s)([^*\n]*?\S)\*(?!\*)/g, '$1<em>$2</em>')
      .replace(/~~([\s\S]*?\S)~~/g, '<del>$1</del>')
      .replace(/ {2,}\n|\\\n/g, '<br>')
    return text.replace(/\uE000CODE(\d+)\uE000/g, (_whole, index) => slots[Number(index)])
  }

  /* ------------------------------------------------------------------
   * 块
   * ---------------------------------------------------------------- */

  const FENCE = /^( {0,3})(`{3,}|~{3,})[ \t]*([^\s`]*)/
  const HEADING = /^( {0,3})(#{1,6})[ \t]+(.*)$/
  const RULE = /^ {0,3}(?:-{3,}|\*{3,}|_{3,})[ \t]*$/
  const QUOTE = /^ {0,3}>[ \t]?/
  const LIST_ITEM = /^(\s*)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/
  const TASK = /^\[([ xX])\][ \t]+/
  const TABLE_DELIM = /^\s*\|?(?:\s*:?-{1,}:?\s*\|)+\s*:?-{1,}:?\s*\|?\s*$/

  const isTableDelimiter = line => line.includes('-') && TABLE_DELIM.test(line)

  /** 统一换行后再切行：CRLF 归一只能有一次口径。 */
  const splitLines = text => text.replace(/\r\n?/g, '\n').split('\n')

  /** 表格行 → 单元格；`\|` 是转义竖线，不是分隔。 */
  function splitRow(line) {
    let row = line.trim()
    if (row.startsWith('|')) row = row.slice(1)
    if (row.endsWith('|') && !row.endsWith('\\|')) row = row.slice(0, -1)
    const cells = []
    let buffer = ''
    for (let index = 0; index < row.length; index += 1) {
      const char = row[index]
      if (char === '\\' && row[index + 1] === '|') {
        buffer += '|'
        index += 1
        continue
      }
      if (char === '|') {
        cells.push(buffer.trim())
        buffer = ''
        continue
      }
      buffer += char
    }
    cells.push(buffer.trim())
    return cells
  }

  const alignments = delimLine => splitRow(delimLine).map(cell => {
    const left = cell.startsWith(':')
    const right = cell.endsWith(':')
    if (left && right) return 'center'
    if (right) return 'right'
    if (left) return 'left'
    return null
  })

  /**
   * 文本 → 块数组。`key` 是块在文档里的发射序号路径，追加文本不会改动已有 key。
   * @param text - 累积全文。
   * @param prefix - 嵌套（引用、列表项）时的 key 前缀。
   */
  function parseBlocks(text, prefix = '') {
    return parseLines(splitLines(text), prefix, 0, []).blocks
  }

  /**
   * 从 `startCursor` 行继续解析，`blocks` 里已解析的块原样保留（key 按序号续接）。
   * @returns `{ blocks, lastStart }`；`lastStart` 是最后一个块的首行，增量重解析从这里开始。
   */
  function parseLines(lines, prefix, startCursor, blocks) {
    let cursor = startCursor
    let lastStart = startCursor
    const emit = block => {
      block.key = `${prefix}${String(blocks.length)}`
      blocks.push(block)
    }

    while (cursor < lines.length) {
      const line = lines[cursor]
      if (line.trim() === '') {
        cursor += 1
        continue
      }
      lastStart = cursor

      const fence = FENCE.exec(line)
      if (fence !== null) {
        const marker = fence[2][0]
        const minimum = fence[2].length
        const indent = fence[1].length
        const body = []
        let index = cursor + 1
        let closed = false
        while (index < lines.length) {
          const closing = new RegExp(`^ {0,3}\\${marker}{${String(minimum)},}[ \\t]*$`).test(lines[index])
          if (closing) {
            closed = true
            index += 1
            break
          }
          body.push(lines[index].slice(Math.min(indent, lines[index].length - lines[index].trimStart().length)))
          index += 1
        }
        emit({ kind: 'code', lang: fence[3].toLowerCase(), code: body.join('\n'), closed })
        cursor = index
        continue
      }

      const heading = HEADING.exec(line)
      if (heading !== null) {
        emit({ kind: 'heading', depth: heading[2].length, text: heading[3].replace(/\s+#+\s*$/, '').trim() })
        cursor += 1
        continue
      }

      if (RULE.test(line)) {
        emit({ kind: 'hr' })
        cursor += 1
        continue
      }

      if (QUOTE.test(line)) {
        const inner = []
        let index = cursor
        while (index < lines.length && (QUOTE.test(lines[index]) || lines[index].trim() === '')) {
          if (lines[index].trim() === '' && !QUOTE.test(lines[index + 1] ?? '')) break
          inner.push(lines[index].replace(QUOTE, ''))
          index += 1
        }
        emit({ kind: 'quote', children: parseBlocks(inner.join('\n'), `${prefix}${String(blocks.length)}.`) })
        cursor = index
        continue
      }

      if (line.includes('|') && isTableDelimiter(lines[cursor + 1] ?? '')) {
        const align = alignments(lines[cursor + 1])
        const header = splitRow(line)
        const rows = []
        let index = cursor + 2
        while (index < lines.length && lines[index].trim() !== '' && lines[index].includes('|')) {
          rows.push(splitRow(lines[index]))
          index += 1
        }
        emit({ kind: 'table', align, header, rows })
        cursor = index
        continue
      }

      if (LIST_ITEM.test(line)) {
        const parsed = parseList(lines, cursor, blocks.length, prefix)
        emit(parsed.block)
        cursor = parsed.next
        continue
      }

      const paragraph = []
      let index = cursor
      while (index < lines.length) {
        const current = lines[index]
        if (current.trim() === '') break
        const startsBlock = FENCE.test(current) || HEADING.test(current) || RULE.test(current) ||
          QUOTE.test(current) || LIST_ITEM.test(current)
        if (index > cursor && startsBlock) break
        if (index > cursor && current.includes('|') && isTableDelimiter(lines[index + 1] ?? '')) break
        paragraph.push(current)
        index += 1
      }
      emit({ kind: 'p', text: paragraph.join('\n') })
      cursor = index
    }
    return { blocks, lastStart }
  }

  /**
   * 列表：同级多行、嵌套、松散/紧凑、任务标记、有序起始值。
   * @returns `{ block, next }`，`next` 是列表之后的行号。
   */
  function parseList(lines, startIndex, blockIndex, prefix) {
    const first = LIST_ITEM.exec(lines[startIndex])
    const baseIndent = first[1].length
    const ordered = first[2].endsWith('.') || first[2].endsWith(')')
    const start = ordered ? Number(first[2].replace(/[.)]$/, '')) : 1
    const items = []
    let loose = false
    let cursor = startIndex

    while (cursor < lines.length) {
      const item = LIST_ITEM.exec(lines[cursor])
      if (item === null || item[1].length !== baseIndent) break
      const itemOrdered = item[2].endsWith('.') || item[2].endsWith(')')
      if (itemOrdered !== ordered) break

      const contentIndent = item[1].length + item[2].length + 1
      const body = [item[3]]
      let checked = null
      const task = TASK.exec(item[3])
      if (task !== null) {
        checked = task[1] !== ' '
        body[0] = item[3].slice(task[0].length)
      }
      cursor += 1

      while (cursor < lines.length) {
        const line = lines[cursor]
        if (line.trim() === '') {
          const next = lines[cursor + 1]
          if (next === undefined) {
            cursor += 1
            break
          }
          if (next.trim() === '') {
            cursor += 1
            continue
          }
          if (/^(\s*)/.exec(next)[1].length > baseIndent) {
            body.push('')
            loose = true
            cursor += 1
            continue
          }
          break
        }
        const indent = /^(\s*)/.exec(line)[1].length
        if (indent > baseIndent) {
          body.push(line.slice(Math.min(indent, contentIndent)))
          cursor += 1
          continue
        }
        break
      }

      const children = parseBlocks(body.join('\n'), `${prefix}${String(blockIndex)}.item${String(items.length)}.`)
      if (children.length > 1) loose = true
      items.push({ checked, children })
    }

    return { block: { kind: 'list', ordered, start, loose, items }, next: cursor }
  }

  /**
   * 增量块解析器：流式追加时只重解析最后一个块。
   *
   * 文本以旧文本为前缀时，保留除最后一块外的全部结果，从最后一块的首行继续；
   * 块是行级产物，回调只会让最后一块增长，因此前缀块永远稳定。
   */
  function createBlockParser() {
    let state = { text: null, blocks: [], lastStart: 0 }
    return {
      parse(text) {
        if (state.text !== null && state.blocks.length > 1 && text.startsWith(state.text)) {
          const head = state.blocks.slice(0, -1)
          const next = parseLines(splitLines(text), '', state.lastStart, head)
          state = { text, blocks: next.blocks, lastStart: next.lastStart }
          return state.blocks
        }
        const full = parseLines(splitLines(text), '', 0, [])
        state = { text, blocks: full.blocks, lastStart: full.lastStart }
        return state.blocks
      },
      reset() {
        state = { text: null, blocks: [], lastStart: 0 }
      }
    }
  }

  /* ------------------------------------------------------------------
   * 高亮：五类 token（注释/字符串/数字/关键字/函数名）
   * 语言表用 Map —— 围栏语言是模型写的，`__proto__` 不能命中原型链。
   * ---------------------------------------------------------------- */

  const KEYWORDS = new Map([
    ['python', 'False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda match case nonlocal not or pass raise return try while with yield self'],
    ['javascript', 'as async await break case catch class const continue debugger default delete do else export extends finally for from function if import in instanceof let new of return static super switch this throw try typeof var void while with yield true false null undefined'],
    ['typescript', 'as async await break case catch class const continue declare default delete do else enum export extends finally for from function if implements import in instanceof interface keyof let namespace new of private protected public readonly return static super switch this throw try type typeof var void while with yield true false null undefined never unknown any string number boolean'],
    ['bash', 'if then else elif fi for while do done case esac function return local export echo cd set unset source'],
    ['sql', 'select from where group by order having join left right inner outer on insert into values update set delete create table alter drop index as distinct limit offset union all and or not null is in like between exists'],
    ['json', 'true false null']
  ])

  const STRINGS = new Map([
    ['python', '"""[\\s\\S]*?"""|\'\'\'[\\s\\S]*?\'\'\'|"(?:\\\\.|[^"\\\\])*"|\'(?:\\\\.|[^\'\\\\])*\''],
    ['default', '`(?:\\\\.|[^`\\\\])*`|"(?:\\\\.|[^"\\\\])*"|\'(?:\\\\.|[^\'\\\\])*\'']
  ])

  const COMMENTS = new Map([
    ['python', '#[^\\n]*'],
    ['bash', '#[^\\n]*'],
    ['yaml', '#[^\\n]*'],
    ['sql', '--[^\\n]*'],
    ['default', '//[^\\n]*|/\\*[\\s\\S]*?\\*/']
  ])

  const TOKEN_CLASS = new Map([
    ['com', 't-com'],
    ['str', 't-str'],
    ['num', 't-num'],
    ['kw', 't-kw'],
    ['fn', 't-fn']
  ])

  const patterns = new Map()

  function patternFor(lang) {
    const cached = patterns.get(lang)
    if (cached !== undefined) return cached
    const keywords = (KEYWORDS.get(lang) ?? '').trim()
    const parts = [
      `(?<com>${COMMENTS.get(lang) ?? COMMENTS.get('default')})`,
      `(?<str>${STRINGS.get(lang) ?? STRINGS.get('default')})`,
      '(?<num>\\b\\d+(?:\\.\\d+)?(?:e[+-]?\\d+)?\\b)'
    ]
    if (keywords !== '') {
      const escaped = keywords.split(/\s+/).map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
      parts.push(`(?<kw>\\b(?:${escaped})\\b)`)
    }
    parts.push('(?<fn>\\b[A-Za-z_$][\\w$]*(?=\\s*\\())')
    const entry = new RegExp(parts.join('|'), 'g')
    patterns.set(lang, entry)
    return entry
  }

  /** 代码 → 带 token span 的 HTML；未知语言原样转义（仍然等宽），绝不报错。 */
  function highlight(code, lang) {
    if (!KEYWORDS.has(lang)) return escapeCode(code)
    const pattern = patternFor(lang)
    pattern.lastIndex = 0
    let out = ''
    let last = 0
    let match = pattern.exec(code)
    while (match !== null) {
      if (match.index > last) out += escapeCode(code.slice(last, match.index))
      const groups = match.groups ?? {}
      const kind = Object.keys(groups).find(name => groups[name] !== undefined)
      const text = escapeCode(match[0])
      const className = TOKEN_CLASS.get(kind)
      out += className === undefined ? text : `<span class="${className}">${text}</span>`
      last = match.index + match[0].length
      if (match[0].length === 0) pattern.lastIndex += 1
      match = pattern.exec(code)
    }
    return out + escapeCode(code.slice(last))
  }

  /* ------------------------------------------------------------------
   * 块 → 元素
   * ---------------------------------------------------------------- */

  const make = (tag, className, children) => {
    const node = document.createElement(tag)
    if (className !== undefined && className !== '') node.className = className
    if (children !== undefined) node.append(...[].concat(children))
    return node
  }

  /** 行内片段 → 节点数组（经一个临时 span 解析，正文已转义）。 */
  function inlineNodes(source) {
    const holder = document.createElement('span')
    holder.innerHTML = renderInline(source)
    return [...holder.childNodes]
  }

  /**
   * 代码卡：语言条（sticky）+ 复制按钮 + `pre > code`。
   * 复制取 `pre.textContent`，高亮后的 DOM 也能原样复制。
   */
  function buildCode(block, streaming, write) {
    const card = make('div', 'md-code')
    const banner = make('div', 'md-code-banner')
    const lang = make('span', 'md-code-lang')
    lang.textContent = block.lang === '' ? 'text' : block.lang
    const button = make('button', 'md-code-copy')
    button.type = 'button'
    button.textContent = '复制'
    let timer = null
    const reset = () => {
      clearTimeout(timer)
      timer = globalThis.setTimeout(() => {
        button.textContent = '复制'
        button.dataset.state = 'idle'
      }, 1000)
    }
    button.addEventListener('click', async () => {
      if (button.dataset.state === 'copied' || button.dataset.state === 'failed') return
      let ok = false
      try {
        ok = (await write(block.code)) === true
      } catch {
        ok = false
      }
      button.textContent = ok ? '已复制' : '复制失败'
      button.dataset.state = ok ? 'copied' : 'failed'
      reset()
    })
    banner.append(lang, button)
    const pre = make('pre')
    const code = make('code')
    code.innerHTML = streaming ? escapeHtml(block.code) : highlight(block.code, block.lang)
    pre.append(code)
    card.append(banner, pre)
    return card
  }

  function buildTable(block) {
    const scroll = make('div', 'md-table')
    const table = make('table')
    const headRow = make('tr')
    block.header.forEach((cell, index) => {
      const th = make('th')
      th.innerHTML = renderInline(cell)
      if (block.align[index] !== null) th.style.textAlign = block.align[index]
      headRow.append(th)
    })
    const thead = make('thead', undefined, headRow)
    table.append(thead)
    if (block.rows.length > 0) {
      const tbody = make('tbody')
      for (const row of block.rows) {
        const tr = make('tr')
        for (let index = 0; index < block.header.length; index += 1) {
          const td = make('td')
          td.innerHTML = renderInline(row[index] ?? '')
          if (block.align[index] !== null) td.style.textAlign = block.align[index]
          tr.append(td)
        }
        tbody.append(tr)
      }
      table.append(tbody)
    }
    scroll.append(table)
    return scroll
  }

  function buildList(block, streaming, write) {
    const list = make(block.ordered ? 'ol' : 'ul', block.items.some(item => item.checked !== null) ? 'md-task' : undefined)
    if (block.ordered && block.start !== 1) list.start = block.start
    for (const item of block.items) {
      const li = make('li')
      if (item.checked !== null) {
        const box = make('input')
        box.type = 'checkbox'
        box.checked = item.checked
        box.disabled = true
        li.append(box, ' ')
      }
      const children = item.children
      // 紧凑列表：单项段落拆开，否则每条多一段 16px 间距。
      if (block.loose === false && children.length === 1 && children[0].kind === 'p') {
        li.append(...inlineNodes(children[0].text))
      } else {
        li.append(...children.map(child => buildBlock(child, streaming, write)))
      }
      list.append(li)
    }
    return list
  }

  function buildBlock(block, streaming, write) {
    switch (block.kind) {
      case 'heading': {
        const node = make(`h${String(Math.min(block.depth, 6))}`)
        node.innerHTML = renderInline(block.text)
        return node
      }
      case 'p': {
        const node = make('p')
        node.innerHTML = renderInline(block.text)
        return node
      }
      case 'hr':
        return make('hr')
      case 'quote': {
        const node = make('blockquote')
        for (const child of block.children) node.append(buildBlock(child, streaming, write))
        return node
      }
      case 'list':
        return buildList(block, streaming, write)
      case 'table':
        return buildTable(block)
      case 'code':
        return buildCode(block, streaming, write)
      default:
        return make('div')
    }
  }

  /* ------------------------------------------------------------------
   * 增量渲染器
   * ---------------------------------------------------------------- */

  /**
   * @param container - 承载渲染结果的元素。
   * @param options.write - `(text) => Promise<boolean>` 剪贴板写入器（代码卡复制用）。
   */
  function create(container, options = {}) {
    const write = typeof options.write === 'function' ? options.write : async () => false
    const cache = new Map()
    let order = ''
    let lastText = null
    let lastStreaming = null
    let plain = false
    const parser = createBlockParser()

    const paintPlain = text => {
      // 降级：超长回答不解析，保留原始换行，至少不卡。
      if (plain && lastText === text) return
      plain = true
      cache.clear()
      order = ''
      lastText = text
      parser.reset()
      container.textContent = text
    }

    return {
      /**
       * @param text - 累积全文。
       * @param state.streaming - 是否仍在流式（定稿时会整树重建一次）。
       */
      update(text, state = {}) {
        const streaming = state.streaming === true
        if (text === lastText && streaming === lastStreaming && plain === false) return
        if (text.length > PLAIN_TEXT_LIMIT) {
          lastStreaming = streaming
          paintPlain(text)
          return
        }
        plain = false
        lastText = text
        // 流式 → 定稿：丢掉流式缓存重建一次，避免降级 DOM 留在界面上。
        if (lastStreaming === true && streaming === false) cache.clear()
        lastStreaming = streaming

        const blocks = parser.parse(text)
        const frozen = Math.max(0, blocks.length - UNSTABLE_TAIL)
        const nodes = []
        let changed = false

        for (let index = 0; index < blocks.length; index += 1) {
          const block = blocks[index]
          const unstable = index >= frozen
          let entry = cache.get(block.key)
          if (entry !== undefined && entry.kind !== block.kind) {
            cache.delete(block.key)
            entry = undefined
            changed = true
          }
          if (entry === undefined) {
            entry = { node: buildBlock(block, streaming, write), signature: JSON.stringify(block), kind: block.kind }
            cache.set(block.key, entry)
            changed = true
          } else if (unstable) {
            // 只有尾部块还会变；已冻结的块不参与逐帧比对，避免每帧 JSON 化整篇。
            const signature = JSON.stringify(block)
            if (entry.signature !== signature) {
              entry.node = buildBlock(block, streaming, write)
              entry.signature = signature
              changed = true
            }
          }
          nodes.push(entry.node)
        }

        const nextOrder = blocks.map(block => block.key).join(',')
        if (changed || nextOrder !== order) {
          container.replaceChildren(...nodes)
          order = nextOrder
        }
      },
      destroy() {
        cache.clear()
        parser.reset()
        container.replaceChildren()
      }
    }
  }

  return { create, createBlockParser, parseBlocks, renderInline, highlight, PLAIN_TEXT_LIMIT }
})
