/**
 * Terminal cell width, zero dependency.
 *
 * East Asian Wide/Fullwidth characters occupy two cells; combining marks and
 * variation selectors occupy zero. ANSI SGR sequences are stripped before
 * measuring so styled status text cannot break alignment.
 */
const ANSI = /\u001B\[[0-9;]*m/g

/** Ranges from UAX #11 (East Asian Width) that render double-width. */
const WIDE: readonly [number, number][] = [
  [0x1100, 0x115f],
  [0x2e80, 0x303e],
  [0x3041, 0x33ff],
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xa000, 0xa4cf],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe10, 0xfe19],
  [0xfe30, 0xfe6f],
  [0xff00, 0xff60],
  [0xffe0, 0xffe6],
  [0x1f300, 0x1f64f],
  [0x1f900, 0x1f9ff],
  [0x20000, 0x3fffd],
]

/** Zero-width combining / variation selectors. */
const ZERO: readonly [number, number][] = [
  [0x0300, 0x036f],
  [0x1ab0, 0x1aff],
  [0x1dc0, 0x1dff],
  [0x20d0, 0x20ff],
  [0xfe00, 0xfe0f],
  [0xfe20, 0xfe2f],
]

/** Width of one code point: 0, 1 or 2 cells. */
export function charWidth(codePoint: number): number {
  if (codePoint === 0x200d) return 0 // zero-width joiner
  if (inRanges(codePoint, ZERO)) return 0
  if (inRanges(codePoint, WIDE)) return 2
  return 1
}

/** Visible width of a string, ignoring SGR escapes. */
export function displayWidth(text: string): number {
  let width = 0
  for (const char of text.replace(ANSI, '')) width += charWidth(char.codePointAt(0) ?? 0)
  return width
}

/** Cut a string to `max` cells, appending an ellipsis when truncated. */
export function truncate(text: string, max: number, ellipsis = '…'): string {
  if (max <= 0) return ''
  if (displayWidth(text) <= max) return text
  const budget = Math.max(0, max - displayWidth(ellipsis))
  let out = ''
  let used = 0
  for (const char of text.replace(ANSI, '')) {
    const width = charWidth(char.codePointAt(0) ?? 0)
    if (used + width > budget) break
    out += char
    used += width
  }
  return out + ellipsis
}

/** Hard-wrap by cell width; explicit newlines are preserved. */
export function wrap(text: string, width: number): string[] {
  const limit = Math.max(1, width)
  const lines: string[] = []
  for (const paragraph of text.split('\n')) {
    if (paragraph === '') {
      lines.push('')
      continue
    }
    let line = ''
    let used = 0
    for (const char of paragraph) {
      const charCells = charWidth(char.codePointAt(0) ?? 0)
      if (used + charCells > limit && line !== '') {
        lines.push(line)
        line = ''
        used = 0
      }
      line += char
      used += charCells
    }
    lines.push(line)
  }
  return lines
}

/** Tail of `text` that fits `width`, for previews. */
export function tailFit(text: string, width: number): string {
  const lines = wrap(text, width)
  return lines.slice(-1)[0] ?? ''
}

function inRanges(value: number, ranges: readonly [number, number][]): boolean {
  for (const [start, end] of ranges) if (value >= start && value <= end) return true
  return false
}
