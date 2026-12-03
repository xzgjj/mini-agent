/**
 * RPC mode: NDJSON request/response over stdin/stdout, with streaming events.
 *
 * Line in:  {"id":1,"method":"prompt","params":{"message":"..."}}
 * Line out: {"id":1,"result":{...}} | {"id":1,"error":{"code","message"}}
 * Events:   {"method":"event","params":{...}}
 */
import { createInterface } from 'node:readline'

import { RuntimeError, describeError, isRuntimeError } from '../runtime/errors.ts'
import { runLoop, type LoopEvent } from '../runtime/loop.ts'
import type { ChatMessage } from '../runtime/types.ts'
import { VERSION } from '../version.ts'
import type { ParsedArgs } from './args.ts'
import { createContext, startMessages, type CliContext } from './context.ts'

interface RpcRequest {
  id?: string | number
  method?: string
  params?: Record<string, unknown>
}

interface RpcReply {
  id?: string | number
  result?: unknown
  error?: { code: string; message: string }
}

/** Serve RPC until stdin closes or `shutdown`. */
export async function runRpc(parsed: ParsedArgs): Promise<number> {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
  let context: CliContext | null = null
  let messages: ChatMessage[] = []
  let sessionId: string | null = null
  let active: AbortController | null = null
  let busy = false

  const send = (reply: RpcReply): void => {
    process.stdout.write(`${JSON.stringify(reply)}\n`)
  }
  const event = (params: LoopEvent | Record<string, unknown>): void => {
    process.stdout.write(`${JSON.stringify({ method: 'event', params })}\n`)
  }

  for await (const line of input) {
    if (line.trim() === '') continue
    let request: RpcRequest
    try {
      request = JSON.parse(line) as RpcRequest
    } catch {
      send({ error: { code: 'PROTOCOL', message: 'request is not valid JSON' } })
      continue
    }
    const id = request.id
    try {
      switch (request.method) {
        case 'initialize': {
          context = await createContext(parsed)
          const resumed = await startMessages(context, typeof request.params?.['session'] === 'string' ? request.params['session'] : null)
          messages = resumed.messages
          sessionId = resumed.id
          send({
            id,
            result: {
              name: 'dsh-min',
              version: VERSION,
              model: context.config.model,
              permission: context.config.permission,
              cwd: context.cwd,
              tools: context.tools.map(tool => tool.function.name),
            },
          })
          break
        }
        case 'ping':
          send({ id, result: { pong: true } })
          break
        case 'cancel':
          active?.abort(new RuntimeError('CANCELED', 'canceled by rpc'))
          send({ id, result: { canceled: active !== null } })
          break
        case 'shutdown':
          input.close()
          send({ id, result: { bye: true } })
          return 0
        case 'prompt': {
          if (busy) {
            send({ id, error: { code: 'BUSY', message: 'a prompt is already running' } })
            break
          }
          const message = request.params?.['message']
          if (typeof message !== 'string' || message.trim() === '') {
            send({ id, error: { code: 'CONFIG', message: 'prompt.params.message is required' } })
            break
          }
          if (context === null) {
            send({ id, error: { code: 'CONFIG', message: 'call initialize first' } })
            break
          }
          busy = true
          active = new AbortController()
          const controller = active
          const before = messages.length
          messages.push({ role: 'user', content: message })
          try {
            const result = await runLoop({
              provider: context.provider,
              messages,
              tools: context.tools,
              toolContext: { cwd: context.cwd, permission: context.config.permission },
              signal: controller.signal,
              onEvent: event,
            })
            if (sessionId !== null) await context.store.append(sessionId, messages.slice(before))
            send({ id, result: { text: result.text, steps: result.steps, toolCalls: result.toolCalls, usage: result.usage } })
          } catch (error) {
            send({ id, error: { code: isRuntimeError(error) ? error.code : 'INTERNAL', message: describeError(error) } })
          } finally {
            busy = false
            active = null
          }
          break
        }
        default:
          send({ id, error: { code: 'PROTOCOL', message: `unknown method: ${String(request.method)}` } })
      }
    } catch (error) {
      send({ id, error: { code: isRuntimeError(error) ? error.code : 'INTERNAL', message: describeError(error) } })
    }
  }
  return 0
}
