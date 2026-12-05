/**
 * Print mode: one user message, one turn, no UI.
 * `--mode json` streams NDJSON events on stdout; text mode streams text only.
 *
 * Compaction runs here too: "same loop, same semantics" is only true when the
 * context budget is enforced in every mode (print used to skip it entirely and
 * would fail a long conversation with a provider 400 instead).
 */
import type { ParsedArgs } from './args.ts'
import { textFlag } from './args.ts'
import { createContext, startMessages } from './context.ts'
import type { LoopEvent } from '../runtime/loop.ts'
import type { TurnSession } from '../runtime/turn.ts'
import { createTurn, runTurn } from '../runtime/turn.ts'
import { createTurnContext } from '../runtime/turn-context.ts'

const TOOL_LABEL: Readonly<Record<string, string>> = {
  read: '读取',
  write: '写入',
  edit: '编辑',
  bash: '命令',
  web_search: '联网搜索',
  web_fetch: '抓取网页',
}

/** Execute one prompt and return the process exit code. */
export async function runPrint(parsed: ParsedArgs, prompt: string, json: boolean): Promise<number> {
  const context = await createContext(parsed)
  try {
    const sessionFlag = textFlag(parsed, 'session')
    const save = parsed.flags.has('save') || sessionFlag !== null
    const started = await startMessages(context, sessionFlag)
    let sessionId = started.id
    if (save && sessionId === null) {
      const meta = await context.store.create({ cwd: context.cwd, model: context.config.model.model })
      sessionId = meta.id
    }
    const messages = started.messages
    const createdNew = save && sessionId !== null && started.id === null

    const onEvent = (event: LoopEvent): void => {
      if (json) {
        if (event.type === 'text-delta') emit({ type: 'text', text: event.text })
        else if (event.type === 'reasoning-delta') emit({ type: 'reasoning', text: event.text })
        else if (event.type === 'tool-start') emit({ type: 'tool', phase: 'start', name: event.call.name, arguments: event.call.arguments })
        else if (event.type === 'tool-end') emit({ type: 'tool', phase: 'end', name: event.call.name, isError: event.isError })
        return
      }
      if (event.type === 'text-delta') process.stdout.write(event.text)
      else if (event.type === 'tool-start') process.stderr.write(`\n[${TOOL_LABEL[event.call.name] ?? event.call.name}] ${summarize(event.call.arguments)}\n`)
      else if (event.type === 'tool-end' && event.isError) process.stderr.write(`[失败] ${event.content.slice(0, 200)}\n`)
    }

    const mode = parsed.flags.has('yolo') ? 'allow' : context.config.permission
    const session: TurnSession | null = sessionId === null
      ? null
      : {
          id: sessionId,
          append: async (target, slice) => { await context.store.append(target, slice) },
          appendTurnStats: async (target, stats) => { await context.store.appendTurnStats(target, stats) },
          appendError: async (target, input) => { await context.store.appendError(target, input) },
          appendTodos: async (target, items) => { await context.store.appendTodos(target, items) },
          loadTodos: async target => await context.store.loadTodos(target),
        }
    const outcome = await runTurn({
      context: createTurnContext({
        turn: createTurn({ turnIndex: 1, message: prompt }),
        session: sessionId,
        cwd: context.cwd,
        model: context.config.model.model,
        permission: mode,
      }),
      input: prompt,
      provider: context.provider,
      messages,
      tools: () => context.toolRuntime.schemas(mode),
      toolRuntime: context.toolRuntime,
      toolContext: { cwd: context.cwd, permission: mode },
      session,
      spill: context.spill,
      compaction: {
        contextWindow: context.config.contextWindow,
        persist: async (summary, focus, retained) => {
          if (sessionId !== null) await context.store.appendCompaction(sessionId, { summary, focus, retained })
        },
      },
      hooks: { onEvent },
    })
    if (!outcome.ok) throw outcome.error

    if (sessionId !== null && createdNew) await context.store.retitle(sessionId, prompt.slice(0, 40))

    if (json) {
      emit({
        type: 'result',
        text: outcome.text,
        steps: outcome.steps,
        toolCalls: outcome.toolCalls,
        usage: outcome.usage,
        session: sessionId,
      })
    } else {
      process.stderr.write(`\n[${String(outcome.steps)} 步 · ${String(outcome.toolCalls)} 个工具 · ${String(outcome.usage.totalTokens)} tokens]\n`)
    }
    return 0
  } finally {
    await context.toolRuntime.dispose()
  }
}

/** One NDJSON record; stdout stays machine-readable. */
function emit(record: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(record)}\n`)
}

/** First line of a tool argument blob, for the human trace. */
function summarize(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const first = parsed['path'] ?? parsed['command'] ?? raw
    const text = String(first)
    return text.length > 80 ? `${text.slice(0, 77)}...` : text
  } catch {
    return raw.slice(0, 80)
  }
}
