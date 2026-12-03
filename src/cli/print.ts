/**
 * Print mode: one user message, one turn, no UI.
 * `--mode json` streams NDJSON events on stdout; text mode streams text only.
 */
import type { ParsedArgs } from './args.ts'
import { textFlag } from './args.ts'
import { createContext, startMessages } from './context.ts'
import { runLoop, type LoopEvent } from '../runtime/loop.ts'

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
    messages.push({ role: 'user', content: prompt })
    const before = messages.length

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
    const result = await runLoop({
      provider: context.provider,
      messages,
      tools: () => context.toolRuntime.schemas(mode),
      toolRuntime: context.toolRuntime,
      toolContext: {
        cwd: context.cwd,
        permission: mode,
      },
      onEvent,
    })

    if (sessionId !== null) {
      await context.store.append(sessionId, messages.slice(before))
      if (createdNew) await context.store.retitle(sessionId, prompt.slice(0, 40))
    }

    if (json) {
      emit({
        type: 'result',
        text: result.text,
        steps: result.steps,
        toolCalls: result.toolCalls,
        usage: result.usage,
        session: sessionId,
      })
    } else {
      process.stderr.write(`\n[${String(result.steps)} 步 · ${String(result.toolCalls)} 个工具 · ${String(result.usage.totalTokens)} tokens]\n`)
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
