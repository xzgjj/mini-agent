/**
 * Pure chat/trace view-model for the desktop renderer.
 *
 * Loaded as a classic script in the sandboxed renderer (`window.ChatState`) and
 * required by unit tests through `createRequire`. No DOM, no Electron, no fs:
 * every function here maps wire frames or stored messages to plain objects.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.ChatState = factory()
})(globalThis, function () {
  'use strict'

  function emptyState() {
    return {
      session: null,
      messages: [],
      streamingId: null,
      busy: false,
      permission: 'ask',
      model: null,
      contextWindow: 0,
      contextLimit: 0,
      /** `yes` / `no` / `unknown`: whether the current route takes pixels. */
      imageCapability: 'unknown',
      tokens: 0,
      step: 0,
      /** 每回合统计（`turn-stats`），按 turnIndex 排序；直播回合会被替换。 */
      turns: [],
      /** Active goal projection; `null` when the session has no goal. */
      goal: null,
      pending: null,
      title: '',
      lastError: null
    }
  }

  function clone(state) {
    return {
      ...state,
      messages: state.messages.map(message => ({ ...message })),
      turns: Array.isArray(state.turns) ? state.turns.slice() : [],
      goal: state.goal ? { ...state.goal } : null,
      pending: state.pending === null ? null : { ...state.pending }
    }
  }

  function push(state, message) {
    state.messages.push({ id: message.id ?? nextId(state), ...message })
    return state.messages[state.messages.length - 1]
  }

  function nextId(state) {
    state.seq = (state.seq ?? 0) + 1
    return `m${String(state.seq)}`
  }

  /** Apply one wire event; returns the same state object for cheap repaint. */
  function applyEvent(input, event) {
    const state = clone(input)
    if (!event || typeof event.type !== 'string') return state
    switch (event.type) {
      case 'goal-start':
      case 'goal-state':
      case 'goal-end': {
        state.goal = event.goal ?? null
        break
      }
      case 'goal-round': {
        state.goal = event.goal ?? state.goal
        break
      }
      case 'goal-warning': {
        state.goal = event.goal ?? state.goal
        push(state, { role: 'system', text: `目标提醒：${event.message}` })
        break
      }
      case 'stall-warning': {
        push(state, { role: 'system', text: event.message })
        break
      }
      case 'turn-start': {
        state.busy = true
        state.lastError = null
        state.streamingId = event.turnId
        push(state, {
          id: event.turnId,
          role: 'assistant',
          text: '',
          streaming: true,
          turnId: event.turnId,
          status: 'running',
          startedAt: Date.now(),
          endedAt: null,
          steps: 0
        })
        break
      }
      case 'text-delta': {
        const target = state.messages.find(message => message.id === state.streamingId)
        if (target === undefined) {
          state.streamingId = nextId(state)
          push(state, {
            id: state.streamingId,
            role: 'assistant',
            text: String(event.text ?? ''),
            streaming: true,
            status: 'running',
            startedAt: Date.now(),
            endedAt: null
          })
        } else {
          target.text = (target.text ?? '') + String(event.text ?? '')
        }
        break
      }
      case 'reasoning-delta': {
        const target = state.messages.find(message => message.id === state.streamingId)
        if (target !== undefined) target.reasoning = (target.reasoning ?? '') + String(event.text ?? '')
        break
      }
      case 'step':
        state.step = Number(event.step ?? state.step)
        break
      case 'tool-start': {
        const call = event.call ?? {}
        push(state, {
          id: String(call.id ?? nextId(state)),
          role: 'tool',
          name: String(call.name ?? 'tool'),
          arguments: String(call.arguments ?? ''),
          output: '',
          status: 'running',
          turnId: state.streamingId,
          startedAt: Date.now(),
          endedAt: null
        })
        break
      }
      case 'tool-end': {
        const call = event.call ?? {}
        const target = state.messages.find(message => message.role === 'tool' && message.id === String(call.id ?? ''))
        if (target !== undefined) {
          target.output = String(event.content ?? '')
          target.status = event.isError === true ? 'error' : 'done'
          target.endedAt = Date.now()
        }
        break
      }
      case 'usage':
        state.tokens = Number(event.usage?.totalTokens ?? state.tokens)
        break
      case 'turn-stats': {
        const stats = event.stats
        if (stats !== null && typeof stats === 'object' && typeof stats.turnId === 'string') {
          state.turns = state.turns.filter(turn => turn.turnId !== stats.turnId)
          state.turns.push(stats)
          state.turns.sort((left, right) => Number(left.turnIndex ?? 0) - Number(right.turnIndex ?? 0))
        }
        break
      }
      case 'permission-request':
        state.pending = {
          kind: 'tool',
          requestId: String(event.requestId ?? ''),
          title: `允许 ${String(event.tool ?? 'tool')}`,
          detail: String(event.summary ?? ''),
          body: String(event.detail ?? '')
        }
        break
      case 'plan-request':
        state.pending = {
          kind: 'plan',
          requestId: String(event.requestId ?? ''),
          title: '计划待批准',
          detail: '批准后切到 acceptEdits，并在同一回合继续编辑。',
          body: String(event.plan ?? '')
        }
        break
      case 'permission-changed':
        state.permission = String(event.permission ?? state.permission)
        if (state.pending?.kind !== 'plan') state.pending = null
        break
      case 'config':
        if (event.model !== undefined) {
          state.model = typeof event.model === 'object' && event.model !== null
            ? `${String(event.model.provider ?? '')}/${String(event.model.model ?? '')}`
            : String(event.model)
        }
        if (event.permission !== undefined) state.permission = String(event.permission)
        if (event.contextWindow !== undefined) state.contextWindow = Number(event.contextWindow)
        if (event.contextWindowLimit !== undefined) state.contextLimit = Number(event.contextWindowLimit)
        if (event.imageCapability !== undefined) state.imageCapability = String(event.imageCapability)
        break
      case 'session':
        state.session = event.session === null ? null : String(event.session)
        break
      case 'compacting':
        state.busy = true
        push(state, { role: 'system', text: `压缩上下文：${String(event.reason ?? '')}`, tone: 'muted' })
        break
      case 'turn-end': {
        state.busy = false
        state.pending = null
        state.lastError = null
        const target = state.messages.find(message => message.id === state.streamingId)
        if (target !== undefined) {
          target.streaming = false
          target.status = 'done'
          target.endedAt = Date.now()
          target.steps = Number(event.steps ?? target.steps ?? 0)
          target.toolCalls = Number(event.toolCalls ?? target.toolCalls ?? 0)
        }
        const text = String(event.text ?? '')
        if (target !== undefined && (target.text ?? '').trim() === '' && text.trim() !== '') target.text = text
        state.streamingId = null
        break
      }
      case 'turn-error': {
        state.busy = false
        state.pending = null
        const target = state.messages.find(message => message.id === state.streamingId)
        if (target !== undefined) {
          target.streaming = false
          target.status = String(event.code ?? '') === 'CANCELED' ? 'canceled' : 'error'
          target.endedAt = Date.now()
        }
        state.streamingId = null
        const code = String(event.code ?? 'INTERNAL')
        state.lastError = { code, message: String(event.message ?? '') }
        // CANCELED is not an error line: the turn card already reports
        // `已停止 · 用时 …`, a second system bubble only repeats it.
        if (code !== 'CANCELED') {
          push(state, { role: 'system', text: `错误 ${code}：${state.lastError.message}`, tone: 'danger' })
        }
        break
      }
      case 'agent-exit': {
        state.busy = false
        const target = state.messages.find(message => message.id === state.streamingId)
        if (target !== undefined) {
          target.streaming = false
          target.status = 'error'
          target.endedAt = Date.now()
        }
        state.streamingId = null
        push(state, { role: 'system', text: `Agent 已退出（code ${String(event.code ?? '?')}）`, tone: 'danger' })
        break
      }
      default:
        break
    }
    return state
  }

  /** Convert stored ChatMessage[] into renderable rows, pairing tool results. */
  function fromHistory(messages) {
    const rows = []
    const tools = new Map()
    for (const message of messages ?? []) {
      if (message.role === 'system') continue
      if (message.role === 'user') {
        rows.push({ id: `u${String(rows.length)}`, role: 'user', text: String(message.content ?? '') })
        continue
      }
      if (message.role === 'assistant') {
        const text = typeof message.content === 'string' ? message.content : ''
        const reasoning = typeof message.reasoningContent === 'string' ? message.reasoningContent : ''
        if (text.trim() !== '' || reasoning !== '') {
          rows.push({
            id: `a${String(rows.length)}`,
            role: 'assistant',
            text,
            status: 'done',
            reasoning,
            streaming: false
          })
        }
        for (const call of message.toolCalls ?? []) {
          const row = {
            id: String(call.id),
            role: 'tool',
            name: String(call.name),
            arguments: String(call.arguments ?? ''),
            output: '',
            status: 'done'
          }
          tools.set(row.id, row)
          rows.push(row)
        }
        continue
      }
      if (message.role === 'tool') {
        const id = String(message.toolCallId ?? '')
        const row = tools.get(id)
        if (row !== undefined) {
          row.output = String(message.content ?? '')
          row.status = String(message.content ?? '').startsWith('ERROR ') ? 'error' : 'done'
        } else {
          rows.push({ id: `t${String(rows.length)}`, role: 'tool', name: 'tool', arguments: '', output: String(message.content ?? ''), status: 'done' })
        }
      }
    }
    return rows
  }

  /** Build the trace timeline: one group per user turn, tools paired by id. */
  function traceFromHistory(messages, checkpoint) {
    const turns = []
    let current = null
    let toolRows = new Map()
    const ensure = () => {
      if (current === null) {
        current = { user: null, assistant: [], tools: [], system: [] }
        turns.push(current)
      }
      return current
    }
    for (const message of messages ?? []) {
      if (message.role === 'system') {
        ensure().system.push(String(message.content ?? ''))
        continue
      }
      if (message.role === 'user') {
        current = { user: String(message.content ?? ''), assistant: [], tools: [], system: [] }
        turns.push(current)
        toolRows = new Map()
        continue
      }
      if (message.role === 'assistant') {
        if (typeof message.content === 'string' && message.content.trim() !== '') ensure().assistant.push(message.content)
        for (const call of message.toolCalls ?? []) {
          const row = { id: String(call.id), name: String(call.name), arguments: String(call.arguments ?? ''), output: '', isError: false }
          ensure().tools.push(row)
          toolRows.set(row.id, row)
        }
        continue
      }
      if (message.role === 'tool') {
        const row = toolRows.get(String(message.toolCallId ?? ''))
        if (row !== undefined) {
          row.output = String(message.content ?? '')
          row.isError = row.output.startsWith('ERROR ')
        } else {
          ensure().tools.push({ id: 'orphan', name: 'tool', arguments: '', output: String(message.content ?? ''), isError: false })
        }
      }
    }
    return {
      turns,
      checkpoint: checkpoint === null || checkpoint === undefined ? null : { summary: String(checkpoint.summary ?? ''), upto: Number(checkpoint.upto ?? 0), at: String(checkpoint.at ?? '') }
    }
  }

  function formatTokens(value) {
    const number = Number(value ?? 0)
    if (!Number.isFinite(number) || number <= 0) return '0'
    if (number >= 1_000_000) return `${(number / 1_000_000).toFixed(1)}M`
    if (number >= 1000) return `${String(Math.round(number / 1000))}K`
    return String(Math.floor(number))
  }

  function summarizeArguments(raw) {
    const text = String(raw ?? '').trim()
    if (text === '') return ''
    try {
      const parsed = JSON.parse(text)
      const path = parsed.path ?? parsed.file_path ?? parsed.command
      if (typeof path === 'string') return path.length > 80 ? `${path.slice(0, 77)}...` : path
      return text.length > 80 ? `${text.slice(0, 77)}...` : text
    } catch {
      return text.length > 80 ? `${text.slice(0, 77)}...` : text
    }
  }

  function pendingText(pending) {
    if (pending === null || pending === undefined) return ''
    return pending.kind === 'plan' ? '计划待批准' : String(pending.title ?? '等待审批')
  }

  return {
    emptyState,
    applyEvent,
    fromHistory,
    traceFromHistory,
    formatTokens,
    summarizeArguments,
    pendingText
  }
})
