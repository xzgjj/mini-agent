/**
 * Minimal line-oriented REPL (P1 stopgap, kept for `--no-tui`). P2 replaces the
 * rendering layer with the zero-dependency TUI, but the loop and session wiring
 * stay identical — both go through `runTurn` now.
 */
import { createInterface } from 'node:readline/promises'

import { describeError, isRuntimeError } from '../runtime/errors.ts'
import type { LoopEvent } from '../runtime/loop.ts'
import type { ChatMessage, PermissionMode, TodoItem, ToolContext } from '../runtime/types.ts'
import { createTurn, runTurn } from '../runtime/turn.ts'
import { createTurnContext } from '../runtime/turn-context.ts'
import { parseGoalCommand } from '../runtime/goal-command.ts'
import { GoalSession, type GoalSessionEvent } from '../runtime/goal-session.ts'
import type { GoalRoundResult } from '../runtime/goal-runner.ts'
import type { ParsedArgs } from './args.ts'
import { createContext } from './context.ts'

export async function runRepl(parsed: ParsedArgs): Promise<number> {
  const context = await createContext(parsed)
  const meta = await context.store.create({ cwd: context.cwd, model: context.config.model.model })
  let messages: ChatMessage[] = [context.system]
  let todos: TodoItem[] = []
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true })
  let active: AbortController | null = null
  let turnIndex = 0

  const modeOf = (): PermissionMode => parsed.flags.has('yolo') ? 'allow' : context.config.permission
  const onEvent = (event: LoopEvent): void => {
    if (event.type === 'text-delta') process.stdout.write(event.text)
    else if (event.type === 'tool-start') process.stdout.write(`\n[${event.call.name}] `)
    else if (event.type === 'tool-end') process.stdout.write(event.isError ? '✗\n' : '✓\n')
    else if (event.type === 'stall-warning') process.stdout.write(`\n[停滞] ${event.message}\n`)
  }

  /** One model turn, shared by a user prompt and a goal round. */
  const runOneTurn = async (
    prompt: string,
    controller: AbortController,
    onFirstStep?: () => Promise<void>,
  ): Promise<Awaited<ReturnType<typeof runTurn>>> => {
    const mode = modeOf()
    const toolContext: ToolContext = {
      cwd: context.cwd,
      permission: mode,
      confirm: async request => {
        const answer = await rl.question(`\n允许 ${request.tool}：${request.summary}? [y/N] `)
        return /^y(es)?$/i.test(answer.trim())
      },
    }
    return await runTurn({
      context: createTurnContext({
        turn: createTurn({ turnIndex: turnIndex + 1, message: prompt }),
        session: meta.id,
        cwd: context.cwd,
        model: context.config.model.model,
        permission: mode,
      }),
      input: prompt,
      provider: context.provider,
      messages,
      tools: () => context.toolRuntime.schemas(mode),
      toolRuntime: context.toolRuntime,
      toolContext,
      signal: controller.signal,
      session: {
        id: meta.id,
        append: async (session, slice) => { await context.store.append(session, slice) },
        appendTurnStats: async (session, stats) => { await context.store.appendTurnStats(session, stats) },
        appendError: async (session, input) => { await context.store.appendError(session, input) },
        appendTodos: async (session, items) => { await context.store.appendTodos(session, items) },
        loadTodos: async session => await context.store.loadTodos(session),
      },
      spill: context.spill,
      todos,
      compaction: {
        contextWindow: context.config.contextWindow,
        persist: async (summary, focus, retained) => {
          await context.store.appendCompaction(meta.id, { summary, focus, retained })
        },
      },
      hooks: {
        onEvent,
        ...(onFirstStep === undefined ? {} : { onFirstStep }),
      },
    })
  }

  const onGoalEvent = (event: GoalSessionEvent): void => {
    if (event.type === 'goal-round') process.stdout.write(`\n[目标第 ${String(event.round)} 轮]\n`)
    else if (event.type === 'goal-warning') process.stdout.write(`\n[目标提醒] ${event.message}\n`)
    else if (event.type === 'goal-end') process.stdout.write(`\n[目标结束] ${event.goal.phase}${event.goal.blocker === undefined ? '' : ` · ${event.goal.blocker.code}`}\n`)
  }

  const runGoalRound = async (
    input: string,
    signal: AbortSignal,
    onFirstStep: () => Promise<void>,
  ): Promise<GoalRoundResult> => {
    let outcome: Awaited<ReturnType<typeof runTurn>>
    try {
      const controller = new AbortController()
      const unlink = (): void => { controller.abort(signal.reason) }
      if (signal.aborted) controller.abort(signal.reason)
      else signal.addEventListener('abort', unlink, { once: true })
      try {
        outcome = await runOneTurn(input, controller, onFirstStep)
      } finally {
        signal.removeEventListener('abort', unlink)
      }
    } catch (error) {
      process.stdout.write(`\n${describeError(error)}\n`)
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
      turnIndex += 1
    }
    if (outcome.todos !== null) todos = [...outcome.todos]
    if (outcome.ok) {
      return {
        ok: true,
        usage: outcome.usage,
        todos: outcome.todos,
        toolCalls: outcome.toolCalls,
        started: true,
      }
    }
    process.stdout.write(`\n${describeError(outcome.error)}\n`)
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

  const goalSession = new GoalSession({
    config: context.config.goal,
    hasSession: () => true,
    persist: async goal => { await context.store.appendGoal(meta.id, goal) },
    emit: onGoalEvent,
    todos: () => todos,
    isBusy: () => active !== null,
    tryEnter: () => {
      if (active !== null) return null
      active = new AbortController()
      return active
    },
    leave: controller => {
      if (active === controller) active = null
    },
    runRound: async (input, signal, onAdmit) => await runGoalRound(input, signal, onAdmit),
  })

  rl.on('SIGINT', () => {
    if (active !== null) active.abort()
    else rl.close()
  })

  process.stdout.write(`dsh-min ${context.config.model.model} · ${context.cwd}\n`)
  process.stdout.write('输入 /help 查看命令，Ctrl+C 退出\n\n')

  /**
   * Slash handling for one line. Returns `prompt` only when the line is a
   * model turn; `exit` stops the loop. Keeping this out of the loop body leaves
   * one decision per iteration.
   */
  const handleCommand = async (line: string): Promise<'exit' | 'handled' | 'prompt'> => {
    if (line === '') return 'handled'
    if (line === '/exit' || line === '/quit') return 'exit'
    if (line === '/help') {
      process.stdout.write('/new 新会话 · /model 当前模型 · /goal 目标 · /exit 退出\n')
      return 'handled'
    }
    if (line === '/new') {
      messages = [context.system]
      todos = []
      turnIndex = 0
      goalSession.reset()
      process.stdout.write('新会话已开始\n')
      return 'handled'
    }
    if (line === '/model') {
      process.stdout.write(`${context.config.model.provider}/${context.config.model.model} @ ${context.config.model.baseUrl}\n`)
      return 'handled'
    }
    if (line === '/goal' || line.startsWith('/goal ')) {
      try {
        const result = await goalSession.command(parseGoalCommand(line.slice('/goal'.length).trim()))
        process.stdout.write(`${result.text}\n`)
      } catch (error) {
        process.stdout.write(`${describeError(error)}\n`)
      }
      return 'handled'
    }
    return 'prompt'
  }

  try {
    for (;;) {
      let line: string
      try {
        line = (await rl.question('› ')).trim()
      } catch {
        break // stdin closed
      }
      const kind = await handleCommand(line)
      if (kind === 'exit') break
      if (kind === 'handled') continue
      if (active !== null) {
        process.stdout.write('当前有回合在运行；先 Ctrl+C 停止，或等它结束。\n')
        continue
      }

      active = new AbortController()
      const controller = active
      turnIndex += 1
      try {
        const outcome = await runOneTurn(line, controller)
        if (outcome.todos !== null) todos = [...outcome.todos]
        if (outcome.ok) {
          process.stdout.write('\n\n')
          continue
        }
        process.stdout.write(`\n${describeError(outcome.error)}\n\n`)
        // Non-runtime failures used to tear the REPL down; the runner normalises
        // everything, so INTERNAL is the remaining "this is a bug" signal.
        if (outcome.error.code === 'INTERNAL') break
      } finally {
        if (active === controller) active = null
        goalSession.kick()
      }
    }
  } finally {
    goalSession.disarm()
    await context.toolRuntime.dispose()
    rl.close()
  }
  return 0
}
