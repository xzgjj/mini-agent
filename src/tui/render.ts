/**
 * Screen composition: transcript entries (scrollback) and the live region
 * (status + streaming preview + input box + hint). Pure string functions;
 * the app owns cursor movement and all writes.
 *
 * Geometry is computed once in `layoutLive` and returned together with the
 * cursor cell, so the painter and the cursor placement can never drift apart
 * (the 0.4 bug that hid the input line).
 */
import { displayWidth, truncate, wrap } from './width.ts'
import { formatMarkdown } from './markdown.ts'

export type EntryRole = 'user' | 'assistant' | 'tool' | 'system'

export interface TuiEntry {
  role: EntryRole
  text: string
}

export interface StatusView {
  model: string
  permission: string
  tokens: number
  session: string
  cwd: string
  busy: boolean
}

/** `/model` picker shown in place of the input box. */
interface MenuView {
  title: string
  items: string[]
  index: number
}

interface LiveView {
  status: StatusView
  streaming: string
  input: string
  cursor: number
  overlay: string | null
  hint: string
  menu?: MenuView | null
}

/** Lines plus where the terminal cursor belongs (row is 0-based in `lines`). */
interface LiveLayout {
  lines: string[]
  cursor: { row: number; column: number } | null
}

const RESET = '\u001B[0m'
const DIM = '\u001B[2m'
const BOLD = '\u001B[1m'
const INVERSE = '\u001B[7m'
const CYAN = '\u001B[36m'

/** Render one committed message for scrollback. */
export function formatEntry(entry: TuiEntry, width: number): string[] {
  const inner = Math.max(1, width - 2)
  if (entry.role === 'assistant') {
    // 回答走 Markdown：标题加粗、列表换符、代码块加语言条，正文仍是等宽行。
    return formatMarkdown(entry.text, inner).map((line, index) => `${index === 0 ? `${BOLD}⏺${RESET} ` : '  '}${line}`)
  }
  const body = wrap(entry.text, inner)
  switch (entry.role) {
    case 'user':
      return body.map((line, index) => `${CYAN}${index === 0 ? '› ' : '  '}${line}${RESET}`)
    case 'tool':
      return [`${DIM}  ⎿ ${truncate(entry.text, Math.max(1, width - 4))}${RESET}`]
    case 'system':
      return body.map(line => `${DIM}  ! ${line}${RESET}`)
  }
}

/** Status bar; inverse video keeps it visible without a border. */
export function renderStatus(status: StatusView, width: number): string {
  const left = `${status.busy ? '●' : '○'} mini-agent · ${status.model}`
  const right = `${status.permission} · ${String(status.tokens)} tok · ${status.session || 'new'} · ${baseName(status.cwd)}`
  const gap = Math.max(1, width - displayWidth(left) - displayWidth(right) - 2)
  const line = ` ${left}${' '.repeat(gap)}${right} `
  return `${INVERSE}${truncate(line, width)}${RESET}`
}

/** Input text wrapped to `max` cells, clamped to `maxRows` visual rows. */
interface InputBox {
  lines: string[]
  row: number
  column: number
}

/**
 * Multi-line input box. Explicit newlines and soft wraps both become rows;
 * the window scrolls so the cursor row is always the last visible one at worst.
 */
export function inputBox(input: string, cursor: number, max: number, maxRows = 6): InputBox {
  const limit = Math.max(1, max)
  const clamped = Math.max(0, Math.min(cursor, input.length))
  const prefix = wrap(input.slice(0, clamped), limit)
  let row = prefix.length - 1
  let column = displayWidth(prefix[row] ?? '')
  const all = wrap(input, limit)
  // A caret at the right edge needs its own visual row: the terminal would wrap,
  // and CHA beyond the last column is undefined.
  if (column >= limit) {
    row += 1
    column = 0
  }
  while (all.length <= row) all.push('')
  const height = Math.max(1, maxRows)
  const offset = Math.max(0, row - height + 1)
  const visible = all.slice(offset, offset + height)
  return { lines: visible, row: row - offset, column }
}

