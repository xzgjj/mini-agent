/**
 * Pure view-model for a turn's process card (回合过程卡).
 *
 * One turn = one user prompt plus everything the agent did before answering:
 * context injection, reasoning, tool calls. The card renders those as rows and
 * collapses them behind one status header, so the running and finished states
 * share a single structure (only the header text changes).
 *
 * Loaded as a classic script in the sandboxed renderer (`window.ProcessCard`)
 * and required by unit tests. No DOM, no timers, no Electron: grouping,
 * summaries, durations and scroll arithmetic are all testable in isolation.
 *
 * Mechanism ported from DSH `dsh-client-ui-chat` (ChatGroupSeat, ReasoningRow,
 * step-process, TurnProcessNodeView) with the React/paging half removed; this
 * renderer already owns the whole session, so a card is a pure function of the
 * messages it can see.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.ProcessCard = factory()
})(globalThis, function () {
  'use strict'

  /** A live title must stay put for this long before it may change again. */
  const MIN_TITLE_MS = 150
  /** Distance from the bottom that still counts as "following" the stream. */
  const FOLLOW_THRESHOLD_PX = 24
  /** Reasoning collapses to one line; this is its character budget. */
  const REASONING_LIMIT = 120
  /** A tool row shows one target line; same budget as `summarizeArguments`. */
  const TARGET_LIMIT = 80
  /** While streaming, advance the reasoning summary every N characters. */
  const REASONING_STEP = 12

  const IMAGE_EXTENSION = /\.(?:png|jpe?g|gif|webp|bmp|svg|ico)$/iu

  const KIND = Object.freeze({
    context: Object.freeze({ id: 'context', verb: '上下文', done: '注入了上下文', progress: '注入上下文' }),
    command: Object.freeze({ id: 'command', verb: '运行命令', done: '执行了命令', progress: '执行命令' }),
    read: Object.freeze({ id: 'read', verb: '读取', done: '读取了文件', progress: '读取文件' }),
    image: Object.freeze({ id: 'image', verb: '读取图片', done: '读取了图片', progress: '读取图片' }),
    edit: Object.freeze({ id: 'edit', verb: '修改文件', done: '修改了文件', progress: '修改文件' }),
    search: Object.freeze({ id: 'search', verb: '搜索网页', done: '搜索了网页', progress: '搜索网页' }),
    plan: Object.freeze({ id: 'plan', verb: '提交计划', done: '提交了计划', progress: '提交计划' }),
    mcp: Object.freeze({ id: 'mcp', verb: '调用 MCP', done: '调用了工具', progress: '调用工具' }),
    cli: Object.freeze({ id: 'cli', verb: '执行工具', done: '调用了工具', progress: '执行工具' }),
    todo: Object.freeze({ id: 'todo', verb: '更新任务清单', done: '更新了任务清单', progress: '更新任务清单' }),
    other: Object.freeze({ id: 'other', verb: '调用工具', done: '调用了工具', progress: '调用工具' })
  })

  const KIND_NAMES = Object.freeze(Object.keys(KIND))

  /** Parse streamed tool arguments; a broken JSON body is a legal state. */
  function parseArguments(raw) {
    if (typeof raw !== 'string' || raw.trim() === '') return {}
    try {
      const value = JSON.parse(raw)
      return value !== null && typeof value === 'object' ? value : {}
    } catch {
      return {}
    }
  }

  /** Collapse whitespace and clip with an ellipsis when over budget. */
  function clip(value, limit) {
    const text = String(value ?? '').replace(/\s+/gu, ' ').trim()
    if (text.length <= limit) return text
    return `${text.slice(0, Math.max(0, limit - 1)).trimEnd()}…`
  }

  /** Tool names with a fixed kind; prefix matches cover the generated ones. */
  const NAME_KIND = Object.freeze({
    bash: 'command',
    write: 'edit',
    edit: 'edit',
    web_search: 'search',
    web_fetch: 'search',
    exit_plan_mode: 'plan'
  })
  const PREFIX_KIND = Object.freeze([['mcp__', 'mcp'], ['cli__', 'cli'], ['todo', 'todo']])

  /** Classify a tool call into one of the fixed row kinds. */
  function categoryOf(name, args) {
    const tool = String(name ?? '').toLowerCase()
    if (tool === 'read') return isImageTarget(args) ? KIND.image : KIND.read
    const named = NAME_KIND[tool]
    if (named !== undefined) return KIND[named]
    for (const [prefix, id] of PREFIX_KIND) {
      if (tool.startsWith(prefix)) return KIND[id]
    }
    return KIND.other
  }

  function isImageTarget(args) {
    const parsed = typeof args === 'string' ? parseArguments(args) : args
    return IMAGE_EXTENSION.test(targetFrom(parsed))
  }

  /** The one argument a row should show: path, command, query or URL. */
  function targetFrom(args) {
    const source = args !== null && typeof args === 'object' ? args : {}
    for (const key of ['path', 'file_path', 'command', 'query', 'url', 'pattern']) {
      const value = source[key]
      if (typeof value === 'string' && value.trim() !== '') return value
    }
    return ''
  }

  function toolTarget(name, rawArguments) {
    const args = parseArguments(rawArguments)
    const target = targetFrom(args)
    if (target !== '') return clip(target, TARGET_LIMIT)
    if (typeof rawArguments === 'string' && rawArguments.trim() !== '') return clip(rawArguments, TARGET_LIMIT)
    return clip(name ?? '', TARGET_LIMIT)
  }

  /** `bash` reports `exit N` on the first line; other tools report nothing. */
  function exitCodeOf(output) {
    const match = /^exit (\d+)/mu.exec(String(output ?? ''))
    return match === null ? null : Number(match[1])
  }

  /** Summary order: the heavier an action, the earlier it is reported. */
  const SUMMARY_ORDER = Object.freeze(['command', 'edit', 'image', 'read', 'search', 'todo', 'plan', 'mcp', 'cli', 'other'])

  /**
   * Fold the turn's tool kinds into the group header, e.g.
   * "执行了命令，修改了文件，读取了图片等".
   */
  function summarize(categories, status) {
    const seen = []
    for (const category of categories ?? []) {
      const id = typeof category === 'string' ? category : category?.id
      if (id === 'context' || id === undefined || seen.includes(id)) continue
      seen.push(id)
    }
    if (seen.length === 0) {
      return { title: emptyTitle(status), truncated: false }
    }
    const ranked = seen.slice().sort((left, right) => rankOf(left) - rankOf(right))
    const phrases = ranked.slice(0, 3).map(id => (KIND[id] ?? KIND.other).done)
    const truncated = ranked.length > 3
    return { title: `${phrases.join('，')}${truncated ? '等' : ''}`, truncated }
  }

  function rankOf(id) {
    const index = SUMMARY_ORDER.indexOf(id)
    return index === -1 ? SUMMARY_ORDER.length : index
  }

  function emptyTitle(status) {
    if (status === 'running') return '正在处理'
    if (status === 'error') return '执行失败'
    if (status === 'canceled') return '已停止'
    return '已完成'
  }

  /**
   * First line of the newest paragraph. While streaming, the line only takes
   * over once it is complete (a newline arrived) or has grown by a bounded
   * step; a freshly opened paragraph keeps the previous summary until its own
   * first line is written, so the row never flickers mid-word.
   */
  function reasoningSummary(previous, text, final) {
    const info = newestBlock(text)
    if (info === null) return ''
    const firstLine = info.block.split('\n')[0].trim()
    const prev = typeof previous === 'string' ? previous : ''
    if (firstLine === '') return final ? '' : prev
    const candidate = clip(firstLine, REASONING_LIMIT)
    if (final) return candidate
    if (info.fresh && !info.lineDone) return prev
    return advanceSummary(prev, candidate, info.lineDone)
  }

  function newestBlock(text) {
    const source = String(text ?? '').replace(/\r\n?/gu, '\n')
    const blocks = source.split(/\n{2,}/u).filter(block => block.trim() !== '')
    if (blocks.length === 0) return null
    const block = blocks[blocks.length - 1]
    return { block, fresh: blocks.length > 1, lineDone: block.includes('\n') }
  }

  function advanceSummary(prev, candidate, lineDone) {
    if (lineDone || prev === '') return candidate
    if (candidate === prev) return prev
    if (!candidate.startsWith(prev)) return candidate
    return candidate.length - prev.length >= REASONING_STEP ? candidate : prev
  }

  /** 8秒 / 1分7秒 / 1小时2分; empty when no timing is known. */
  function formatDuration(ms) {
    if (ms === null || ms === undefined || !Number.isFinite(Number(ms))) return ''
    const seconds = Math.max(0, Math.floor(Number(ms) / 1000))
    if (seconds < 60) return `${String(seconds)}秒`
    const minutes = Math.floor(seconds / 60)
    if (minutes < 60) {
      const rest = seconds % 60
      return rest === 0 ? `${String(minutes)}分` : `${String(minutes)}分${String(rest)}秒`
    }
    return `${String(Math.floor(minutes / 60))}小时${String(minutes % 60)}分`
  }

  /** Header text for a card: running counts up, finished reports the total. */
  function statusTitle(card, now) {
    const value = card === null || card === undefined ? null : card
    const status = value?.status ?? 'done'
    const elapsed = elapsedOf(value, now)
    // Sub-second turns read better without a clock than with "用时 0秒".
    const suffix = elapsed === null || elapsed < 1_000 ? '' : `，用时 ${formatDuration(elapsed)}`
    if (status === 'running') return `深度求索中${suffix}`
    if (status === 'error') return `失败${suffix}`
    if (status === 'canceled') return `已停止${suffix}`
    return `已完成${suffix}`
  }

  function elapsedOf(card, now) {
    if (card === null || card === undefined || card.startedAt === null || card.startedAt === undefined) return null
    if (card.endedAt !== null && card.endedAt !== undefined) return Math.max(0, card.endedAt - card.startedAt)
    if (Number.isFinite(Number(now))) return Math.max(0, Number(now) - card.startedAt)
    return null
  }

  /**
   * Keep a live title on screen for `minMs` before swapping it. `pending`
   * carries the value that lost the race so the caller can schedule a retry.
   */
  function stableTitle(state, next, now, minMs = MIN_TITLE_MS) {
    const current = state?.title ?? ''
    const lastSwapAt = Number(state?.lastSwapAt ?? 0)
    const pendingNext = typeof next === 'string' ? next : current
    if (pendingNext === current) return { title: current, lastSwapAt, pending: null }
    if (current === '' || Number(now) - lastSwapAt >= minMs) {
      return { title: pendingNext, lastSwapAt: Number(now), pending: null }
    }
    return { title: current, lastSwapAt, pending: pendingNext }
  }

  /** Keep the header visually still when a body collapses or expands. */
  function anchorScroll(scrollTop, anchorTopBefore, anchorTopAfter, maxScrollTop) {
    const next = Number(scrollTop) + (Number(anchorTopAfter) - Number(anchorTopBefore))
    const max = Math.max(0, Number(maxScrollTop) || 0)
    return Math.max(0, Math.min(next, max))
  }

  /** Only auto-scroll while the reader is already at the bottom. */
  function shouldFollow(scrollHeight, scrollTop, clientHeight, threshold = FOLLOW_THRESHOLD_PX) {
    return Number(scrollHeight) - Number(scrollTop) - Number(clientHeight) <= threshold
  }

  function turnStatus(messages) {
    let status = null
    let streaming = false
    for (const message of messages) {
      if (message.role !== 'assistant') continue
      if (message.status !== undefined) status = message.status
      if (message.streaming === true) streaming = true
    }
    if (status !== null && status !== 'running') return status
    if (streaming) return 'running'
    if (messages.some(message => message.role === 'tool' && message.status === 'running')) return 'running'
    if (messages.some(message => message.role === 'tool' && message.status === 'error')) return 'error'
    return status ?? 'done'
  }

  function reasoningRow(message, status) {
    const text = String(message.reasoning ?? '')
    if (text === '' && status !== 'running') return null
    return {
      kind: 'reasoning',
      id: `reasoning-${String(message.id ?? 'turn')}`,
      label: '思考',
      text,
      summary: reasoningSummary('', text, status !== 'running'),
      streaming: status === 'running'
    }
  }

  function toolRow(message) {
    const category = categoryOf(message.name, message.arguments)
    const startedAt = message.startedAt ?? null
    const endedAt = message.endedAt ?? null
    const status = message.status === 'running' || message.status === undefined ? 'running' : message.status
    return {
      kind: 'tool',
      id: String(message.id ?? `tool-${String(message.name ?? 'tool')}`),
      name: String(message.name ?? 'tool'),
      label: category.verb,
      category: category.id,
      target: toolTarget(message.name, message.arguments),
      status,
      exitCode: exitCodeOf(message.output),
      output: String(message.output ?? ''),
      startedAt,
      endedAt,
      durationMs: startedAt !== null && endedAt !== null ? Math.max(0, endedAt - startedAt) : null
    }
  }

  /**
   * Build one card from the messages of a turn (assistant + tool rows only).
   * `meta.context` lets the host inject the context row for the live turn; a
   * resumed session has no stored injection record and stays honest by omission.
   */
  function buildCard(turnMessages, index, meta) {
    const messages = Array.isArray(turnMessages) ? turnMessages : []
    const status = turnStatus(messages)
    const assistant = messages.findLast?.(message => message.role === 'assistant') ?? null
    const rows = buildRows(messages, assistant, status, meta?.context)
    const tools = rows.filter(row => row.kind === 'tool')
    const timing = timingOf(assistant, tools)
    const summary = summarize(tools.map(row => row.category), status)
    const reasoning = rows.find(row => row.kind === 'reasoning') ?? null
    return {
      id: String(assistant?.id ?? `turn-${String(index)}`),
      turn: index,
      status,
      startedAt: timing.startedAt,
      endedAt: timing.endedAt,
      durationMs: timing.durationMs,
      steps: Number(assistant?.steps ?? 0),
      toolCalls: tools.length,
      rows,
      summary,
      liveTitle: cardTitle(status, tools, reasoning, summary),
      hasAnswer: String(assistant?.text ?? '').trim() !== ''
    }
  }

  function cardTitle(status, tools, reasoning, summary) {
    return status === 'running' ? liveTitleOf(tools, reasoning) : summary.title
  }

  /** One clock for the header: the turn owns it, otherwise the tools do. */
  function timingOf(assistant, tools) {
    const startedAt = assistant?.startedAt ?? tools[0]?.startedAt ?? null
    const endedAt = assistant?.endedAt ?? lastEnd(tools)
    const durationMs = startedAt !== null && endedAt !== null ? Math.max(0, endedAt - startedAt) : null
    return { startedAt, endedAt, durationMs }
  }

  /** Context first, then the turn's thinking, then tool calls in arrival order. */
  function buildRows(messages, assistant, status, context) {
    const rows = []
    const injected = contextRow(context, assistant)
    if (injected !== null) rows.push(injected)
    if (assistant !== null) {
      const reasoning = reasoningRow(assistant, status)
      if (reasoning !== null) rows.push(reasoning)
    }
    for (const message of messages) {
      if (message.role === 'tool') rows.push(toolRow(message))
    }
    return rows
  }

  function contextRow(context, assistant) {
    if (context === null || context === undefined) return null
    if (context.turnId !== undefined && assistant !== null && context.turnId !== assistant.id) return null
    const detail = clip(context.detail, 100)
    return {
      kind: 'context',
      id: `context-${String(assistant?.id ?? 'turn')}`,
      label: '上下文注入',
      detail
    }
  }

  function lastEnd(tools) {
    let value = null
    for (const row of tools) {
      if (row.endedAt !== null) value = row.endedAt
    }
    return value
  }

  function liveTitleOf(tools, reasoning) {
    if (tools.length > 0) {
      const active = tools.find(row => row.status === 'running') ?? tools[tools.length - 1]
      return `正在${(KIND[active.category] ?? KIND.other).progress}`
    }
    if (reasoning !== null) return '正在思考'
    return '正在准备'
  }

  /** Split messages at user turns and build one card per non-empty turn. */
  function buildCards(messages, meta) {
    const list = Array.isArray(messages) ? messages : []
    const cards = []
    let bucket = []
    const flush = () => {
      if (bucket.length === 0) return
      if (bucket.some(message => message.role === 'assistant' || message.role === 'tool')) {
        cards.push(buildCard(bucket, cards.length + 1, meta))
      }
      bucket = []
    }
    for (const message of list) {
      if (message === null || typeof message !== 'object') continue
      if (message.role === 'user') {
        flush()
        continue
      }
      if (message.role === 'assistant' || message.role === 'tool') bucket.push(message)
    }
    flush()
    return cards
  }

  /**
   * Flatten messages into render units: a turn reads user bubble → its card →
   * the answer bubbles; tools and reasoning live inside the card; system rows
   * stay where they appeared. Keys are stable for keyed DOM reuse.
   */
  /**
   * 消息 → 时间线单元。
   *
   * `cache`（可选）保存上一次的 `{ messages, units }`：消息是追加式的，前缀不变时
   * 只重建最后一个回合，避免每帧对整段会话重算卡片与单元。
   */
  function buildTimeline(messages, meta, cache) {
    const list = Array.isArray(messages) ? messages : []
    const from = reuseStart(list, cache)
    const units = from === 0 || cache === undefined
      ? []
      : cache.units.filter(unit => unit.at < from)
    let turn = units.length === 0 ? 0 : units[units.length - 1].turn
    const cards = new Map(buildCards(from === 0 ? list : list.slice(from), meta).map(card => [card.id, card]))
    let index = from
    while (index < list.length) {
      const step = appendAt(list, index, turn, cards, units)
      index = step.next
      turn = step.turn
    }
    if (cache !== undefined) {
      cache.messages = list
      cache.units = units
    }
    markLive(list, units)
    return units
  }

  /**
   * 最后一个回合可能还在长（流式文本原地追加、工具结果陆续写入），所以它的单元
   * 每次都给一个新的 stamp 对象，强制重绘；更早的回合只认消息引用，引用没变就不动。
   * 用 `{}` 而不是计数器，是为了让增量结果与全量结果在结构上相等。
   */
  function markLive(list, units) {
    const from = lastUserIndex(list)
    for (const unit of units) {
      if (unit.at >= from) unit.stamp = {}
    }
  }

  function lastUserIndex(list) {
    for (let index = list.length - 1; index >= 0; index -= 1) {
      if (list[index]?.role === 'user') return index
    }
    return 0
  }

  /** 加一个消息位点；用户行同时开启回合、生成卡片并吞掉其后的回合内容。 */
  function appendAt(list, index, turn, cards, units) {
    const message = list[index]
    if (message === null || typeof message !== 'object') return { next: index + 1, turn }
    if (message.role !== 'user') {
      const unit = innerUnit(message, turn, index)
      if (unit !== null) units.push(unit)
      return { next: index + 1, turn }
    }
    turn += 1
    units.push({ key: `user:${String(message.id)}`, kind: 'user', message, turn, at: index, stamp: message })
    const stop = nextUserIndex(list, index + 1)
    const slice = list.slice(index + 1, stop)
    const card = cardFor(slice, cards)
    // The timeline owns the turn number, so a turn without a card earlier in
    // the session cannot shift the anchors the rail and the card both use.
    if (card !== undefined) {
      units.push({ key: `card:${card.id}`, kind: 'card', card: { ...card, turn }, at: index, stamp: slice.at(-1) })
    }
    for (let inner = index + 1; inner < stop; inner += 1) {
      const unit = innerUnit(list[inner], turn, inner)
      if (unit !== null) units.push(unit)
    }
    return { next: stop, turn }
  }

  /**
   * 可复用的前缀终点：最后一个 user 行。
   *
   * 一个回合（user 之后的 assistant/tool 行）在回合结束前都可能继续增长，所以
   * 只有它之前的单元能原样复用；引用比较只花常数级时间，不重建卡片。
   */
  function reuseStart(list, cache) {
    if (cache === undefined || cache.messages === null || cache.messages === undefined) return 0
    const previous = cache.messages
    const limit = Math.min(previous.length, list.length)
    let common = 0
    while (common < limit && previous[common] === list[common]) common += 1
    for (let index = common - 1; index >= 0; index -= 1) {
      if (list[index]?.role === 'user') return index
    }
    return 0
  }

  function nextUserIndex(messages, from) {
    let index = from
    while (index < messages.length && messages[index].role !== 'user') index += 1
    return index
  }

  /** A card is keyed by the last assistant of its turn, matching buildCards. */
  function cardFor(slice, cards) {
    let id = null
    for (const message of slice) {
      if (message.role === 'assistant') id = message.id
    }
    return id === null ? undefined : cards.get(String(id))
  }

  function innerUnit(message, turn, at) {
    if (message.role === 'system') return { key: `system:${String(message.id)}`, kind: 'system', message, at, stamp: message }
    if (message.role !== 'assistant') return null
    // Whitespace-only text is not an answer; a live caret still deserves a bubble.
    if (String(message.text ?? '').trim() === '' && message.streaming !== true) return null
    return { key: `answer:${String(message.id)}`, kind: 'answer', message, turn, at, stamp: message }
  }

  return {
    MIN_TITLE_MS,
    FOLLOW_THRESHOLD_PX,
    REASONING_LIMIT,
    REASONING_STEP,
    TARGET_LIMIT,
    KIND,
    KIND_NAMES,
    parseArguments,
    clip,
    categoryOf,
    toolTarget,
    exitCodeOf,
    summarize,
    reasoningSummary,
    formatDuration,
    statusTitle,
    stableTitle,
    anchorScroll,
    shouldFollow,
    buildCard,
    buildCards,
    buildTimeline
  }
})
