/**
 * Zero-dependency TUI.
 *
 * Layout follows the DSH hierarchy: status bar, streaming preview, input,
 * hint. Committed messages go to normal scrollback (no alternate buffer), so
 * terminal history and copy/paste keep working. Redraw is a single cursor-up
 * + erase + write of the live region.
 */
import type { ParsedArgs } from '../cli/args.ts'
import { createContext } from '../cli/context.ts'
import { describeError } from '../runtime/errors.ts'
import { runLoop, type LoopEvent } from '../runtime/loop.ts'
import type { ChatMessage, PermissionMode } from '../runtime/types.ts'
import { decodeKeys, type Key } from './keys.ts'
import { formatEntry, inputWindow, renderLive, type StatusView, type TuiEntry } from './render.ts'
import { wrap } from './width.ts'

const HELP = [
  '/new 新会话  /model 当前模型  /session 会话 id',
  '/permission ask|allow|deny  /clear 清屏  /exit 退出',
  'Enter 发送 · Ctrl+J 换行 · ↑↓ 历史 · Ctrl+C 取消/退出',
].join('\n')

/** One running terminal app. */
class TuiApp {
  private readonly out = process.stdout
  private readonly input = process.stdin
  private readonly context: Awaited<ReturnType<typeof createContext>>
  private readonly entries: TuiEntry[] = []
  private messages: ChatMessage[] = []
  private streaming = ''
  private text = ''
  private cursor = 0
  private history: string[] = []
  private historyIndex = 0
  private overlay: { prompt: string; resolve: (value: boolean) => void } | null = null
  private busy = false
  private tokens = 0
  private sessionId = ''
  private permission: PermissionMode
  private lastHeight = 0
  private paintTimer: NodeJS.Timeout | null = null
  private abort: AbortController | null = null
  private closed = false
  private finish: (() => void) | null = null

  constructor(
    context: Awaited<ReturnType<typeof createContext>>,
    parsed: ParsedArgs,
  ) {
    this.context = context
    this.permission = parsed.flags.has('yolo') ? 'allow' : context.config.permission
  }

  /** Boot the screen and enter the read loop. */
  async run(): Promise<void> {
    const meta = await this.context.store.create({ cwd: this.context.cwd, model: this.context.config.model.model })
    this.sessionId = meta.id
    this.messages = [this.context.system]
    this.entries.push({
      role: 'system',
      text: `dsh-min ${this.context.config.model.model} · ${this.context.cwd}\n${HELP}`,
    })
    this.input.setRawMode(true)
    this.input.resume()
    this.input.setEncoding('utf8')
    this.out.write('\u001B[?25h')
    this.paint()
    this.input.on('data', (chunk: string) => this.onData(chunk))
    this.out.on('resize', () => this.repaint())
    await new Promise<void>(resolve => {
      this.finish = resolve
      this.input.on('close', resolve)
      this.input.on('end', resolve)
    })
    this.shutdown()
  }

  /** Decode one chunk and apply each key. */
  private onData(chunk: string): void {
    for (const key of decodeKeys(chunk)) this.apply(key)
  }

  private apply(key: Key): void {
    if (key.type === 'ctrl-c') {
      if (this.overlay !== null) return this.answer(false)
      if (this.busy) {
        this.abort?.abort()
        return
      }
      this.exit()
      return
    }
    if (this.overlay !== null) {
      if (key.type === 'text' || key.type === 'paste') {
        const value = key.text.trim().toLowerCase()
        if (value === 'y' || value === 'yes') this.answer(true)
        else if (value === 'n' || value === 'no') this.answer(false)
      } else if (key.type === 'enter') this.answer(false)
      else if (key.type === 'escape') this.answer(false)
      return
    }
    switch (key.type) {
      case 'enter':
        void this.submit()
        return
      case 'newline':
        this.insert('\n')
        return
      case 'text':
        this.insert(key.text)
        return
      case 'paste':
        this.insert(key.text)
        return
      case 'backspace':
        this.deleteBefore()
        return
      case 'delete':
        this.deleteAfter()
        return
      case 'left':
        this.cursor = prevIndex(this.inputValue(), this.cursor)
        break
      case 'right':
        this.cursor = nextIndex(this.inputValue(), this.cursor)
        break
      case 'home':
        this.cursor = 0
        break
      case 'end':
        this.cursor = this.inputValue().length
        break
      case 'up':
        this.recall(-1)
        break
      case 'down':
        this.recall(1)
        break
      case 'ctrl-u':
        this.setInput('', 0)
        break
      case 'ctrl-w':
        this.deleteWord()
        break
      case 'ctrl-l':
        this.out.write('\u001B[2J\u001B[H')
        this.lastHeight = 0
        break
      case 'ctrl-d':
        if (this.inputValue() === '') {
          this.exit()
          return
        }
        this.deleteAfter()
        return
      default:
        break
    }
    this.paint()
  }

