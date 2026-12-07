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
import { readFile } from 'node:fs/promises'
import { basename, isAbsolute } from 'node:path'

import { resumeFromCheckpoint } from '../runtime/checkpoint.ts'
import { estimateMessagesTokens } from '../runtime/compact.ts'
import { RuntimeError, describeError, isRuntimeError } from '../runtime/errors.ts'
import { parseGoalCommand } from '../runtime/goal-command.ts'
import type { GoalRoundResult } from '../runtime/goal-runner.ts'
import { GoalSession, type GoalCommandResult, type GoalSessionEvent } from '../runtime/goal-session.ts'
import { redactSecrets } from '../runtime/event-pipe.ts'
import { TurnGate, createTurnContext, type Turn, type TurnContext } from '../runtime/turn-context.ts'
import type { LoopEvent } from '../runtime/loop.ts'
import { SubagentManager } from '../runtime/subagent/manager.ts'
import { createSubagentSource } from '../runtime/subagent/subagent-source.ts'
import { MemoryStore } from '../runtime/memory-store.ts'
import { buildImageBlocks } from '../runtime/image-pipeline.ts'
import { ImageStore } from '../runtime/image-store.ts'
import { describeImages, needsVisionBridge } from './vision-fallback.ts'
import { createMemorySource } from '../runtime/memory-tools.ts'
import { createReferenceSource } from '../runtime/session-reference-tool.ts'
import { aliasPermission, permissionDeprecation, permissionHelp } from '../runtime/permissions.ts'
import { createProvider } from '../runtime/factory.ts'
import { repairTranscript, sanitizeMessages } from '../runtime/transcript.ts'
import type { TurnSession } from '../runtime/turn.ts'
import { compactTranscript, createTurn, runTurn } from '../runtime/turn.ts'
import { LiveTranscript } from '../runtime/live-transcript.ts'
import type { TurnStats } from '../runtime/turn-stats.ts'
import type { ChatMessage, MessageContent, PermissionMode, PermissionRequest, PlanApproval, TodoItem } from '../runtime/types.ts'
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

/** Everything `startPrompt` decided before the asynchronous body takes over. */
interface PromptRun {
  id: string | number | undefined
  ctx: CliContext
  controller: AbortController
  turn: Turn
  context: TurnContext
  message: string
  images: readonly string[]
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
  | { type: 'subagent.started'; subagent: import('../runtime/subagent/types.ts').SubagentSnapshot }
  | { type: 'subagent.finished'; subagent: import('../runtime/subagent/types.ts').SubagentSnapshot; text: string }
  | GoalSessionEvent
  | { type: 'stall-warning'; idleMs: number; message: string }
  | {
      type: 'config'
      model: ModelConfig
      modelLabel: string
      permission: PermissionMode
      contextWindow: number
      contextWindowLimit: number
      maxTokens: number
      reasoningEffort: ReasoningEffort
      /** Effective input modalities; `image` is what the composer warns on. */
      inputModalities: readonly string[]
      imageCapability: 'yes' | 'no' | 'unknown'
      goal: import('../settings/goal.ts').GoalConfig
    }

/** Serve RPC until stdin closes or `shutdown`. */
export async function runRpc(parsed: ParsedArgs): Promise<number> {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
  let context: CliContext | null = null
  let messages: ChatMessage[] = []
  let subagents: SubagentManager | null = null
  let loadedTurns: TurnStats[] = []
  let loadedTodos: TodoItem[] = []
  let sessionId: string | null = null
  let permission: PermissionMode = 'ask'
  /** One goal ledger per session, explicitly created by `/goal`. */
  let goalSession: GoalSession | null = null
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
      inputModalities: ctx.config.inputModalities,
      imageCapability: ctx.config.imageCapability,
      goal: ctx.config.goal,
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
    // stdout is the protocol stream; a hint about a deprecated mode goes to stderr.
    const deprecation = permissionDeprecation(mode)
    if (deprecation !== null) process.stderr.write(`${deprecation}\n`)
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
      // 手工压缩没有跨回合的标记，包一层只为让替换也走同一条入口。
      transcript: new LiveTranscript(messages),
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
    // A restored goal is never auto-run: DSH disarms on resume/fork until the
    // user explicitly confirms, so opening an old session cannot spend budget.
    goalSession?.load(stored.goal)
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
    goalSession?.reset()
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

  /**
   * One turn body shared by user prompts and goal rounds.
   *
   * The caller owns the gate and the boundary frames: this function only turns
   * text (+images) into a `runTurn` call. `onFirstStep` is the goal admission
   * hook and is awaited, so a failed goal save stops the round before the first
   * model request instead of running an uncharged turn.
   */
  const executeTurn = async (
    run: { ctx: CliContext; turn: Turn; context: TurnContext; message: string; images: readonly string[] },
    signal: AbortSignal,
    onFirstStep?: () => Promise<void> | void,
  ): Promise<Awaited<ReturnType<typeof runTurn>>> => {
    const { ctx } = run
    const input = await promptContent(ctx, run.message, run.images)
    return await runTurn({
      context: run.context,
      input,
      provider: ctx.provider,
      messages,
      tools: () => ctx.toolRuntime.schemas(permission),
      toolRuntime: ctx.toolRuntime,
      // Read at every tool call: a plan approval or a permission downgrade
      // must reach the tool that runs next, not the next turn.
      toolContext: () => ({
        cwd: ctx.cwd,
        permission,
        confirm: askTool,
        approvePlan: askPlan,
        sessions: ctx.store,
        acceptsImages: ctx.config.imageCapability !== 'no',
        ...(subagents === null ? {} : {
          subagent: {
            depth: 0,
            maxDepth: ctx.config.subagent.maxDepth,
            permission: switchMode(ctx.config.subagent.permission),
            maxConcurrent: ctx.config.subagent.maxConcurrent,
          },
        }),
      }),
      signal,
      session: turnSession,
      compaction: {
        contextWindow: ctx.config.contextWindow,
        persist: async (summary, focus, retained) => {
          if (sessionId !== null) await ctx.store.appendCompaction(sessionId, { summary, focus, retained })
        },
      },
      spill: ctx.spill,
      // 任务单随回合传递：每回合重新读文件是 O(会话长度) 的重复 I/O。
      todos: loadedTodos,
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
        ...(onFirstStep === undefined ? {} : { onFirstStep }),
      },
    })
  }

