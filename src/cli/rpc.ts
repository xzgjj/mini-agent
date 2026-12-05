/**
 * RPC mode: NDJSON request/response over stdin/stdout, with streaming events.
 *
 * The protocol is the desktop chat contract: one request per line, one reply
 * per request id, and `{method:"event"}` lines for deltas, tools, usage,
 * approvals and turn boundaries. Requests are handled concurrently with the
 * reader so an approval reply can arrive while a turn is still running.
 *
 * Line in:  {"id":1,"method":"prompt","params":{"message":"..."}}
 * Line out: {"id":1,"result":{...}} | {"id":1,"error":{"code","message"}}
 * Events:   {"method":"event","params":{...}}
 */
import { createInterface } from 'node:readline'

import { resumeFromCheckpoint } from '../runtime/checkpoint.ts'
import { estimateMessagesTokens } from '../runtime/compact.ts'
import { RuntimeError, describeError, isRuntimeError } from '../runtime/errors.ts'
import { redactSecrets } from '../runtime/event-pipe.ts'
import { TurnGate, createTurnContext } from '../runtime/turn-context.ts'
import type { LoopEvent } from '../runtime/loop.ts'
import { aliasPermission, permissionHelp } from '../runtime/permissions.ts'
import { createProvider } from '../runtime/factory.ts'
import { repairTranscript, sanitizeMessages } from '../runtime/transcript.ts'
import type { TurnSession } from '../runtime/turn.ts'
import { compactTranscript, createTurn, runTurn } from '../runtime/turn.ts'
import type { TurnStats } from '../runtime/turn-stats.ts'
import type { ChatMessage, PermissionMode, PermissionRequest, PlanApproval, TodoItem } from '../runtime/types.ts'
import {
  apiKeyFor,
  clearContextWindow,
  DEFAULT_CONTEXT_WINDOW,
  effectiveContextWindow,
  modelChoices,
  saveContextWindow,
  saveModel,
  savePermission,
  type ModelConfig,
  type ReasoningEffort,
  type ResolvedConfig,
} from '../settings/config.ts'
import { VERSION } from '../version.ts'
import type { ParsedArgs } from './args.ts'
import { buildSystemPrompt, createContext, type CliContext } from './context.ts'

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

interface PendingApproval {
  requestId: string
  kind: 'tool' | 'plan'
  resolve: (value: boolean | PlanApproval) => void
}

/** Wire event: LoopEvent plus desktop-only frames. */
type ChatEvent =
  | LoopEvent
  | { type: 'permission-request'; requestId: string; kind: 'tool'; tool: string; summary: string; detail: string }
  | { type: 'permission-canceled'; requestId: string }
  | { type: 'plan-request'; requestId: string; kind: 'plan'; plan: string }
  | { type: 'compaction-error'; code: string; message: string }
  | { type: 'permission-changed'; permission: PermissionMode }
  | { type: 'session'; session: string | null }
  | { type: 'compacting'; reason: string }
  | { type: 'turn-start'; turnId: string; session: string | null; model: string }
  | { type: 'turn-stats'; stats: TurnStats }
  | { type: 'turn-end'; turnId: string; text: string; steps: number; toolCalls: number }
  | { type: 'turn-error'; turnId: string; code: string; message: string }
  | {
      type: 'config'
      model: ModelConfig
      modelLabel: string
      permission: PermissionMode
      contextWindow: number
      contextWindowLimit: number
      maxTokens: number
      reasoningEffort: ReasoningEffort
    }

