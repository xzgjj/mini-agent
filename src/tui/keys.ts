/**
 * Raw-mode key decoder. Pure: bytes in, semantic keys out, so editing behavior
 * is unit-testable without a terminal.
 */
export type Key =
  | { type: 'text'; text: string }
  | { type: 'enter' }
  | { type: 'newline' }
  | { type: 'backspace' }
  | { type: 'delete' }
  | { type: 'left' }
  | { type: 'right' }
  | { type: 'up' }
  | { type: 'down' }
  | { type: 'home' }
  | { type: 'end' }
  | { type: 'ctrl-c' }
  | { type: 'ctrl-d' }
  | { type: 'ctrl-l' }
  | { type: 'ctrl-u' }
  | { type: 'ctrl-w' }
  | { type: 'shift-tab' }
  | { type: 'tab' }
  | { type: 'escape' }
  | { type: 'paste'; text: string }

const CSI: Readonly<Record<string, Key['type']>> = {
  A: 'up',
  B: 'down',
  C: 'right',
  D: 'left',
  H: 'home',
  F: 'end',
}

/** Decode one chunk into keys; unknown CSI sequences are dropped. */
export function decodeKeys(chunk: string): Key[] {
  const keys: Key[] = []
  let index = 0
  while (index < chunk.length) {
    const char = chunk[index]!
    if (char === '\u001B') {
      if (chunk.startsWith('\u001B[200~', index)) {
        const end = chunk.indexOf('\u001B[201~', index + 6)
        const text = end === -1 ? chunk.slice(index + 6) : chunk.slice(index + 6, end)
        keys.push({ type: 'paste', text })
        index = end === -1 ? chunk.length : end + 6
        continue
      }
      const next = chunk[index + 1]
      if (next === '[') {
        let cursor = index + 2
        while (cursor < chunk.length) {
          const code = chunk.charCodeAt(cursor)
          if (code >= 0x20 && code <= 0x3f) cursor += 1
          else break
        }
        const final = chunk[cursor]
        const params = chunk.slice(index + 2, cursor)
        if (final === '~') {
          if (params === '3') keys.push({ type: 'delete' })
          else if (params === '1' || params === '7') keys.push({ type: 'home' })
          else if (params === '4' || params === '8') keys.push({ type: 'end' })
        } else if (final === 'Z' && params === '') {
          keys.push({ type: 'shift-tab' })
        } else if (final !== undefined) {
          const mapped = CSI[final]
          if (mapped !== undefined) keys.push({ type: mapped } as Key)
        }
        index = cursor + 1
        continue
      }
      keys.push({ type: 'escape' })
      index += 1
      continue
    }
    index += 1
    switch (char) {
      case '\r':
        keys.push({ type: 'enter' })
        break
      case '\t':
        keys.push({ type: 'tab' })
        break
      case '\n':
        keys.push({ type: 'newline' })
        break
      case '\u007F':
      case '\b':
        keys.push({ type: 'backspace' })
        break
      case '\u0003':
        keys.push({ type: 'ctrl-c' })
        break
      case '\u0004':
        keys.push({ type: 'ctrl-d' })
        break
      case '\u000C':
        keys.push({ type: 'ctrl-l' })
        break
      case '\u0015':
        keys.push({ type: 'ctrl-u' })
        break
      case '\u0017':
        keys.push({ type: 'ctrl-w' })
        break
      default: {
        const code = char.codePointAt(0) ?? 0
        if (code < 0x20) break // other control keys are ignored
        keys.push({ type: 'text', text: char })
      }
    }
  }
  return keys
}