  const startPrompt = (id: string | number | undefined, message: string, images: readonly string[] = []): void => {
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
    void runPromptTurn({ id, ctx, controller, turn, context, message, images })
  }

  /**
   * One prompt, from image preprocessing to its boundary frame.
   *
   * Gate ownership covers this entire body. Preprocessing can fail before there
   * is a `runTurn` to own the token, and that path must still release it —
   * otherwise every later prompt in the process is refused with `BUSY` and not
   * even `cancel` can recover. The inner `finally` releases before the boundary
   * frame so a client that promptly sends the next prompt cannot race us; the
   * outer one is the guarantee, and `TurnGate.leave` ignores a controller that
   * is not the active one, so releasing twice is safe.
   */
  const runPromptTurn = async (run: PromptRun): Promise<void> => {
    const { id, ctx, controller, turn, context, message, images } = run
    try {
      let outcome: Awaited<ReturnType<typeof runTurn>>
      try {
        outcome = await executeTurn({ ctx, turn, context, message, images }, controller.signal)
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
        loadedTodos = [...outcome.todos]
        loadedTurns = [...loadedTurns.filter(item => item.turnId !== outcome.stats.turnId), outcome.stats]
        event({ type: 'turn-stats', stats: outcome.stats })
        event({ type: 'turn-end', turnId: turn.id, text: outcome.text, steps: outcome.steps, toolCalls: outcome.toolCalls })
        send({ id, result: { text: outcome.text, steps: outcome.steps, toolCalls: outcome.toolCalls, usage: outcome.usage } })
        return
      }
      // 失败回合可能在建任务单之前就停了（如压缩失败）：此时 null 表示「不知道」，保留旧值。
      if (outcome.todos !== null) loadedTodos = [...outcome.todos]
      const text = describeError(outcome.error)
      if (outcome.started) event({ type: 'turn-stats', stats: outcome.stats })
      event({ type: 'turn-error', turnId: turn.id, code: outcome.error.code, message: text })
      send({ id, error: { code: outcome.error.code, message: text } })
    } catch (error) {
      // Only `send`/`event` themselves can land here; keep one error exit anyway.
      send({ id, error: { code: 'INTERNAL', message: describeError(error) } })
    } finally {
      // The safety net: preprocessing failures return before the inner finally.
      gate.leave(controller)
      // A human turn may have interrupted the auto-rounds; once the gate is
      // free, an armed goal gets it back. The driver re-checks armed/current.
      goalSession?.kick()
    }
  }

