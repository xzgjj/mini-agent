/**
 * Minimal line-oriented REPL (P1 stopgap, kept for `--no-tui`). P2 replaces the
 * rendering layer with the zero-dependency TUI, but the loop and session wiring
 * stay identical — both go through `runTurn` now.
 */
import { createInterface } from 'node:readline/promises'

import { describeError } from '../runtime/errors.ts'
import type { LoopEvent } from '../runtime/loop.ts'
import type { ChatMessage } from '../runtime/types.ts'
import { createTurn, runTurn } from '../runtime/turn.ts'
import { createTurnContext } from '../runtime/turn-context.ts'
import type { ParsedArgs } from './args.ts'
import { createContext } from './context.ts'

export async function runRepl(parsed: ParsedArgs): Promise<number> {
  const context = await createContext(parsed)
  const meta = await context.store.create({ cwd: context.cwd, model: context.config.model.model })
  let messages: ChatMessage[] = [context.system]
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true })
  let active: AbortController | null = null
  let turnIndex = 0
  rl.on('SIGINT', () => {
    if (active !== null) active.abort()
    else rl.close()
  })

  process.stdout.write(`dsh-min ${context.config.model.model} · ${context.cwd}\n`)
  process.stdout.write('输入 /help 查看命令，Ctrl+C 退出\n\n')

  try {
    for (;;) {
      let line: string
      try {
        line = (await rl.question('› ')).trim()
      } catch {
        break // stdin closed
      }
      if (line === '') continue
      if (line === '/exit' || line === '/quit') break
      if (line === '/help') {
        process.stdout.write('/new 新会话 · /model 当前模型 · /exit 退出\n')
        continue
      }
      if (line === '/new') {
        messages = [context.system]
        process.stdout.write('新会话已开始\n')
        continue
      }
      if (line === '/model') {
        process.stdout.write(`${context.config.model.provider}/${context.config.model.model} @ ${context.config.model.baseUrl}\n`)
        continue
      }

      const mode = parsed.flags.has('yolo') ? 'allow' as const : context.config.permission
      active = new AbortController()
      const onEvent = (event: LoopEvent): void => {
        if (event.type === 'text-delta') process.stdout.write(event.text)
        else if (event.type === 'tool-start') process.stdout.write(`\n[${event.call.name}] `)
        else if (event.type === 'tool-end') process.stdout.write(event.isError ? '✗\n' : '✓\n')
      }
      turnIndex += 1
      const outcome = await runTurn({
        context: createTurnContext({
          turn: createTurn({ turnIndex, message: line }),
          session: meta.id,
          cwd: context.cwd,
          model: context.config.model.model,
          permission: mode,
        }),
        input: line,
        provider: context.provider,
        messages,
        tools: () => context.toolRuntime.schemas(mode),
        toolRuntime: context.toolRuntime,
        toolContext: {
          cwd: context.cwd,
          permission: mode,
          confirm: async request => {
            const answer = await rl.question(`\n允许 ${request.tool}：${request.summary}? [y/N] `)
            return /^y(es)?$/i.test(answer.trim())
          },
        },
        signal: active.signal,
        session: {
          id: meta.id,
          append: async (session, slice) => { await context.store.append(session, slice) },
          appendTurnStats: async (session, stats) => { await context.store.appendTurnStats(session, stats) },
          appendError: async (session, input) => { await context.store.appendError(session, input) },
          appendTodos: async (session, items) => { await context.store.appendTodos(session, items) },
          loadTodos: async session => await context.store.loadTodos(session),
        },
        spill: context.spill,
        compaction: {
          contextWindow: context.config.contextWindow,
          persist: async (summary, focus, retained) => {
            await context.store.appendCompaction(meta.id, { summary, focus, retained })
          },
        },
        hooks: { onEvent },
      })
      active = null
      if (outcome.ok) {
        process.stdout.write('\n\n')
        continue
      }
      process.stdout.write(`\n${describeError(outcome.error)}\n\n`)
      // Non-runtime failures used to tear the REPL down; the runner normalises
      // everything, so INTERNAL is the remaining "this is a bug" signal.
      if (outcome.error.code === 'INTERNAL') break
    }
  } finally {
    await context.toolRuntime.dispose()
    rl.close()
  }
  return 0
}
