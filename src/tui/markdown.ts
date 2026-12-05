/**
 * 终端版 Markdown：把一条回答渲染成可以直接写进滚屏的等宽行。
 *
 * 桌面用 DOM，这里只有字符格子，所以只做「行级还原」：标题加粗、列表换成
 * `•`/序号、代码块加语言条与 dim 正文、行内粗体与行内码着色、表格用竖线拼合。
 * 折行按显示宽度算（CJK 记 2 列），先分段再折行，样式不会被折断。
 */
import { charWidth, displayWidth, wrap } from './width.ts'

const RESET = '\u001B[0m'
const BOLD = '\u001B[1m'
const DIM = '\u001B[2m'
const CYAN = '\u001B[36m'

type Style = 'plain' | 'bold' | 'code' | 'dim'

interface Segment {
  text: string
  style: Style
}

const STYLE_OPEN: Record<Style, string> = {
  plain: '',
  bold: BOLD,
  code: CYAN,
  dim: DIM
}

const FENCE = /^\s{0,3}(```+|~~~+)\s*(\S*)/
const HEADING = /^\s{0,3}(#{1,6})\s+(.*)$/
const RULE = /^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/
const QUOTE = /^\s{0,3}>\s?/
const BULLET = /^(\s*)[-*+]\s+(.*)$/
const ORDERED = /^(\s*)(\d{1,9}[.)])\s+(.*)$/
const TASK = /^\[([ xX])\]\s+(.*)$/
const TABLE_ROW = /^\s*\|.*\|\s*$/
const TABLE_DELIM = /^\s*\|?(?:\s*:?-{1,}:?\s*\|)+\s*:?-{1,}:?\s*\|?\s*$/
/** 只有真出现标记才走渲染：普通散文（含 `-`/`_` 的词）仍走原来的 `wrap`。 */
const MARKER = /(?:^|\n)\s{0,3}(?:#{1,6}\s|[-*+]\s|\d{1,9}[.)]\s|>|\||```|~~~|---)|\*\*|__|~~|`/m

/** 行内语法 → 带样式的分段，按出现顺序拼回原文。 */
function parseInline(line: string): Segment[] {
  const segments: Segment[] = []
  const pattern = /(`+)([^`]+)\1|\*\*(?=\S)([\s\S]*?\S)\*\*|__(?=\S)([\s\S]*?\S)__|~~([\s\S]*?\S)~~|\[([^\]]+)\]\(([^)\s]+)\)/g
  let cursor = 0
  let match = pattern.exec(line)
  while (match !== null) {
    if (match.index > cursor) segments.push({ text: line.slice(cursor, match.index), style: 'plain' })
    if (match[2] !== undefined) segments.push({ text: match[2], style: 'code' })
    else if (match[3] !== undefined) segments.push({ text: match[3], style: 'bold' })
    else if (match[4] !== undefined) segments.push({ text: match[4], style: 'bold' })
    else if (match[5] !== undefined) segments.push({ text: match[5], style: 'dim' })
    else if (match[6] !== undefined) segments.push({ text: match[6], style: 'plain' })
    cursor = match.index + match[0].length
    match = pattern.exec(line)
  }
  if (cursor < line.length) segments.push({ text: line.slice(cursor), style: 'plain' })
  return segments.filter(segment => segment.text !== '')
}

/** 单段按格子切分（只在必须断开时用）。 */
function splitByWidth(text: string, width: number): string[] {
  const parts: string[] = []
  let current = ''
  let used = 0
  for (const char of text) {
    const size = charWidth(char.codePointAt(0) ?? 0)
    if (used + size > width && current !== '') {
      parts.push(current)
      current = ''
      used = 0
    }
    current += char
    used += size
  }
  if (current !== '') parts.push(current)
  return parts
}

/**
 * 分段折行：按显示宽度贪心，优先在空格断开；单段超宽时按字符切。
 * @returns 每行的分段（样式已合并）。
 */
function wrapSegments(segments: Segment[], width: number): Segment[][] {
  const lines: Segment[][] = []
  let line: Segment[] = []
  let used = 0
  const limit = Math.max(1, width)

  const push = (text: string, style: Style): void => {
    const last = line[line.length - 1]
    if (last !== undefined && last.style === style) last.text += text
    else line.push({ text, style })
  }
  const flush = (): void => {
    lines.push(line)
    line = []
    used = 0
  }

  for (const segment of segments) {
    // 空白在折行处丢弃，行首不留悬空空格。
    const words = segment.text.split(/(\s+)/).filter(word => word !== '')
    for (const word of words) {
      const size = displayWidth(word)
      const isSpace = /^\s+$/.test(word)
      if (used + size <= limit) {
        if (!(isSpace && line.length === 0)) push(word, segment.style)
        used += isSpace && line.length === 0 ? 0 : size
        continue
      }
      if (isSpace) {
        flush()
        continue
      }
      if (used > 0) flush()
      if (size <= limit) {
        push(word, segment.style)
        used = size
        continue
      }
      for (const piece of splitByWidth(word, limit)) {
        push(piece, segment.style)
        flush()
      }
    }
  }
  if (line.length > 0 || lines.length === 0) flush()
  return lines
}

/** 一行分段 → 一行 ANSI 文本。 */
function paint(line: Segment[]): string {
  let out = ''
  for (const segment of line) {
    const open = STYLE_OPEN[segment.style]
    out += open === '' ? segment.text : `${open}${segment.text}${RESET}`
  }
  return out.trimEnd()
}

/** 代码块：语言条 + dim 正文，正文不解析行内语法。 */
function formatFence(body: string[], lang: string, width: number): string[] {
  const label = lang === '' ? 'text' : lang
  const lines = [`${DIM}  ┌ ${label}${RESET}`]
  for (const raw of body) {
    for (const piece of wrapSegments([{ text: raw === '' ? ' ' : raw, style: 'dim' }], width - 4)) {
      lines.push(`${DIM}  │ ${RESET}${paint(piece)}`)
    }
  }
  lines.push(`${DIM}  └${RESET}`)
  return lines
}

/** 表格：丢掉分隔行，单元格用竖线拼合，表头加粗。 */
function formatTableRow(line: string, width: number, header: boolean): string[] {
  const cells = line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim())
  const text = cells.join(' │ ')
  const segments: Segment[] = [{ text, style: header ? 'bold' : 'plain' }]
  return wrapSegments(segments, width).map(paint)
}

/**
 * 一条回答 → 终端行。纯文本（没有任何 Markdown 标记）走 `wrap` 原路，行为不变。
 * @param text - 回答原文。
 * @param width - 可用列宽。
 */
export function formatMarkdown(text: string, width: number): string[] {
  if (!MARKER.test(text)) return wrap(text, width)
  const source = text.replace(/\r\n?/g, '\n').split('\n')
  const lines: string[] = []
  for (let index = 0; index < source.length; index += 1) {
    const line = source[index]
    const fence = FENCE.exec(line)
    if (fence !== null) {
      const marker = fence[1][0]
      const closing = new RegExp(`^\\s{0,3}\\${marker}{3,}\\s*$`)
      const body: string[] = []
      index += 1
      while (index < source.length && !closing.test(source[index])) {
        body.push(source[index])
        index += 1
      }
      lines.push(...formatFence(body, fence[2].toLowerCase(), width))
      continue
    }
    if (RULE.test(line) && line.trim() !== '') {
      lines.push(`${DIM}${'─'.repeat(Math.max(1, width))}${RESET}`)
      continue
    }
    const heading = HEADING.exec(line)
    if (heading !== null) {
      const segments: Segment[] = [{ text: heading[2].replace(/\s+#+\s*$/, ''), style: 'bold' }]
      lines.push(...wrapSegments(segments, width).map(paint))
      continue
    }
    if (QUOTE.test(line)) {
      const inner = line.replace(QUOTE, '')
      const segments: Segment[] = [{ text: `│ ${inner}`, style: 'dim' }]
      lines.push(...wrapSegments(segments, width).map(paint))
      continue
    }
    const bullet = BULLET.exec(line)
    if (bullet !== null) {
      const task = TASK.exec(bullet[2])
      const mark = task === null ? '•' : task[1] === ' ' ? '☐' : '☑'
      const rest = task === null ? bullet[2] : task[2]
      const prefix = `${bullet[1]}${mark} `
      lines.push(...wrapSegments([{ text: prefix, style: 'dim' }, ...parseInline(rest)], width).map(paint))
      continue
    }
    const ordered = ORDERED.exec(line)
    if (ordered !== null) {
      const prefix = `${ordered[1]}${ordered[2]} `
      lines.push(...wrapSegments([{ text: prefix, style: 'dim' }, ...parseInline(ordered[3])], width).map(paint))
      continue
    }
    if (TABLE_DELIM.test(line)) continue
    if (TABLE_ROW.test(line)) {
      const header = index + 1 < source.length && TABLE_DELIM.test(source[index + 1])
      lines.push(...formatTableRow(line, width, header))
      continue
    }
    if (line.trim() === '') {
      lines.push('')
      continue
    }
    lines.push(...wrapSegments(parseInline(line), width).map(paint))
  }
  return lines
}