  private inputValue(): string {
    return this.text
  }

  private setInput(value: string, cursor = value.length): void {
    this.text = value
    this.cursor = Math.max(0, Math.min(cursor, value.length))
  }

  private insert(value: string): void {
    this.text = this.text.slice(0, this.cursor) + value + this.text.slice(this.cursor)
    this.cursor += value.length
  }

  private deleteBefore(): void {
    const start = prevIndex(this.text, this.cursor)
    this.text = this.text.slice(0, start) + this.text.slice(this.cursor)
    this.cursor = start
  }

  private deleteAfter(): void {
    const end = nextIndex(this.text, this.cursor)
    this.text = this.text.slice(0, this.cursor) + this.text.slice(end)
  }

  private deleteWord(): void {
    let start = this.cursor
    while (start > 0 && /\s/.test(this.text[start - 1] ?? '')) start -= 1
    while (start > 0 && !/\s/.test(this.text[start - 1] ?? '')) start -= 1
    this.text = this.text.slice(0, start) + this.text.slice(this.cursor)
    this.cursor = start
  }

  /** ↑/↓ history recall, preserving the draft at the bottom. */
  private recall(delta: number): void {
    if (this.history.length === 0) return
    this.historyIndex = Math.max(0, Math.min(this.history.length, this.historyIndex + delta))
    const value = this.historyIndex === this.history.length ? '' : this.history[this.historyIndex] ?? ''
    this.setInput(value)
  }

  /** Send the current input as one user turn. */
  private async submit(): Promise<void> {
    if (this.busy) return
    const prompt = this.text.trim()
    if (prompt === '') return
    if (prompt.startsWith('/')) {
      this.command(prompt)
      return
    }
    this.history.push(prompt)
    this.historyIndex = this.history.length
    this.setInput('', 0)
    this.commit({ role: 'user', text: prompt })
    const before = this.messages.length
    this.messages.push({ role: 'user', content: prompt })
    this.busy = true
    this.streaming = ''
    this.paint()

    this.abort = new AbortController()
    try {
      const result = await runLoop({
        provider: this.context.provider,
        messages: this.messages,
        tools: this.context.tools,
        toolContext: {
          cwd: this.context.cwd,
          permission: this.permission,
          confirm: request => this.askPermission(`允许 ${request.tool} · ${request.summary}  [y/N]`),
        },
        signal: this.abort.signal,
        onEvent: (event: LoopEvent) => this.onLoopEvent(event),
      })
      if (this.streaming !== '') this.commit({ role: 'assistant', text: this.streaming })
      this.streaming = ''
      this.tokens = result.usage.totalTokens
      await this.context.store.append(this.sessionId, this.messages.slice(before))
    } catch (error) {
      this.streaming = ''
      this.commit({ role: 'system', text: describeError(error) })
    } finally {
      this.busy = false
      this.abort = null
      this.paint()
    }
  }

  private onLoopEvent(event: LoopEvent): void {
    if (event.type === 'text-delta') {
      this.streaming += event.text
      this.schedulePaint()
    } else if (event.type === 'tool-start') {
      this.commit({ role: 'tool', text: `${event.call.name} ${summarize(event.call.arguments)}` })
    } else if (event.type === 'tool-end' && event.isError) {
      this.commit({ role: 'system', text: event.content.slice(0, 300) })
    } else if (event.type === 'usage') {
      this.tokens = event.usage.totalTokens
    }
  }

  /** Slash commands that do not reach the model. */
  private command(line: string): void {
    const [name, ...rest] = line.split(/\s+/)
    switch (name) {
      case '/exit':
      case '/quit':
        this.exit()
        return
      case '/help':
        this.commit({ role: 'system', text: HELP })
        break
      case '/new':
        void this.newSession()
        return
      case '/model':
        this.commit({ role: 'system', text: `${this.context.config.model.provider}/${this.context.config.model.model} @ ${this.context.config.model.baseUrl}` })
        break
      case '/session':
        this.commit({ role: 'system', text: `会话 ${this.sessionId} · ${this.messages.length} 条消息` })
        break
      case '/permission': {
        const mode = rest[0]
        if (mode === 'ask' || mode === 'allow' || mode === 'deny') {
          this.permission = mode
          this.commit({ role: 'system', text: `审批策略：${mode}` })
        } else {
          this.commit({ role: 'system', text: '用法：/permission ask|allow|deny' })
        }
        break
      }
      case '/clear':
        this.out.write('\u001B[2J\u001B[H')
        this.lastHeight = 0
        break
      default:
        this.commit({ role: 'system', text: `未知命令 ${name}；/help 查看` })
    }
    this.paint()
  }

  private async newSession(): Promise<void> {
    const meta = await this.context.store.create({ cwd: this.context.cwd, model: this.context.config.model.model })
    this.sessionId = meta.id
    this.messages = [this.context.system]
    this.tokens = 0
    this.commit({ role: 'system', text: `新会话 ${meta.id}` })
  }

