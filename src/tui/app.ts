/**
 * Zero-dependency TUI.
 *
 * Layout follows the DSH hierarchy: status bar, streaming preview, input box,
 * hint. Committed messages go to normal scrollback (no alternate buffer), so
 * terminal history and copy/paste keep working.
 *
 * Two invariants keep the screen stable (2026-12 fix,见 docs/CLAUDE-CODE-ALIGNMENT.md):
 * 1. every painted line ends with CRLF — a bare LF would keep the previous
 *    column and shred the right edge of the frame;
 * 2. `clearLive` first returns to the bottom row of the live region, because
 *    `paint` leaves the cursor inside the input box for IME anchoring.
 */
import { COMPACT_RATIO, estimateMessagesTokens, formatTokens } from '../runtime/compact.ts'
import { resumeFromCheckpoint } from '../runtime/checkpoint.ts'
import { describeError, isRuntimeError } from '../runtime/errors.ts'
import type { LoopEvent } from '../runtime/loop.ts'
import { isReadOnly, aliasPermission, nextPermission, permissionLabel } from '../runtime/permissions.ts'
import { createProvider, type ChatProvider } from '../runtime/factory.ts'
import { buildSystemPrompt } from '../runtime/system-prompt.ts'
import { executeTool } from '../runtime/tools.ts'
import type { SessionRepository } from '../runtime/repository.ts'
import type { SpillStore } from '../runtime/spill.ts'
import type { ToolRuntime } from '../runtime/tool-runtime.ts'
import { compactTranscript, createTurn, runTurn } from '../runtime/turn.ts'
import { LiveTranscript } from '../runtime/live-transcript.ts'
import { createTurnContext } from '../runtime/turn-context.ts'
import type { ChatMessage, PermissionMode, PlanApproval, TodoItem, ToolContext } from '../runtime/types.ts'
import { textOf } from '../runtime/types.ts'
import { formatGoalStatus, parseGoalCommand } from '../runtime/goal-command.ts'
import { GoalSession, type GoalSessionEvent } from '../runtime/goal-session.ts'
import type { GoalRoundResult } from '../runtime/goal-runner.ts'
import {
  apiKeyFor,
  clearContextWindow,
  configPath,
  effectiveContextWindow,
  effectiveMaxTokens,
  loadConfig,
  modelChoices,
  modelLabel,
  modelMaxTokens,
  modelWindow,
  saveContextWindow,
  saveModel,
  savePermission,
  type ModelChoice,
  type ModelConfig,
  type ReasoningEffort,
  type ResolvedConfig,
} from '../settings/config.ts'
import { decodeKeys, type Key } from './keys.ts'
import { applyFileToken, applySlashToken, atToken, fileItems, slashItems, slashToken, type CompletionItem, type CompletionToken } from './completion.ts'
import { clearSequence, frameText, formatEntry, layoutLive, type StatusView, type TuiEntry } from './render.ts'

const HELP = [
  '/model 切模型  /config 配置  /tools 工具源  /compact 压缩上下文  /context [set N|reset] 用量/窗口  /permission 权限  /goal 目标  /new 新会话  /clear 清屏  /exit 退出',
  'Shift+Tab 权限 · Esc 中断 · Ctrl+C 两次退出 · Ctrl+J 换行',
].join('\n')

const CTRL_C_WINDOW_MS = 1500
const BODY_LIMIT = 400

/**
 * Everything the view needs from the process, declared as a view-owned port.
 *
 * The CLI composition root builds this; `tui/` never imports `cli/**`, so the
 * view can be instantiated (and unit-tested) without argv or a process entry.
 */
export interface TuiContext {
  config: ResolvedConfig
  provider: ChatProvider
  store: SessionRepository
  spill: SpillStore
  cwd: string
  toolRuntime: ToolRuntime
}

/** Flags the view cares about, mapped by `main` from argv. */
export interface TuiOptions {
  /** Session id/prefix to resume, or null for a fresh one. */
  session: string | null
  /** `--yolo`: bypass approvals from the first turn. */
  yolo: boolean
}

/** One running terminal app. */
class TuiApp {
  private readonly out = process.stdout
  private readonly input = process.stdin
  private readonly context: TuiContext
  private readonly options: TuiOptions
  private model: ModelConfig
  private provider: ChatProvider
  private messages: ChatMessage[] = []
  /** Task list mirrored from the session; handed to the next turn as-is. */
  private todos: TodoItem[] = []
  private streaming = ''
  private text = ''
  private cursor = 0
  private history: string[] = []
  private historyIndex = 0
  private overlay: { prompt: string; resolve: (value: boolean) => void } | null = null
  private menu: { choices: ModelChoice[]; index: number } | null = null
  private completion: { kind: 'slash' | 'file'; token: CompletionToken; items: CompletionItem[]; index: number } | null = null
  private completionSeq = 0
  private busy = false
  private tokens = 0
  private sessionId = ''
  /** 1-based ordinal of the next turn; continues across session restores. */
  private turnIndex = 0
  private permission: PermissionMode
  private keyConfigured: boolean
  private contextLimit: number
  private contextWindow: number
  private maxTokensLimit: number
  private maxTokens: number
  private reasoning: ReasoningEffort
  private lastHeight = 0
  private cursorUp = 0
  private ctrlCAt = 0
  private paintTimer: NodeJS.Timeout | null = null
  private abort: AbortController | null = null
  private goalSession: GoalSession | null = null
  private closed = false
  private finish: (() => void) | null = null