  /**
   * One goal round: the same turn body as a prompt, but the driver owns the
   * gate and there is no request id to answer. Frames still reach the desktop,
   * so the transcript and stats look like any other turn.
   */
  const runGoalRound = async (
    input: string,
    signal: AbortSignal,
    onFirstStep: () => Promise<void>,
  ): Promise<GoalRoundResult> => {
    const ctx = needContext()
    const turn = createTurn({ turnIndex: ++turnSeq, message: input })
    const context = createTurnContext({
      turn,
      session: sessionId,
      cwd: ctx.cwd,
      model: ctx.config.model.model,
      permission,
    })
    let outcome: Awaited<ReturnType<typeof runTurn>>
    try {
      outcome = await executeTurn({ ctx, turn, context, message: input, images: [] }, signal, onFirstStep)
    } catch (error) {
      const code = isRuntimeError(error) ? error.code : 'INTERNAL'
      const message = describeError(error)
      event({ type: 'turn-error', turnId: turn.id, code, message })
      return {
        ok: false,
        code,
        message,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        todos: null,
        toolCalls: 0,
        started: false,
      }
    } finally {
      clearPending()
    }

    if (outcome.ok) {
      loadedTodos = [...outcome.todos]
      loadedTurns = [...loadedTurns.filter(item => item.turnId !== outcome.stats.turnId), outcome.stats]
      event({ type: 'turn-stats', stats: outcome.stats })
      event({ type: 'turn-end', turnId: turn.id, text: outcome.text, steps: outcome.steps, toolCalls: outcome.toolCalls })
      return {
        ok: true,
        usage: outcome.usage,
        todos: outcome.todos,
        toolCalls: outcome.toolCalls,
        started: true,
      }
    }
    // A failed round may stop before it built a todo list; null means "unknown".
    if (outcome.todos !== null) loadedTodos = [...outcome.todos]
    if (outcome.started) event({ type: 'turn-stats', stats: outcome.stats })
    event({ type: 'turn-error', turnId: turn.id, code: outcome.error.code, message: describeError(outcome.error) })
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

  /** Bind the goal ledger to this session's persistence, gate and turn body. */
  const createGoalSession = (): GoalSession => new GoalSession({
    config: needContext().config.goal,
    hasSession: () => sessionId !== null,
    ensureSession: async () => { await ensureSession() },
    persist: async goal => {
      if (sessionId === null) throw new RuntimeError('CONFIG', 'open a session before writing a goal')
      await needContext().store.appendGoal(sessionId, goal)
    },
    emit: frame => { event(frame) },
    todos: () => loadedTodos,
    isBusy: () => gate.busy,
    tryEnter: () => gate.tryEnter(),
    leave: controller => { gate.leave(controller) },
    runRound: async (input, signal, onAdmit) => await runGoalRound(input, signal, onAdmit),
  })

  /** `/goal` RPC body; kept out of the request switch to keep dispatch flat. */
  const goalCommand = async (params: Record<string, unknown>): Promise<GoalCommandResult> => {
    if (goalSession === null) throw new RuntimeError('CONFIG', 'RPC is not initialized')
    const raw = params['command'] ?? params['input'] ?? ''
    return await goalSession.command(parseGoalCommand(String(raw)))
  }

  /** Client-supplied image paths; anything not a string is ignored. */
  function imagePaths(raw: unknown): string[] {
    if (!Array.isArray(raw)) return []
    return raw.filter((item): item is string => typeof item === 'string' && item !== '')
  }

/**
 * Turn text plus any attached images into one user content.
 *
 * The capability gate lives in the pipeline: a route that did not declare
 * `image` still gets a placeholder block, never a silent pixel drop.
 */
async function promptContent(ctx: CliContext, message: string, paths: readonly string[]): Promise<MessageContent> {
  if (paths.length === 0) return message
  const inputs = await Promise.all(paths.map(async path => ({ bytes: await readImageFile(path), name: basename(path) })))
  const built = await buildImageBlocks(inputs, {
    store: new ImageStore(),
    acceptsImages: ctx.config.imageCapability !== 'no',
  })
  if (needsVisionBridge(ctx.config.imageCapability)) {
    // A text-only route cannot receive pixels, but another configured route
    // may still describe them; the placeholder stays if no bridge is usable.
    const seen = await describeImages({ config: ctx.config, inputs })
    if (seen !== null) {
      const hidden = seen.route.hidden === true ? '，该路由在模型页已隐藏' : ''
      const header = `[图片由 ${seen.route.label}（${seen.route.provider}/${seen.route.model}${hidden}）代看，描述如下]`
      return [{ type: 'text', text: `${message}\n\n${header}\n${seen.text}` }]
    }
  }
  return [{ type: 'text', text: message }, ...built.blocks]
}

/** An unreadable attachment is bad input, not a provider failure: report it as `CONFIG`. */
async function readImageFile(path: string): Promise<Buffer> {
  if (!isAbsolute(path)) throw new RuntimeError('CONFIG', `image path must be absolute: ${path}`)
  try {
    return await readFile(path)
  } catch (error) {
    throw new RuntimeError('CONFIG', `cannot read image ${path}`, error)
  }
}

/** `read-only` / `write` are the settings vocabulary; the runtime uses three modes. */
function switchMode(permission: 'read-only' | 'ask' | 'write'): 'plan' | 'ask' | 'acceptEdits' {
  if (permission === 'read-only') return 'plan'
  if (permission === 'write') return 'acceptEdits'
  return 'ask'
}

/** `shutdown` is graceful: let the active turn finish, then force-abort at 30 s. */
  const waitIdle = async (): Promise<void> => {
    if (await gate.waitIdle(30_000)) return
    clearPending()
    gate.abort(new RuntimeError('CANCELED', 'shutdown timed out'))
  }

  /** Wire delegation, memory and cross-session tools once per session. */
  const installSessionTools = async (ctx: CliContext): Promise<SubagentManager> => {
    const settings = ctx.config.ui.subagent
    // `initialize` may run again (desktop restart); drop this session's sources
    // first or refresh would fail on duplicate tool names.
    for (const id of ['subagent', 'memory', 'session-reference']) await ctx.toolRuntime.remove(id)
    const manager = new SubagentManager({
      // 用户开关是硬上限，内部并发不得超过它；两者取小。
      maxConcurrent: Math.max(1, Math.min(settings.concurrency, ctx.config.subagent.maxConcurrent)),
      maxSettled: settings.maxBackground,
      retentionMs: settings.retentionDays * 24 * 60 * 60 * 1_000,
      onEvent: frame => {
        if (frame.type === 'started') event({ type: 'subagent.started', subagent: frame.snapshot })
        else event({ type: 'subagent.finished', subagent: frame.snapshot, text: frame.text })
      },
    })
    await ctx.toolRuntime.add(createMemorySource(new MemoryStore({ projectRoot: ctx.cwd })))
    await ctx.toolRuntime.add(createReferenceSource())
    if (!ctx.config.subagent.enabled) return manager
    await ctx.toolRuntime.add(createSubagentSource({
      manager,
      maxDepth: ctx.config.subagent.maxDepth,
      maxTokens: 64_000,
      permission: settings.permission,
      ...(settings.toolFilter.length === 0 ? {} : { toolFilter: settings.toolFilter }),
      buildDeps: childContext => ({
        provider: needContext().provider,
        messages,
        tools: () => needContext().toolRuntime.schemas(permission),
        toolRuntime: needContext().toolRuntime,
        model: settings.model === '' ? needContext().config.model.model : settings.model,
        parentContext: childContext,
        createSession: async title => {
          const store = needContext().store
          const meta = await store.create({ cwd: needContext().cwd, model: needContext().config.model.model })
          await store.retitle(meta.id, title)
          return meta.id
        },
        // 子会话必须真的能写盘：只有 header 的话，列表里点进去是空壳。
        persistence: needContext().store,
      }),
    }))
    return manager
  }

  /** Pick the session a fresh client resumes (or start one) and set the mode. */
  const restoreSession = async (params: Record<string, unknown>): Promise<void> => {
    permission = typeof params['permission'] === 'string'
      ? aliasPermission(params['permission']) ?? needContext().config.permission
      : needContext().config.permission
    const requested = typeof params['session'] === 'string' && params['session'] !== '' ? params['session'] : null
    if (requested !== null) {
      await loadSession(requested)
      return
    }
    if (params['newSession'] === true) {
      await newSession()
      return
    }
    sessionId = null
    messages = [await buildSystemPrompt(needContext().cwd, permission)]
  }

  const handle = async (request: RpcRequest): Promise<void> => {
    const id = request.id
    const params = request.params ?? {}
    try {
      switch (request.method) {
        case 'initialize': {
          requireIdle('initialize')
          context = await createContext(parsed)
          goalSession = createGoalSession()
          await restoreSession(params)
          subagents = await installSessionTools(context)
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
              inputModalities: context.config.inputModalities,
              imageCapability: context.config.imageCapability,
              goal: goalSession?.view() ?? null,
              tools: context.toolRuntime.schemas(permission).map(tool => tool.function.name),
            },
          })
          break
        }
        case 'ping':
          send({ id, result: { pong: true } })
          break
        case 'cancel': {
          goalSession?.disarm()
          const running = gate.abort(new RuntimeError('CANCELED', 'canceled by rpc'))
          clearPending()
          send({ id, result: { canceled: running } })
          break
        }
        case 'goal': {
          send({ id, result: await goalCommand(params) })
          break
        }
        case 'prompt':
          startPrompt(id, String(params['message'] ?? ''), imagePaths(params['images']))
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
        case 'subagent.list':
          send({ id, result: subagents?.list() ?? [] })
          break
        case 'subagent.interrupt': {
          const accepted = (await subagents?.interrupt(String(params['id'] ?? ''))) === true
          send({ id, result: { accepted } })
          break
        }
        case 'session.delete': {
          requireIdle('delete session')
          const target = String(params['session'] ?? '')
          await needContext().store.remove(target)
          if (sessionId === target) {
            sessionId = null
            messages = [await buildSystemPrompt(needContext().cwd, permission)]
            goalSession?.reset()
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
          goalSession?.disarm()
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