  /** Overlay approval; resolves exactly once. */
  private askPermission(prompt: string): Promise<boolean> {
    return new Promise<boolean>(resolve => {
      this.overlay = { prompt, resolve }
      this.paint()
    })
  }

  private answer(value: boolean): void {
    const overlay = this.overlay
    this.overlay = null
    overlay?.resolve(value)
    this.paint()
  }

  /** Clear live region, print an entry to scrollback, repaint live. */
  private commit(entry: TuiEntry): void {
    this.entries.push(entry)
    this.clearLive()
    const width = this.columns()
    this.out.write(`${formatEntry(entry, width).join('\n')}\n`)
    this.paint()
  }

  /** Coalesce streaming redraws to a 32 ms frame. */
  private schedulePaint(): void {
    if (this.paintTimer !== null) return
    this.paintTimer = setTimeout(() => {
      this.paintTimer = null
      this.paint()
    }, 32)
  }

  private paint(): void {
    if (this.closed) return
    const width = this.columns()
    const rows = this.rows()
    const status: StatusView = {
      model: this.context.config.model.model,
      permission: this.permission,
      tokens: this.tokens,
      session: this.sessionId,
      cwd: this.context.cwd,
      busy: this.busy,
    }
    const lines = renderLive({
      status,
      streaming: this.streaming,
      input: this.text,
      cursor: this.cursor,
      overlay: this.overlay?.prompt ?? null,
      hint: this.busy ? 'Esc/Ctrl+C 取消 · 工具审批会弹出' : 'Enter 发送 · Ctrl+J 换行 · ↑↓ 历史',
    }, width, rows)
    this.clearLive()
    this.out.write(lines.join('\n'))
    this.lastHeight = lines.length
    this.placeCursor(lines, width)
  }

  private repaint(): void {
    this.clearLive()
    this.paint()
  }

  private clearLive(): void {
    if (this.lastHeight <= 0) return
    if (this.lastHeight > 1) this.out.write(`\u001B[${String(this.lastHeight - 1)}A`)
    this.out.write('\r\u001B[J')
    this.lastHeight = 0
  }

  /** Put the terminal cursor inside the input window. */
  private placeCursor(lines: string[], width: number): void {
    if (this.overlay !== null) return
    const streamLines = this.streaming === ''
      ? 0
      : Math.min(this.streamRows(), wrap(this.streaming, Math.max(1, width - 1)).length)
    const inputRow = 1 + streamLines + 1
    const window = inputWindow(this.text, this.cursor, Math.max(1, width - 2))
    const up = lines.length - 1 - inputRow
    if (up > 0) this.out.write(`\u001B[${String(up)}A`)
    this.out.write(`\u001B[${String(3 + window.column)}G`)
  }

  private exit(): void {
    this.closed = true
    this.input.pause()
    this.shutdown()
  }

  private shutdown(): void {
    if (!this.closed) {
      this.closed = true
      this.input.pause()
    }
    if (this.input.isRaw) this.input.setRawMode(false)
    if (this.paintTimer !== null) clearTimeout(this.paintTimer)
    this.out.write('\u001B[?25h\n')
    this.finish?.()
  }

  private columns(): number {
    return Math.max(20, this.out.columns ?? 80)
  }

  private rows(): number {
    return Math.max(8, this.out.rows ?? 24)
  }

  /** Streaming preview rows; must match `renderLive`'s budget. */
  private streamRows(): number {
    return Math.max(0, Math.min(8, this.rows() - 6))
  }
}

/** Entry point used by `main` when stdin/stdout are TTYs. */
export async function runTui(parsed: ParsedArgs): Promise<number> {
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) return 2
  const context = await createContext(parsed)
  const app = new TuiApp(context, parsed)
  await app.run()
  return 0
}

/** First meaningful field of a tool-argument JSON blob. */
function summarize(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const value = parsed['path'] ?? parsed['command'] ?? ''
    const text = String(value)
    return text.length > 60 ? `${text.slice(0, 57)}...` : text
  } catch {
    return ''
  }
}

/** Previous code-point boundary, so surrogate pairs delete together. */
function prevIndex(text: string, index: number): number {
  if (index <= 0) return 0
  const low = text.charCodeAt(index - 1)
  if (low >= 0xdc00 && low <= 0xdfff && index >= 2) {
    const high = text.charCodeAt(index - 2)
    if (high >= 0xd800 && high <= 0xdbff) return index - 2
  }
  return index - 1
}

/** Next code-point boundary. */
function nextIndex(text: string, index: number): number {
  if (index >= text.length) return text.length
  const high = text.charCodeAt(index)
  if (high >= 0xd800 && high <= 0xdbff && index + 1 < text.length) {
    const low = text.charCodeAt(index + 1)
    if (low >= 0xdc00 && low <= 0xdfff) return index + 2
  }
  return index + 1
}