  constructor(context: TuiContext, options: TuiOptions) {
    this.context = context
    this.options = options
    this.model = context.config.model
    this.provider = context.provider
    this.permission = options.yolo ? 'allow' : context.config.permission
    this.keyConfigured = context.config.apiKey !== ''
    this.contextLimit = context.config.contextWindowLimit
    this.contextWindow = context.config.contextWindow
    this.maxTokensLimit = context.config.maxTokensLimit
    this.maxTokens = context.config.maxTokens
    this.reasoning = context.config.reasoningEffort
  }

  /** Boot the screen, restore an optional session, then enter the read loop. */
  async run(): Promise<void> {
    const system = await buildSystemPrompt(this.context.cwd, this.permission)
    const resume = this.options.session
    const stored = resume === null ? null : await this.context.store.load(resume)
    if (stored === null) {
      const meta = await this.context.store.create({ cwd: this.context.cwd, model: this.model.model })
      this.sessionId = meta.id
      this.messages = [system]
    } else {
      this.sessionId = stored.meta.id
      this.messages = resumeFromCheckpoint(system, stored.messages, stored.checkpoint)
      // Continue numbering after the persisted ledger; restarting at 1 would
      // collide with stored turn ids and pair stats with the wrong turn.
      this.turnIndex = stored.turnStats.reduce((max, turn) => Math.max(max, turn.turnIndex), 0)
      this.todos = stored.todos
    }
    this.goalSession = this.createGoalSession()
    this.goalSession.load(stored?.goal ?? null)
    this.input.setRawMode(true)
    this.input.resume()
    this.input.setEncoding('utf8')
    this.out.write('\u001B[?25h\u001B[?2004h')
    this.commit({ role: 'system', text: `mini-agent ${this.model.model} · ${this.context.cwd}\n${HELP}` })
    if (stored !== null) {
      this.commit({ role: 'system', text: `已恢复会话 ${stored.meta.id}（${String(stored.messages.length)} 条消息）` })
      for (const message of stored.messages) this.commitStored(message)
    }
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
      this.interrupt()
      return
    }
    this.ctrlCAt = 0
    if (this.completion !== null && this.completionKey(key)) {
      this.paint()
      return
    }
    if (this.menu !== null) {
      this.menuKey(key)
      return
    }
    if (this.overlay !== null) {
      this.overlayKey(key)
      return
    }
    switch (key.type) {
      case 'enter':
        void this.submit()
        return
      case 'newline':
        this.insert('\n')
        break
      case 'text':
      case 'paste':
        this.insert(key.text)
        break
      case 'backspace':
        this.deleteBefore()
        break
      case 'delete':
        this.deleteAfter()
        break
      case 'left':
        this.cursor = prevIndex(this.text, this.cursor)
        break
      case 'right':
        this.cursor = nextIndex(this.text, this.cursor)
        break
      case 'home':
        this.cursor = this.lineStart()
        break
      case 'end':
        this.cursor = this.lineEnd()
        break
      case 'up':
        this.recall(-1)
        break
      case 'down':
        this.recall(1)
        break
      case 'ctrl-u':
        this.deleteLineStart()
        break
      case 'ctrl-w':
        this.deleteWord()
        break
      case 'ctrl-l':
        this.out.write('\u001B[2J\u001B[H')
        this.lastHeight = 0
        this.cursorUp = 0
        break
      case 'ctrl-d':
        if (this.text === '') {
          this.exit()
          return
        }
        this.deleteAfter()
        break
      case 'escape':
        this.onEscape()
        return
      case 'shift-tab':
        this.cyclePermission()
        return
      case 'tab':
        this.refreshCompletion(true)
        break
      default:
        break
    }
    if (key.type === 'text' || key.type === 'paste' || key.type === 'backspace' || key.type === 'delete' || key.type === 'left' || key.type === 'right' || key.type === 'home' || key.type === 'end') {
      this.refreshCompletion()
    }
    this.paint()
  }

  /** Ctrl+C: dismiss, abort, clear, or arm exit — Claude Code's order. */
  private interrupt(): void {
    if (this.completion !== null) {
      this.completion = null
      this.paint()
      return
    }
    if (this.menu !== null) {
      this.menu = null
      this.paint()
      return
    }
    if (this.overlay !== null) {
      this.answer(false)
      return
    }
    if (this.busy) {
      this.abort?.abort()
      return
    }
    const armed = Date.now() - this.ctrlCAt < CTRL_C_WINDOW_MS && this.text === ''
    this.ctrlCAt = Date.now()
    if (this.text !== '') {
      this.setInput('', 0)
      this.commit({ role: 'system', text: '输入已清空 · 再按一次 Ctrl+C 退出（↑ 可取回历史）' })
      return
    }
    if (armed) {
      this.exit()
      return
    }
    this.commit({ role: 'system', text: '再按一次 Ctrl+C 退出（Ctrl+D 也可）' })
  }

  /** Esc: abort a turn, otherwise drop the draft. */
  private onEscape(): void {
    if (this.busy) {
      this.abort?.abort()
      return
    }
    if (this.text !== '') {
      this.setInput('', 0)
      this.paint()
    }
  }

  private overlayKey(key: Key): void {
    if (key.type === 'text' || key.type === 'paste') {
      const value = key.text.trim().toLowerCase()
      if (value === 'y' || value === 'yes') this.answer(true)
      else if (value === 'n' || value === 'no') this.answer(false)
    } else if (key.type === 'enter' || key.type === 'escape') {
      this.answer(false)
    }
  }

  private menuKey(key: Key): void {
    const menu = this.menu
    if (menu === null) return
    if (key.type === 'escape') {
      this.menu = null
      this.paint()
      return
    }
    if (key.type === 'up') menu.index = Math.max(0, menu.index - 1)
    else if (key.type === 'down') menu.index = Math.min(menu.choices.length - 1, menu.index + 1)
    else if (key.type === 'enter') {
      const choice = menu.choices[menu.index]
      this.menu = null
      if (choice !== undefined) void this.applyModel(choice)
      return
    }
    this.paint()
  }

  private setInput(value: string, cursor = value.length): void {
    this.text = value
    this.cursor = Math.max(0, Math.min(cursor, value.length))
    this.completion = null
    this.completionSeq += 1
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

  private lineStart(): number {
    const index = this.text.lastIndexOf('\n', Math.max(0, this.cursor - 1))
    return index === -1 ? 0 : index + 1
  }

  private lineEnd(): number {
    const index = this.text.indexOf('\n', this.cursor)
    return index === -1 ? this.text.length : index
  }

  /** Ctrl+U deletes to the start of the current logical line, like readline. */
  private deleteLineStart(): void {
    const start = this.lineStart()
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

  /** Send the current input as one user turn, a command, or a shell line. */
  private async submit(): Promise<void> {
    if (this.busy) return
    const prompt = this.text.trim()
    if (prompt === '') return
    this.setInput('', 0)
    if (prompt.startsWith('/')) {
      this.command(prompt)
      return
    }
    if (prompt.startsWith('!')) {
      void this.shell(prompt.slice(1).trim())
      return
    }
    this.history.push(prompt)
    this.historyIndex = this.history.length
    this.commit({ role: 'user', text: prompt })
    const self = this
    this.busy = true
    this.streaming = ''
    this.paint()

    this.abort = new AbortController()
    try {
      const toolContext: ToolContext = {
        cwd: this.context.cwd,
        get permission(): PermissionMode {
          return self.permission
        },
        confirm: request => this.askPermission(`允许 ${request.tool} · ${request.summary}  [y/N]`),
        approvePlan: plan => this.approvePlan(plan),
      }
      const outcome = await runTurn({
        context: createTurnContext({
          turn: createTurn({ turnIndex: this.turnIndex + 1, message: prompt }),
          session: this.sessionId,
          cwd: this.context.cwd,
          model: this.model.model,
          permission: self.permission,
        }),
        input: prompt,
        provider: this.provider,
        messages: this.messages,
        tools: () => this.context.toolRuntime.schemas(self.permission),
        toolRuntime: this.context.toolRuntime,
        toolContext,
        signal: this.abort.signal,
        session: {
          id: this.sessionId,
          append: async (session, slice) => { await this.context.store.append(session, slice) },
          appendTurnStats: async (session, stats) => { await this.context.store.appendTurnStats(session, stats) },
          appendError: async (session, input) => { await this.context.store.appendError(session, input) },
          appendTodos: async (session, items) => { await this.context.store.appendTodos(session, items) },
          loadTodos: async session => await this.context.store.loadTodos(session),
        },
        spill: this.context.spill,
        // 任务单跟着回合走；不再每回合从会话文件重新加载一遍。
        todos: this.todos,
        compaction: {
          contextWindow: this.contextWindow,
          persist: async (summary, focus, retained) => {
            await this.context.store.appendCompaction(this.sessionId, { summary, focus, retained })
          },
        },
        hooks: {
          onEvent: (event: LoopEvent) => this.onLoopEvent(event),
          onStats: stats => { this.tokens = stats.usage.totalTokens },
          onCompacting: reason => this.commit({ role: 'system', text: reason }),
          onCompactionError: error => this.commit({ role: 'system', text: `压缩失败，已保留原历史：${describeError(error)}` }),
        },
      })
      this.turnIndex += 1
      // 失败回合可能没建任务单（null），此时保留界面上的旧列表。
      if (outcome.todos !== null) this.todos = [...outcome.todos]
      if (this.streaming !== '') this.commit({ role: 'assistant', text: this.streaming })
      this.streaming = ''
      if (outcome.ok) {
        this.tokens = outcome.usage.totalTokens
        return
      }
      if (isRuntimeError(outcome.error) && outcome.error.code === 'CANCELED') {
        this.commit({ role: 'system', text: '已中断；已完成的内容保留，可直接继续。' })
      } else {
        this.commit({ role: 'system', text: describeError(outcome.error) })
      }
    } finally {
      this.busy = false
      this.abort = null
      this.paint()
      // A human turn yields the single gate; an armed goal resumes from here.
      this.goalSession?.kick()
    }
  }

  /** Bind the goal ledger to the TUI's single busy/abort slot. */
  private createGoalSession(): GoalSession {
    return new GoalSession({
      config: this.context.config.goal,
      hasSession: () => this.sessionId !== '',
      persist: async goal => {
        if (this.sessionId === '') throw new Error('goal requires a session')
        await this.context.store.appendGoal(this.sessionId, goal)
      },
      emit: event => this.onGoalEvent(event),
      todos: () => this.todos,
      isBusy: () => this.busy,
      tryEnter: () => {
        if (this.busy) return null
        this.busy = true
        this.streaming = ''
        this.abort = new AbortController()
        this.paint()
        return this.abort
      },
      leave: controller => {
        if (this.abort !== controller) return
        this.abort = null
        this.busy = false
        this.paint()
      },
      runRound: async (input, signal, onAdmit) => await this.runGoalRound(input, signal, onAdmit),
    })
  }

  /** One auto-continued goal round; the driver already owns `busy` and `abort`. */
  private async runGoalRound(
    input: string,
    signal: AbortSignal,
    onAdmit: () => Promise<void>,
  ): Promise<GoalRoundResult> {
    const self = this
    const turn = createTurn({ turnIndex: this.turnIndex + 1, message: input })
    this.streaming = ''
    this.paint()
    let outcome: Awaited<ReturnType<typeof runTurn>>
    try {
      const toolContext: ToolContext = {
        cwd: this.context.cwd,
        get permission(): PermissionMode {
          return self.permission
        },
        confirm: request => this.askPermission(`允许 ${request.tool} · ${request.summary}  [y/N]`),
        approvePlan: plan => this.approvePlan(plan),
      }
      outcome = await runTurn({
        context: createTurnContext({
          turn,
          session: this.sessionId,
          cwd: this.context.cwd,
          model: this.model.model,
          permission: this.permission,
        }),
        input,
        provider: this.provider,
        messages: this.messages,
        tools: () => this.context.toolRuntime.schemas(self.permission),
        toolRuntime: this.context.toolRuntime,
        toolContext,
        signal,
        session: {
          id: this.sessionId,
          append: async (session, slice) => { await this.context.store.append(session, slice) },
          appendTurnStats: async (session, stats) => { await this.context.store.appendTurnStats(session, stats) },
          appendError: async (session, input) => { await this.context.store.appendError(session, input) },
          appendTodos: async (session, items) => { await this.context.store.appendTodos(session, items) },
          loadTodos: async session => await this.context.store.loadTodos(session),
        },
        spill: this.context.spill,
        todos: this.todos,
        compaction: {
          contextWindow: this.contextWindow,
          persist: async (summary, focus, retained) => {
            await this.context.store.appendCompaction(this.sessionId, { summary, focus, retained })
          },
        },
        hooks: {
          onEvent: event => this.onLoopEvent(event),
          onFirstStep: onAdmit,
          onStats: stats => { this.tokens = stats.usage.totalTokens },
          onCompacting: reason => this.commit({ role: 'system', text: reason }),
          onCompactionError: error => this.commit({ role: 'system', text: `压缩失败，已保留原历史：${describeError(error)}` }),
        },
      })
    } catch (error) {
      this.commit({ role: 'system', text: describeError(error) })
      return {
        ok: false,
        code: isRuntimeError(error) ? error.code : 'INTERNAL',
        message: describeError(error),
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        todos: null,
        toolCalls: 0,
        started: false,
      }
    } finally {
      this.turnIndex += 1
    }
    if (outcome.todos !== null) this.todos = [...outcome.todos]
    if (this.streaming !== '') this.commit({ role: 'assistant', text: this.streaming })
    this.streaming = ''
    this.paint()
    if (outcome.ok) {
      return {
        ok: true,
        usage: outcome.usage,
        todos: outcome.todos,
        toolCalls: outcome.toolCalls,
        started: true,
      }
    }
    this.commit({ role: 'system', text: describeError(outcome.error) })
    return {
      ok: false,
      code: outcome.error.code,
      message: describeError(outcome.error),
      usage: outcome.stats.usage,
      todos: outcome.todos,
      toolCalls: outcome.stats.steps.reduce((total, step) => total + step.toolCalls.length, 0),
      started: outcome.started,
    }
  }

  private onGoalEvent(event: GoalSessionEvent): void {
    if (event.type === 'goal-round') this.commit({ role: 'system', text: `目标第 ${String(event.round)} 轮` })
    else if (event.type === 'goal-warning') this.commit({ role: 'system', text: event.message })
    else if (event.type === 'goal-end') this.commit({ role: 'system', text: formatGoalStatus(event.goal) })
  }

  /** `!cmd`: run a shell line directly; output joins the transcript context. */
  private async shell(command: string): Promise<void> {
    if (command === '') return
    this.commit({ role: 'user', text: `! ${command}` })
    if (isReadOnly(this.permission)) {
      this.commit({ role: 'system', text: 'plan 模式只读：请先按 Shift+Tab 切出 plan 再执行命令。' })
      return
    }
    this.busy = true
    this.paint()
    let content = ''
    try {
      const result = await executeTool('bash', JSON.stringify({ command }), {
        cwd: this.context.cwd,
        permission: this.permission,
        confirm: request => this.askPermission(`允许 ${request.tool} · ${request.summary}  [y/N]`),
      })
      content = textOf(result.content).slice(0, BODY_LIMIT)
    } catch (error) {
      content = describeError(error)
    } finally {
      this.busy = false
    }
    this.messages.push({ role: 'user', content: `! ${command}\n${content}` })
    this.commit({ role: 'tool', text: content })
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
    } else if (event.type === 'stall-warning') {
      this.commit({ role: 'system', text: event.message })
    }
  }

  /** Slash commands that never reach the model. */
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
      case '/goal':
        void this.runGoalCommand(line.slice('/goal'.length).trim())
        return
      case '/new':
        void this.newSession()
        return
      case '/model':
        if (rest.length === 0) {
          this.openModelMenu()
          return
        }
        void this.switchModel(rest.join(' '))
        return
      case '/config':
        this.showConfig()
        break
      case '/compact':
        void this.compactRun('手动压缩', rest.join(' '))
        return
      case '/context':
        this.contextCommand(rest)
        return
      case '/session':
        this.commit({ role: 'system', text: `会话 ${this.sessionId} · ${String(this.messages.length)} 条消息` })
        break
      case '/tools':
        this.showTools()
        break
      case '/permission':
        this.setPermission(rest[0])
        break
      case '/clear':
        this.out.write('\u001B[2J\u001B[H')
        this.lastHeight = 0
        this.cursorUp = 0
        break
      default:
        this.commit({ role: 'system', text: `未知命令 ${name}；/help 查看` })
    }
    this.paint()
  }

  /** `/context [set N|reset]`; the switch delegates so it stays flat. */
  private contextCommand(rest: readonly string[]): void {
    if (rest[0] === 'set') {
      void this.setContext(rest[1])
      return
    }
    if (rest[0] === 'reset') {
      void this.resetContext()
      return
    }
    this.showContext()
    this.paint()
  }

  private showConfig(): void {
    const rows = [
      `provider    ${this.model.provider}`,
      `model       ${this.model.model} (${modelLabel(this.model.provider, this.model.model)})`,
      `baseUrl     ${this.model.baseUrl}`,
      `permission  ${permissionLabel(this.permission)} (${this.permission})`,
      `context     ${this.contextLine()}`,
      `output      ${formatTokens(this.maxTokens)} (limit ${formatTokens(this.maxTokensLimit)})`,
      `reasoning   ${this.reasoning}`,
      `home        ${this.context.config.home}`,
      `config      ${configPath(this.context.config.home)}`,
      `apiKey      ${this.keyConfigured ? 'configured' : 'missing'}`,
      `theme       ${this.context.config.theme}`,
      'env 覆盖：DSH_MIN_PROVIDER / DSH_MIN_MODEL / DSH_MIN_BASE_URL / DSH_MIN_PERMISSION / DSH_MIN_CONTEXT_WINDOW / DSH_MIN_MAX_TOKENS / DSH_MIN_REASONING',
    ]
    this.commit({ role: 'system', text: rows.join('\n') })
  }

  /** One-line context budget: effective window, configured cap, live estimate. */
  private contextLine(): string {
    const modelMax = modelWindow(this.model.provider, this.model.model, this.context.config.providers)
    const used = this.contextUsed()
    const percent = this.contextWindow <= 0 ? 0 : Math.round((used / this.contextWindow) * 100)
    const cap = modelMax === null ? '模型未知' : `模型上限 ${formatTokens(modelMax)}`
    return `${formatTokens(this.contextWindow)} = min(${formatTokens(this.contextLimit)} 设置, ${cap}) · 已用 ~${formatTokens(used)} (${String(percent)}%)`
  }

  private showContext(): void {
    const used = this.contextUsed()
    const percent = this.contextWindow <= 0 ? 0 : Math.round((used / this.contextWindow) * 100)
    this.commit({
      role: 'system',
      text: [
        `窗口 ${formatTokens(this.contextWindow)}（${this.contextLine()}）`,
        `估算已用 ~${formatTokens(used)}（${String(percent)}%）· ${String(this.messages.length)} 条消息 · 自动压缩阈值 ${String(COMPACT_RATIO * 100)}%`,
        '设置：/context set <tokens> · /context reset；手动压缩：/compact [关注点]',
      ].join('\n'),
    })
  }

  /** `/tools`: show each registered source and the names visible right now. */
  private showTools(): void {
    const statuses = this.context.toolRuntime.describe()
    const visible = this.context.toolRuntime.schemas(this.permission).map(tool => tool.function.name)
    const rows = statuses.map(status => `- ${status.id} (${status.kind}) · ${String(status.tools)} 个工具 · ${status.state}${status.detail === undefined ? '' : ` · ${status.detail}`}`)
    rows.push('', `当前权限可见：${visible.join(', ')}`)
    this.commit({ role: 'system', text: rows.join('\n') })
  }

  /** `/context set N`: persist a manual cap and refresh the live budget. */
  private async setContext(raw: string | undefined): Promise<void> {
    const value = Number(raw ?? '')
    if (!Number.isInteger(value) || value < 8_000) {
      this.commit({ role: 'system', text: '/context set 需要 >= 8000 的整数 token' })
      return
    }
    await saveContextWindow(value)
    await this.reloadContext()
    this.commit({ role: 'system', text: `上下文上限 → ${formatTokens(value)}；有效窗口 ${formatTokens(this.contextWindow)}` })
  }

  /** `/context reset`: remove the manual cap, falling back to the model ceiling. */
  private async resetContext(): Promise<void> {
    await clearContextWindow()
    await this.reloadContext()
    this.commit({ role: 'system', text: `上下文上限已恢复默认；有效窗口 ${formatTokens(this.contextWindow)}` })
  }

  private async reloadContext(): Promise<void> {
    const config = await loadConfig()
    this.contextLimit = config.contextWindowLimit
    this.contextWindow = config.contextWindow
    this.maxTokensLimit = config.maxTokensLimit
    this.maxTokens = config.maxTokens
    this.reasoning = config.reasoningEffort
  }

  /** Best available context estimate: last provider usage vs. a local count. */
  private contextUsed(): number {
    return Math.max(this.tokens, estimateMessagesTokens(this.messages))
  }

  /** `/permission <mode>`; bare form prints the current mode and aliases. */
  private setPermission(raw: string | undefined): void {
    if (raw === undefined) {
      this.commit({ role: 'system', text: `当前权限：${permissionLabel(this.permission)} (${this.permission}) · Shift+Tab 循环 manual → accept edits → plan` })
      return
    }
    const mode = aliasPermission(raw)
    if (mode === null) {
      this.commit({ role: 'system', text: '/permission 用法：/permission ask|acceptEdits|plan|allow|deny（或按 Shift+Tab 循环）' })
      return
    }
    void this.changePermission(mode)
  }

  private cyclePermission(): void {
    void this.changePermission(nextPermission(this.permission))
  }

  /** Apply a mode everywhere it matters: tools, prompt, status, next turn. */
  private async changePermission(mode: PermissionMode): Promise<void> {
    this.permission = mode
    // Persist like the desktop picker: the mode is a setting, not a session flag.
    await savePermission(mode).catch(() => undefined)
    await this.refreshSystem()
    this.commit({
      role: 'system',
      text: `权限 → ${permissionLabel(mode)} (${mode})${mode === 'plan' ? ' · 只读：先出计划再改' : ''}`,
    })
  }

  private async refreshSystem(): Promise<void> {
    const system = await buildSystemPrompt(this.context.cwd, this.permission)
    if (this.messages.length === 0) this.messages.push(system)
    else this.messages[0] = system
  }

  /** `exit_plan_mode`: show the plan, ask, and flip to accept-edits on approval. */
  private async approvePlan(plan: string): Promise<PlanApproval> {
    this.commit({ role: 'assistant', text: `计划：\n${plan}` })
    const approved = await this.askPermission('批准计划并开始编辑？ [y/N]')
    if (!approved) return { approved: false }
    await this.changePermission('acceptEdits')
    return { approved: true }
  }

  /** `/compact`: summarize history with the model, then keep `[system, summary]`. */
  private async compactRun(reason: string, focus: string): Promise<boolean> {
    if (this.busy) return false
    if (this.messages.length <= 1) {
      this.commit({ role: 'system', text: '没有可压缩的对话' })
      return false
    }
    const before = this.messages.length
    this.busy = true
    this.abort = new AbortController()
    this.paint()
    try {
      await compactTranscript({
        provider: this.provider,
        // 手工压缩没有跨回合的标记，包一层只为让替换也走同一条入口。
        transcript: new LiveTranscript(this.messages),
        contextWindow: this.contextWindow,
        reason,
        focus,
        signal: this.abort.signal,
        // Persist the checkpoint before memory is swapped, so a failed write
        // leaves the uncompacted history intact instead of dropping it on resume.
        persist: async (summary, usedFocus, retained) => {
          await this.context.store.appendCompaction(this.sessionId, { summary, focus: usedFocus, retained })
        },
      })
      this.tokens = estimateMessagesTokens(this.messages)
      this.commit({
        role: 'system',
        text: `${reason}\n压缩完成并写回会话：${String(before)} 条 → 1 条摘要 · ~${formatTokens(this.tokens)}（窗口 ${formatTokens(this.contextWindow)}）`,
      })
      return true
    } catch (error) {
      if (isRuntimeError(error) && error.code === 'CANCELED') this.commit({ role: 'system', text: '压缩已取消' })
      else this.commit({ role: 'system', text: `压缩失败：${describeError(error)}` })
      return false
    } finally {
      this.abort = null
      this.busy = false
      this.paint()
    }
  }

  /** Keys while the completion panel is open; text keys fall through after closing it. */
  private completionKey(key: Key): boolean {
    const completion = this.completion
    if (completion === null) return false
    if (key.type === 'up') {
      completion.index = Math.max(0, completion.index - 1)
      return true
    }
    if (key.type === 'down') {
      completion.index = Math.min(completion.items.length - 1, completion.index + 1)
      return true
    }
    if (key.type === 'enter' || key.type === 'tab') {
      this.applyCompletion()
      return true
    }
    if (key.type === 'escape') {
      this.completion = null
      return true
    }
    this.completion = null
    return false
  }

  /** Open or refresh the slash/file panel for the token under the cursor. */
  private refreshCompletion(force = false): void {
    if (this.busy || this.overlay !== null) {
      this.completion = null
      return
    }
    const slash = slashToken(this.text, this.cursor)
    if (slash !== null) {
      const items = slashItems(slash.query)
      this.setCompletion('slash', slash, items)
      return
    }
    const file = atToken(this.text, this.cursor)
    if (file === null) {
      this.completion = null
      return
    }
    if (!force && this.completion !== null && this.completion.kind === 'file' && this.completion.token.start === file.start && this.completion.token.query === file.query) return
    const seq = this.completionSeq + 1
    this.completionSeq = seq
    void fileItems(this.context.cwd, file.query).then(items => {
      if (seq !== this.completionSeq || this.closed) return
      const current = atToken(this.text, this.cursor)
      if (current === null || current.start !== file.start || current.query !== file.query) return
      this.setCompletion('file', file, items)
      this.schedulePaint()
    })
  }

  private setCompletion(kind: 'slash' | 'file', token: CompletionToken, items: CompletionItem[]): void {
    if (items.length === 0) {
      this.completion = null
      return
    }
    this.completion = { kind, token, items, index: 0 }
  }

  /** Replace the token with the selected candidate. Directories keep the panel open. */
  private applyCompletion(): void {
    const completion = this.completion
    if (completion === null) return
    const item = completion.items[completion.index]
    if (item === undefined) return
    const before = this.text.slice(0, completion.token.start)
    const after = this.text.slice(completion.token.end)
    if (completion.kind === 'slash') {
      const inserted = applySlashToken(item)
      this.text = `${before}${inserted}${after}`
      this.cursor = before.length + inserted.length
      this.completion = null
      return
    }
    const applied = applyFileToken(completion.token, item)
    this.text = `${before}${applied.text}${after}`
    this.cursor = before.length + applied.cursor
    this.completion = null
    if (applied.keepOpen) this.refreshCompletion()
  }

  private openModelMenu(): void {
    const choices = modelChoices(this.context.config.providers)
    const index = Math.max(0, choices.findIndex(choice => choice.provider === this.model.provider && choice.model === this.model.model))
    this.menu = { choices, index }
    this.paint()
  }

  /** `/model provider/model` or `/model model` (keeps the current provider). */
  private async switchModel(value: string): Promise<void> {
    if (value.includes('/')) {
      const [provider, ...rest] = value.split('/')
      const model = rest.join('/')
      const preset = modelChoices(this.context.config.providers).find(choice => choice.provider === provider && choice.model === model)
      await this.applyModel({
        provider: provider ?? '',
        model,
        modelLabel: preset?.modelLabel ?? model,
        baseUrl: preset?.baseUrl ?? this.model.baseUrl,
        api: preset?.api ?? this.context.config.api,
        contextWindow: preset?.contextWindow ?? modelWindow(provider ?? '', model, this.context.config.providers),
        maxTokens: preset?.maxTokens ?? modelMaxTokens(provider ?? '', model, this.context.config.providers),
        label: value,
      })
    } else {
      await this.applyModel({
        ...this.model,
        modelLabel: value,
        api: this.context.config.api,
        contextWindow: modelWindow(this.model.provider, value, this.context.config.providers),
        maxTokens: modelMaxTokens(this.model.provider, value, this.context.config.providers),
        label: value,
      })
    }
  }

  /** Hot-swap the provider and persist the choice, Claude Code style. */
  private async applyModel(choice: ModelChoice): Promise<void> {
    const apiKey = await apiKeyFor(choice.provider, this.context.config.providers, this.context.cwd)
    if (apiKey === '') {
      this.commit({ role: 'system', text: `缺少 ${choice.provider} 的 API key：先运行 dsh-min login --provider ${choice.provider}` })
      return
    }
    this.model = { provider: choice.provider, model: choice.model, baseUrl: choice.baseUrl }
    this.maxTokens = effectiveMaxTokens(this.maxTokensLimit, choice.maxTokens)
    this.provider = createProvider({
      ...this.model,
      api: choice.api,
      apiKey,
      maxTokens: this.maxTokens,
      reasoningEffort: choice.provider === 'deepseek' ? this.reasoning : 'off',
    })
    this.keyConfigured = true
    this.contextWindow = effectiveContextWindow(this.contextLimit, choice.contextWindow)
    await saveModel(this.model)
    this.commit({
      role: 'system',
      text: `模型 → ${choice.provider}/${choice.model}（${choice.modelLabel} · 窗口 ${formatTokens(this.contextWindow)} · 输出 ${formatTokens(this.maxTokens)}，已写入 config.json，下一回合生效）`,
    })
  }

  /** `/goal` shares the exact parser/status text with RPC and the line REPL. */
  private async runGoalCommand(input: string): Promise<void> {
    if (this.goalSession === null) this.goalSession = this.createGoalSession()
    try {
      const result = await this.goalSession.command(parseGoalCommand(input))
      this.commit({ role: 'system', text: result.text })
    } catch (error) {
      this.commit({ role: 'system', text: describeError(error) })
    }
  }

  private async newSession(): Promise<void> {
    const meta = await this.context.store.create({ cwd: this.context.cwd, model: this.model.model })
    this.sessionId = meta.id
    this.messages = [await buildSystemPrompt(this.context.cwd, this.permission)]
    this.tokens = 0
    this.todos = []
    this.turnIndex = 0
    this.goalSession?.reset()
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
    this.clearLive()
    const width = this.columns()
    this.out.write(`${frameText(formatEntry(entry, width))}\r\n`)
    this.paint()
  }

  /** Replay a stored message without touching the live model history again. */
  private commitStored(message: ChatMessage): void {
    const role = message.role === 'system' ? 'system' : message.role
    this.commit({ role, text: textOf(message.content) })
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
      model: this.model.model,
      permission: permissionLabel(this.permission),
      tokens: this.tokens,
      session: this.sessionId,
      cwd: this.context.cwd,
      busy: this.busy,
    }
    const menu = this.completion !== null
      ? {
          title: this.completion.kind === 'slash' ? '命令（↑↓ 选择 · Tab/Enter 补全 · Esc 取消）' : '@ 文件（↑↓ 选择 · Tab/Enter 补全 · Esc 取消）',
          index: this.completion.index,
          items: this.completion.items.map(item => item.label),
        }
      : this.menu === null
        ? null
        : {
            title: '模型（↑↓ 选择 · Enter 切换 · Esc 取消）',
            index: this.menu.index,
            items: this.menu.choices.map(choice => `${choice.label}${choice.provider === this.model.provider && choice.model === this.model.model ? '  ← 当前' : ''}`),
          }
    const layout = layoutLive({
      status,
      streaming: this.streaming,
      input: this.text,
      cursor: this.cursor,
      overlay: this.overlay?.prompt ?? null,
      hint: this.busy ? 'Esc 中断 · Ctrl+C 取消 · 工具审批会弹出' : 'Enter 发送 · Shift+Tab 权限 · Ctrl+J 换行 · ↑↓ 历史',
      menu,
    }, width, rows)
    this.clearLive()
    this.out.write(frameText(layout.lines))
    this.lastHeight = layout.lines.length
    this.cursorUp = layout.cursor === null ? 0 : layout.lines.length - 1 - layout.cursor.row
    if (layout.cursor !== null) {
      if (this.cursorUp > 0) this.out.write(`\u001B[${String(this.cursorUp)}A`)
      this.out.write(`\u001B[${String(layout.cursor.column)}G`)
    }
  }

  private repaint(): void {
    this.clearLive()
    this.paint()
  }

  /** Return to the live region's top-left before erasing, whatever row we sit on. */
  private clearLive(): void {
    this.out.write(clearSequence(this.lastHeight, this.cursorUp))
    this.lastHeight = 0
    this.cursorUp = 0
  }

  private exit(): void {
    this.abort?.abort()
    void this.context.toolRuntime.dispose()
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
    this.out.write('\u001B[?2004l\u001B[?25h\r\n')
    this.finish?.()
  }

  private columns(): number {
    return Math.max(20, this.out.columns ?? 80)
  }

  private rows(): number {
    return Math.max(8, this.out.rows ?? 24)
  }
}

/** System prompt is rebuilt for the current mode; stored turns follow it. */
export function resumeMessages(system: ChatMessage, stored: readonly ChatMessage[]): ChatMessage[] {
  return resumeFromCheckpoint(system, stored, null)
}

/**
 * Entry point used by `main` when stdin/stdout are TTYs.
 *
 * The context is built by the CLI composition root and handed in, so this module
 * has no dependency on argv or on `cli/context.ts`.
 */
export async function runTui(context: TuiContext, options: TuiOptions): Promise<number> {
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) return 2
  const app = new TuiApp(context, options)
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

