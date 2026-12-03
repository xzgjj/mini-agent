/**
 * Screen composition: transcript entries (scrollback) and the live region
 * (status + streaming preview + input). Pure string functions; the app owns
 * cursor movement.
 */
import { displayWidth, truncate, wrap } from './width.ts'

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

interface LiveView {
  status: StatusView
  streaming: string
  input: string
  cursor: number
  overlay: string | null
  hint: string
}

const RESET = '\u001B[0m'
const DIM = '\u001B[2m'
const BOLD = '\u001B[1m'
const INVERSE = '\u001B[7m'
const CYAN = '\u001B[36m'

/** Render one committed message for scrollback. */
export function formatEntry(entry: TuiEntry, width: number): string[] {
  const body = wrap(entry.text, Math.max(1, width - 2))
  switch (entry.role) {
    case 'user':
      return body.map((line, index) => `${CYAN}${index === 0 ? '› ' : '  '}${line}${RESET}`)
    case 'assistant':
      return body.map((line, index) => `${index === 0 ? `${BOLD}⏺${RESET} ` : '  '}${line}`)
    case 'tool':
      return [`${DIM}  ⎿ ${truncate(entry.text, Math.max(1, width - 4))}${RESET}`]
    case 'system':
      return body.map(line => `${DIM}  ! ${line}${RESET}`)
  }
}

/** Status bar; inverse video keeps it visible without a border. */
export function renderStatus(status: StatusView, width: number): string {
  const left = `${status.busy ? '●' : '○'} dsh-min · ${status.model}`
  const right = `${status.permission} · ${String(status.tokens)} tok · ${status.session || 'new'} · ${baseName(status.cwd)}`
  const gap = Math.max(1, width - displayWidth(left) - displayWidth(right) - 2)
  const line = ` ${left}${' '.repeat(gap)}${right} `
  return `${INVERSE}${truncate(line, width)}${RESET}`
}

/** Horizontal input window that keeps the cursor visible. */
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

/** Live region lines; never taller than `rows - 1`. */
export function renderLive(view: LiveView, width: number, rows: number): string[] {
  const lines: string[] = [renderStatus(view.status, width)]
  const streamRows = Math.max(0, Math.min(8, rows - 6))
  if (view.streaming !== '') {
    const wrapped = wrap(view.streaming, Math.max(1, width - 1))
    for (const line of wrapped.slice(-streamRows)) lines.push(` ${line}`)
  }
  lines.push(`${DIM}${'─'.repeat(Math.max(1, width))}${RESET}`)
  if (view.overlay !== null) {
    lines.push(`${BOLD}${truncate(` ${view.overlay}`, width)}${RESET}`)
  } else {
    const window = inputWindow(view.input, view.cursor, Math.max(1, width - 2))
    lines.push(`${CYAN}› ${RESET}${window.text}`)
  }
  lines.push(`${DIM}${truncate(` ${view.hint}`, width)}${RESET}`)
  return lines
}

/** Last path segment, for the status bar. */
export function baseName(path: string): string {
  const normalized = path.replaceAll('\\', '/').replace(/\/+$/, '')
  return normalized.slice(normalized.lastIndexOf('/') + 1) || normalized
}