/** Serve RPC until stdin closes or `shutdown`. */
export async function runRpc(parsed: ParsedArgs): Promise<number> {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
  let context: CliContext | null = null
  let messages: ChatMessage[] = []
  let loadedTurns: TurnStats[] = []
  let loadedTodos: TodoItem[] = []
  let sessionId: string | null = null
  let permission: PermissionMode = 'ask'
  /** One owner for "a turn is in flight" and its cancellation token. */
  const gate = new TurnGate()
  let turnSeq = 0
  /** Approval request ids only need uniqueness; they must not move turn identity. */
  let requestSeq = 0
  const pending = new Map<string, PendingApproval>()

  const send = (reply: RpcReply): void => {
    process.stdout.write(`${JSON.stringify(reply)}\n`)
  }
  const event = (params: ChatEvent): void => {
    process.stdout.write(`${JSON.stringify({ method: 'event', params })}\n`)
  }

  const needContext = (): CliContext => {
    if (context === null) throw new RuntimeError('CONFIG', 'call initialize first')
    return context
  }

  /** One config frame shape for model/context switches and desktop state. */
  const emitConfig = (): void => {
    const ctx = needContext()
    event({
      type: 'config',
      model: ctx.config.model,
      modelLabel: ctx.config.modelLabel,
      permission,
      contextWindow: ctx.config.contextWindow,
      contextWindowLimit: ctx.config.contextWindowLimit,
      maxTokens: ctx.config.maxTokens,
      reasoningEffort: ctx.config.reasoningEffort,
    })
  }

  /** Session rewrites and compaction must not race an active turn. */
  const requireIdle = (what: string): void => {
    gate.assertIdle(what)
  }

  /**
   * Resolve every outstanding approval as denied and drop its card. A late
   * `permission` reply then hits "no pending approval" instead of resolving a
   * closed turn. Called at every turn boundary, cancel and shutdown.
   */
  const clearPending = (): void => {
    for (const entry of pending.values()) {
      event({ type: 'permission-canceled', requestId: entry.requestId })
      entry.resolve(entry.kind === 'plan' ? { approved: false, feedback: 'canceled' } : false)
    }
    pending.clear()
  }

  const askTool = (request: PermissionRequest): Promise<boolean> => {
    const requestId = `tool_${String(++requestSeq)}_${String(Date.now())}`
    event({ type: 'permission-request', requestId, kind: 'tool', tool: request.tool, summary: request.summary, detail: request.detail ?? '' })
    return new Promise<boolean>(resolve => {
      pending.set(requestId, { requestId, kind: 'tool', resolve: value => { resolve(value === true) } })
    })
  }

  const askPlan = (plan: string): Promise<PlanApproval> => {
    const requestId = `plan_${String(++requestSeq)}_${String(Date.now())}`
    event({ type: 'plan-request', requestId, kind: 'plan', plan })
    return new Promise<PlanApproval>(resolve => {
      pending.set(requestId, { requestId, kind: 'plan', resolve: value => { resolve(value as PlanApproval) } })
    })
  }

  const refreshSystem = async (): Promise<void> => {
    if (context === null) return
    const system = await buildSystemPrompt(context.cwd, permission)
    if (messages.length === 0) messages.push(system)
    else messages[0] = system
  }

  const applyPermission = async (raw: string): Promise<PermissionMode> => {
    const mode = aliasPermission(raw)
    if (mode === null) throw new RuntimeError('CONFIG', `unknown permission "${raw}" (${permissionHelp()})`)
    // Same rule as DSH: the chosen mode is a setting, so a restart keeps it.
    // Persist before mutating, so a failed write never leaves memory and disk
    // disagreeing about what the user approved.
    await savePermission(mode)
    permission = mode
    await refreshSystem()
    event({ type: 'permission-changed', permission })
    return permission
  }

  const setModel = async (value: string): Promise<{ model: ModelConfig; contextWindow: number; contextWindowLimit: number }> => {
    const ctx = needContext()
    const choice = modelChoices(ctx.config.providers).find(row => row.label === value || `${row.provider}/${row.model}` === value)
    if (choice === undefined) throw new RuntimeError('CONFIG', `unknown model "${value}"`)
    const apiKey = await apiKeyFor(choice.provider, ctx.config.providers, context?.cwd)
    if (apiKey === '') throw new RuntimeError('AUTH', `no API key for ${choice.provider}`)
    await saveModel({ provider: choice.provider, model: choice.model, baseUrl: choice.baseUrl })
    ctx.config = {
      ...ctx.config,
      model: { provider: choice.provider, model: choice.model, baseUrl: choice.baseUrl },
      api: choice.api,
      modelLabel: choice.modelLabel,
      apiKey,
      contextWindow: effectiveContextWindow(ctx.config.contextWindowLimit, choice.contextWindow),
      maxTokens: Math.min(ctx.config.maxTokensLimit, choice.maxTokens ?? ctx.config.maxTokensLimit),
    } satisfies ResolvedConfig
    ctx.provider = createProvider({
      ...ctx.config.model,
      api: choice.api,
      apiKey,
      maxTokens: ctx.config.maxTokens,
      reasoningEffort: choice.provider === 'deepseek' ? ctx.config.reasoningEffort : 'off',
    })
    emitConfig()
    return { model: ctx.config.model, contextWindow: ctx.config.contextWindow, contextWindowLimit: ctx.config.contextWindowLimit }
  }

  const setContext = async (raw: string, reset: boolean): Promise<{ contextWindow: number; contextWindowLimit: number }> => {
    requireIdle('context switch')
    const ctx = needContext()
    if (reset) {
      await clearContextWindow()
    } else {
      const value = Number(raw)
      if (!Number.isInteger(value) || value < 8_000) throw new RuntimeError('CONFIG', 'context needs an integer >= 8000')
      await saveContextWindow(value)
    }
    const limit = reset ? DEFAULT_CONTEXT_WINDOW : Number(raw)
    ctx.config = {
      ...ctx.config,
      contextWindowLimit: limit,
      contextWindow: effectiveContextWindow(limit, modelChoices(ctx.config.providers).find(row => row.provider === ctx.config.model.provider && row.model === ctx.config.model.model)?.contextWindow ?? null),
    } satisfies ResolvedConfig
    emitConfig()
    return { contextWindow: ctx.config.contextWindow, contextWindowLimit: ctx.config.contextWindowLimit }
  }

  const compact = async (focus: string, reason: string): Promise<{ ok: boolean; summary: string; tokens: number }> => {
    const ctx = needContext()
    if (messages.length <= 1) return { ok: false, summary: '', tokens: estimateMessagesTokens(messages) }
    const compacted = await compactTranscript({
      provider: ctx.provider,
      messages,
      contextWindow: ctx.config.contextWindow,
      reason,
      focus,
      requireReduction: false,
      persist: async (text, usedFocus, retained) => {
        if (sessionId !== null) await ctx.store.appendCompaction(sessionId, { summary: text, focus: usedFocus, retained })
      },
      onStart: started => { event({ type: 'compacting', reason: started }) },
    })
    return { ok: true, summary: compacted.summary, tokens: estimateMessagesTokens(messages) }
  }

  const loadSession = async (id: string): Promise<ChatMessage[]> => {
    const ctx = needContext()
    const stored = await ctx.store.load(id)
    sessionId = stored.meta.id
    const system = await buildSystemPrompt(ctx.cwd, permission)
    // Older logs may hold a turn that died mid-tool-call; repair the whole
    // history (orphans can sit anywhere once the user typed again) so the
    // conversation can continue instead of failing with HTTP 400.
    messages = repairTranscript(sanitizeMessages(resumeFromCheckpoint(system, stored.messages, stored.checkpoint)), 'CANCELED', 'session resumed after an interrupted turn')
    loadedTurns = stored.turnStats
    loadedTodos = stored.todos
    // Continue numbering after the persisted ledger; restarting at 1 would
    // collide with stored turn ids and make the UI pair the wrong stats.
    turnSeq = loadedTurns.reduce((max, turn) => Math.max(max, turn.turnIndex), 0)
    event({ type: 'session', session: sessionId })
    return messages
  }

  const newSession = async (): Promise<string | null> => {
    const ctx = needContext()
    sessionId = null
    messages = [await buildSystemPrompt(ctx.cwd, permission)]
    loadedTurns = []
    loadedTodos = []
    turnSeq = 0
    event({ type: 'session', session: null })
    return null
  }

  /** Allocate the session lazily so an untouched conversation leaves no empty file. */
  const ensureSession = async (firstMessage = ''): Promise<string> => {
    if (sessionId !== null) return sessionId
    const ctx = needContext()
    const meta = await ctx.store.create({ cwd: ctx.cwd, model: ctx.config.model.model })
    const title = firstMessage.trim().split('\n')[0]?.trim().slice(0, 40) ?? ''
    if (title !== '') await ctx.store.retitle(meta.id, title)
    sessionId = meta.id
    event({ type: 'session', session: sessionId })
    return sessionId
  }

  /**
   * The session this RPC server writes turns into. `id` is a getter because the
   * conversation is allocated lazily and replaced on `session.new`/`load`.
   */
  const turnSession: TurnSession = {
    get id() {
      return sessionId
    },
    ensure: async (title: string) => {
      await ensureSession(title)
    },
    append: async (session, slice) => { await needContext().store.append(session, slice) },
    appendTurnStats: async (session, stats) => { await needContext().store.appendTurnStats(session, stats) },
    appendError: async (session, input) => { await needContext().store.appendError(session, input) },
    appendTodos: async (session, items) => { await needContext().store.appendTodos(session, items) },
    loadTodos: async session => await needContext().store.loadTodos(session),
  }

  const startPrompt = (id: string | number | undefined, message: string): void => {
    const ctx = needContext()
    if (message.trim() === '') {
      send({ id, error: { code: 'CONFIG', message: 'prompt.params.message is required' } })
      return
    }
    let controller: AbortController
    try {
      controller = gate.enter()
    } catch (error) {
      send({ id, error: { code: isRuntimeError(error) ? error.code : 'BUSY', message: describeError(error) } })
      return
    }
    const turn = createTurn({ turnIndex: ++turnSeq, message })
    const context = createTurnContext({
      turn,
      session: sessionId,
      cwd: ctx.cwd,
      model: ctx.config.model.model,
      permission,
    })

    void (async () => {
      let outcome: Awaited<ReturnType<typeof runTurn>>
      try {
        outcome = await runTurn({
          context,
          input: message,
          provider: ctx.provider,
          messages,
          tools: () => ctx.toolRuntime.schemas(permission),
          toolRuntime: ctx.toolRuntime,
          toolContext: { cwd: ctx.cwd, permission, confirm: askTool, approvePlan: askPlan },
          signal: controller.signal,
          session: turnSession,
          compaction: {
            contextWindow: ctx.config.contextWindow,
            persist: async (summary, focus, retained) => {
              if (sessionId !== null) await ctx.store.appendCompaction(sessionId, { summary, focus, retained })
            },
          },
          spill: ctx.spill,
          hooks: {
            // The desktop renders frames verbatim; mask anything key-shaped the
            // model echoed before a frame leaves this process.
            stages: [redactSecrets()],
            onStart: started => { event({ type: 'turn-start', turnId: started.turn.id, session: started.session, model: started.model }) },
            onEvent: frame => { event(frame) },
            // The pills move while the turn runs; only the closed turn is written
            // to the session log, which `runTurn` already did.
            onStats: stats => { if (!stats.final) event({ type: 'turn-stats', stats }) },
            onCompacting: reason => { event({ type: 'compacting', reason }) },
            onCompactionError: error => { event({ type: 'compaction-error', code: error.code, message: error.message }) },
          },
        })
      } catch (error) {
        // `runTurn` returns an outcome instead of throwing; if that ever changes,
        // the turn must still release the gate and answer the request, otherwise
        // every later prompt is refused with BUSY.
        const code = isRuntimeError(error) ? error.code : 'INTERNAL'
        event({ type: 'turn-error', turnId: turn.id, code, message: describeError(error) })
        send({ id, error: { code, message: describeError(error) } })
        return
      } finally {
        // Any approval still open belongs to a turn that is already over; close
        // its card before going idle so a late click cannot resolve a dead turn.
        clearPending()
        // Go idle before announcing the boundary: a client that immediately sends
        // the next prompt must not race the outcome handling below.
        gate.leave(controller)
      }
      if (outcome.ok) {
        loadedTurns = [...loadedTurns.filter(item => item.turnId !== outcome.stats.turnId), outcome.stats]
        event({ type: 'turn-stats', stats: outcome.stats })
        event({ type: 'turn-end', turnId: turn.id, text: outcome.text, steps: outcome.steps, toolCalls: outcome.toolCalls })
        send({ id, result: { text: outcome.text, steps: outcome.steps, toolCalls: outcome.toolCalls, usage: outcome.usage } })
        return
      }
      const text = describeError(outcome.error)
      if (outcome.started) event({ type: 'turn-stats', stats: outcome.stats })
      event({ type: 'turn-error', turnId: turn.id, code: outcome.error.code, message: text })
      send({ id, error: { code: outcome.error.code, message: text } })
    })()
  }

  /** `shutdown` is graceful: let the active turn finish, then force-abort at 30 s. */
  const waitIdle = async (): Promise<void> => {
    if (await gate.waitIdle(30_000)) return
    clearPending()
    gate.abort(new RuntimeError('CANCELED', 'shutdown timed out'))
  }

  const handle = async (request: RpcRequest): Promise<void> => {
    const id = request.id
    const params = request.params ?? {}
    try {
      switch (request.method) {
        case 'initialize': {
          requireIdle('initialize')
          context = await createContext(parsed)
          permission = typeof params['permission'] === 'string'
            ? aliasPermission(params['permission']) ?? context.config.permission
            : context.config.permission
          const requested = typeof params['session'] === 'string' && params['session'] !== '' ? params['session'] : null
          const create = params['newSession'] === true
          if (requested !== null) await loadSession(requested)
          else if (create) await newSession()
          else {
            sessionId = null
            messages = [await buildSystemPrompt(context.cwd, permission)]
          }
          send({
            id,
            result: {
              name: 'dsh-min',
              version: VERSION,
              model: context.config.model,
              modelLabel: context.config.modelLabel,
              permission,
              cwd: context.cwd,
              session: sessionId,
              messages,
              turns: loadedTurns,
              todos: loadedTodos,
              contextWindow: context.config.contextWindow,
              contextWindowLimit: context.config.contextWindowLimit,
              maxTokens: context.config.maxTokens,
              reasoningEffort: context.config.reasoningEffort,
              tools: context.toolRuntime.schemas(permission).map(tool => tool.function.name),
            },
          })
          break
        }
        case 'ping':
          send({ id, result: { pong: true } })
          break
        case 'cancel': {
          const running = gate.abort(new RuntimeError('CANCELED', 'canceled by rpc'))
          clearPending()
          send({ id, result: { canceled: running } })
          break
        }
        case 'prompt':
          startPrompt(id, String(params['message'] ?? ''))
          break
        case 'permission': {
          const requestId = String(params['requestId'] ?? '')
          const entry = pending.get(requestId)
          if (entry === undefined) {
            send({ id, error: { code: 'PROTOCOL', message: 'no pending approval' } })
            break
          }
          pending.delete(requestId)
          const allow = params['allow'] === true
          if (entry.kind === 'plan') {
            const feedback = typeof params['feedback'] === 'string' ? params['feedback'] : ''
            if (allow) {
              await applyPermission('acceptEdits')
              entry.resolve({ approved: true })
            } else {
              entry.resolve({ approved: false, ...(feedback === '' ? {} : { feedback }) })
            }
          } else {
            entry.resolve(allow)
          }
          send({ id, result: { ok: true } })
          break
        }
        case 'permission.set':
          send({ id, result: { permission: await applyPermission(String(params['mode'] ?? '')) } })
          break
        case 'model.set':
          requireIdle('model switch')
          send({ id, result: await setModel(String(params['value'] ?? '')) })
          break
        case 'context.set':
          send({ id, result: await setContext(String(params['value'] ?? ''), params['reset'] === true) })
          break
        case 'session.new':
          requireIdle('new session')
          send({ id, result: { session: await newSession(), messages } })
          break
        case 'session.load':
          requireIdle('load session')
          send({ id, result: { session: sessionId, messages: await loadSession(String(params['session'] ?? '')), turns: loadedTurns } })
          break
        case 'session.list':
          send({ id, result: await needContext().store.list() })
          break
        case 'session.delete': {
          requireIdle('delete session')
          const target = String(params['session'] ?? '')
          await needContext().store.remove(target)
          if (sessionId === target) {
            sessionId = null
            messages = [await buildSystemPrompt(needContext().cwd, permission)]
            event({ type: 'session', session: null })
          }
          send({ id, result: { ok: true } })
          break
        }
        case 'session.rename': {
          requireIdle('rename session')
          const target = String(params['session'] ?? '')
          const title = String(params['title'] ?? '').trim()
          if (title === '') throw new RuntimeError('CONFIG', 'title is empty')
          await needContext().store.retitle(target, title)
          send({ id, result: { ok: true } })
          break
        }
        case 'session.trace': {
          const stored = await needContext().store.load(String(params['session'] ?? sessionId ?? ''))
          send({ id, result: { meta: stored.meta, messages: stored.messages, checkpoint: stored.checkpoint, todos: stored.todos, turns: stored.turnStats } })
          break
        }
        case 'config.get': {
          const ctx = needContext()
          send({
            id,
            result: {
              model: ctx.config.model,
              modelLabel: ctx.config.modelLabel,
              permission,
              cwd: ctx.cwd,
              session: sessionId,
              contextWindow: ctx.config.contextWindow,
              contextWindowLimit: ctx.config.contextWindowLimit,
              maxTokens: ctx.config.maxTokens,
              reasoningEffort: ctx.config.reasoningEffort,
            },
          })
          break
        }
        case 'compact': {
          requireIdle('compact')
          const focus = String(params['focus'] ?? '').slice(0, 2000)
          send({ id, result: await compact(focus, '手动压缩') })
          break
        }
        case 'shutdown':
          await waitIdle()
          await context?.toolRuntime.dispose()
          input.close()
          send({ id, result: { bye: true } })
          break
        default:
          send({ id, error: { code: 'PROTOCOL', message: `unknown method: ${String(request.method)}` } })
      }
    } catch (error) {
      const code = isRuntimeError(error) ? error.code : 'INTERNAL'
      send({ id, error: { code, message: describeError(error) } })
    }
  }

  let chain: Promise<void> = Promise.resolve()
  input.on('line', line => {
    if (line.trim() === '') return
    let request: RpcRequest
    try {
      request = JSON.parse(line) as RpcRequest
    } catch {
      send({ error: { code: 'PROTOCOL', message: 'request is not valid JSON' } })
      return
    }
    // Serialize frame handling so `initialize` wins; `prompt` returns at once,
    // which keeps `permission` answerable while the turn is still running.
    chain = chain.then(() => handle(request)).catch(error => {
      send({ error: { code: isRuntimeError(error) ? error.code : 'INTERNAL', message: describeError(error) } })
    })
  })
  await new Promise<void>(resolve => { input.once('close', () => { resolve() }) })
  gate.abort(new RuntimeError('CANCELED', 'rpc closed'))
  return 0
}