/** Horizontal single-line window; kept for the status/hint previews and tests. */
export function inputWindow(input: string, cursor: number, max: number): { text: string; column: number } {
  const limit = Math.max(1, max)
  let start = 0
  let head = 0 // cells before `start`
  let before = 0 // cells between start and cursor
  let total = 0
  let cursorCell = 0
  for (let index = 0; index < input.length; index += 1) {
    const cells = displayWidth(input[index]!)
    if (index < cursor) before += cells
    if (index === cursor) cursorCell = total
    total += cells
  }
  // Move the window right until the cursor fits.
  while (cursorCell - head >= limit - 1 && start < input.length) {
    head += displayWidth(input[start]!)
    start += 1
  }
  // Trim the tail to the remaining cells.
  let text = ''
  let used = 0
  for (const char of input.slice(start)) {
    const cells = displayWidth(char)
    if (used + cells > limit) break
    text += char
    used += cells
  }
  return { text, column: cursorCell - head }
}

/** Full live region: geometry and cursor in one pass. */
export function layoutLive(view: LiveView, width: number, rows: number): LiveLayout {
  const bodyWidth = Math.max(1, width - 2)
  const menu = view.menu ?? null
  const input = inputBox(view.input, view.cursor, bodyWidth, Math.min(6, Math.max(1, rows - 4)))
  const bodyHeight = menu === null ? (view.overlay === null ? input.lines.length : 1) : Math.min(8, menu.items.length) + 1
  const streamRows = Math.max(0, Math.min(8, rows - 4 - bodyHeight))
  const lines: string[] = [renderStatus(view.status, width)]
  let streamCount = 0
  if (view.streaming !== '' && streamRows > 0) {
    const wrapped = wrap(view.streaming, Math.max(1, width - 1))
    const shown = wrapped.slice(-streamRows)
    for (const line of shown) lines.push(` ${line}`)
    streamCount = shown.length
  }
  lines.push(`${DIM}${'─'.repeat(Math.max(1, width))}${RESET}`)
  let cursor: LiveLayout['cursor'] = null
  if (menu !== null) {
    lines.push(...menuLines(menu, width))
  } else if (view.overlay !== null) {
    lines.push(`${BOLD}${truncate(` ${view.overlay}`, width)}${RESET}`)
  } else {
    input.lines.forEach((line, index) => {
      lines.push(`${CYAN}${index === 0 ? '› ' : '  '}${RESET}${line}`)
    })
    cursor = { row: 1 + streamCount + 1 + input.row, column: 3 + input.column }
  }
  lines.push(`${DIM}${truncate(` ${view.hint}`, width)}${RESET}`)
  return { lines, cursor }
}

/** Historic API: the live region lines only. */
export function renderLive(view: LiveView, width: number, rows: number): string[] {
  return layoutLive(view, width, rows).lines
}

/**
 * Join rows for a raw-mode terminal. CRLF is mandatory: a bare LF keeps the
 * previous column, which is what garbled the 0.4 frame (text growing on the
 * right edge, rows drifting left).
 */
export function frameText(lines: readonly string[]): string {
  return lines.join('\r\n')
}

/**
 * Escape sequence that erases the live region from wherever the cursor sits.
 * `cursorUp` rows are below the cursor (the input box), so it walks back down
 * first; skipping that step shifts the whole frame one row up per repaint.
 */
export function clearSequence(lastHeight: number, cursorUp: number): string {
  if (lastHeight <= 0) return ''
  const down = cursorUp > 0 ? `\u001B[${String(cursorUp)}B\r` : ''
  const up = lastHeight > 1 ? `\u001B[${String(lastHeight - 1)}A` : ''
  return `${down}${up}\r\u001B[J`
}

/** Menu title plus a scrolling window of items; the selected row is inverted. */
function menuLines(menu: MenuView, width: number): string[] {
  const lines: string[] = [`${BOLD}${truncate(` ${menu.title}`, width)}${RESET}`]
  const height = Math.min(8, menu.items.length)
  const offset = Math.max(0, Math.min(menu.index - height + 1, menu.items.length - height))
  for (let index = offset; index < offset + height; index += 1) {
    const item = truncate(`   ${menu.items[index] ?? ''}`, width)
    lines.push(index === menu.index ? `${INVERSE}${item}${RESET}` : ` ${item}`)
  }
  return lines
}

/** Last path segment, for the status bar. */
export function baseName(path: string): string {
  const normalized = path.replaceAll('\\', '/').replace(/\/+$/, '')
  return normalized.slice(normalized.lastIndexOf('/') + 1) || normalized
}
