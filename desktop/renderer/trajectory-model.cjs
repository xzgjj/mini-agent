/**
 * 轨迹账本模型：把「原始消息 + 每回合统计」折成可渲染的行。
 *
 * 结构照 DSH 的 trajectory：轮（turn）→ 步（step）→ 记录（record）。
 * 记录身份稳定（`turnIndex + step + callId`），所以过滤、折叠、重绘都不会
 * 丢掉选中的行，也不依赖数组下标。
 *
 * 纯函数：输入是 `session.trace` 的原始消息与 `turn-stats`，输出 plain rows。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.TrajectoryModel = factory()
})(globalThis, function () {
  'use strict'

  const SUMMARY_LIMIT = 80
  const DETAIL_LIMIT = 4000

  const KIND_LABEL = { user: '用户', assistant: '助手', tool: '工具' }

  function number(value) {
    const parsed = Number(value)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
  }

  /** Markdown/空白压成一行，表格里只留结论。 */
  function oneLine(text, limit = SUMMARY_LIMIT) {
    const raw = String(text ?? '')
      .replace(/```[\s\S]*?```/gu, block => block.replace(/```[a-zA-Z]*\n?/gu, ' ').replace(/```/gu, ' '))
      .replace(/^#{1,6}\s+/gmu, '')
      .replace(/!\[[^\]]*\]\([^)]*\)/gu, '')
      .replace(/\[([^\]]*)\]\([^)]*\)/gu, '$1')
      .replace(/[*_`>]/gu, '')
      .replace(/\s+/gu, ' ')
      .trim()
    if (limit <= 0) return raw
    return raw.length > limit ? `${raw.slice(0, Math.max(0, limit - 1))}…` : raw
  }

  /** 工具参数里最像「目标」的字段，否则退回首个非空值。 */
  function targetOf(raw) {
    const text = String(raw ?? '').trim()
    if (text === '') return ''
    try {
      const parsed = JSON.parse(text)
      if (parsed !== null && typeof parsed === 'object') {
        for (const key of ['path', 'file_path', 'filePath', 'command', 'query', 'url', 'pattern', 'prompt']) {
          if (typeof parsed[key] === 'string' && parsed[key].trim() !== '') return oneLine(parsed[key], 60)
        }
        const first = Object.values(parsed).find(value => typeof value === 'string' && value.trim() !== '')
        if (typeof first === 'string') return oneLine(first, 60)
      }
    } catch {
      return oneLine(text, 60)
    }
    return oneLine(text, 60)
  }

  function clip(text) {
    const raw = String(text ?? '')
    return raw.length > DETAIL_LIMIT ? `${raw.slice(0, DETAIL_LIMIT)}\n…（已截断）` : raw
  }

  /** 统计里的步：按数组顺序对应回合内的 assistant 消息。 */
  function stepsOf(turn) {
    return Array.isArray(turn?.steps) ? turn.steps : []
  }

  /**
   * 构建账本。
   * @param input.messages - `session.trace` 的原始消息（system/user/assistant/tool）。
   * @param input.turns - `turn-stats` 数组，按 turnIndex 对齐；缺失则数字留空。
   * @param input.query - 搜索词（大小写不敏感），空串不过滤。
   * @returns `{ groups, rowCount, records }`
   */
  function build(input) {
    const messages = Array.isArray(input?.messages) ? input.messages : []
    const query = String(input?.query ?? '').trim().toLowerCase()
    const statsByTurn = new Map()
    for (const turn of Array.isArray(input?.turns) ? input.turns : []) {
      if (turn !== null && typeof turn === 'object') statsByTurn.set(Number(turn.turnIndex), turn)
    }

    // Tool output is stored on the tool message, not on the assistant call.
    const outputs = new Map()
    for (const message of messages) {
      if (message?.role === 'tool' && message.toolCallId !== undefined) {
        outputs.set(String(message.toolCallId), String(message.content ?? ''))
      }
    }

    const groups = []
    let current = null
    let ordinal = 0
    let stepCursor = 0

    const openGroup = turnIndex => {
      current = { id: `turn-${String(turnIndex)}`, turnIndex, title: '', meta: '', rows: [], collapsed: false }
      stepCursor = 0
      groups.push(current)
      return current
    }

    for (const message of messages) {
      if (message === null || typeof message !== 'object') continue
      // The system prompt is scaffolding, not ledger content: showing 8 KB of
      // prompt text in every session buries the records that matter.
      if (message.role === 'system') continue
      if (message.role === 'user') {
        ordinal += 1
        const group = openGroup(ordinal)
        group.rows.push({
          id: `t${String(ordinal)}-u`,
          groupId: group.id,
          kind: 'user',
          label: KIND_LABEL.user,
          summary: oneLine(message.content) || '（空消息）',
          detail: clip(message.content),
          actor: 'user',
          input: null,
          output: null,
          think: null,
          seconds: null,
          tone: 'user'
        })
        continue
      }
      if (current === null) openGroup(0)
      if (message.role !== 'assistant') continue

      const turn = statsByTurn.get(ordinal)
      const step = stepsOf(turn)[stepCursor] ?? null
      stepCursor += 1
      const usage = step?.usage ?? {}
      const completion = number(usage.completionTokens)
      const reasoning = number(usage.reasoningTokens)
      const calls = Array.isArray(message.toolCalls) ? message.toolCalls : []
      const text = oneLine(message.content)
      const reason = String(message.reasoningContent ?? '')
      const summary = text !== '' ? text : calls.length > 0 ? '（仅工具调用）' : reason !== '' ? '（仅思考）' : '（空回复）'
      const startedAt = number(step?.startedAt)
      const endedAt = number(step?.endedAt)
      const stepIndex = step?.index ?? stepCursor
      current.rows.push({
        id: `t${String(ordinal)}-s${String(stepIndex)}`,
        groupId: current.id,
        kind: 'assistant',
        label: KIND_LABEL.assistant,
        summary,
        detail: [text, reason === '' ? '' : `\n\n[思考]\n${reason}`].join('').trim(),
        actor: String(turn?.model ?? ''),
        input: number(usage.promptTokens) > 0 ? number(usage.promptTokens) : null,
        output: completion > 0 ? Math.max(0, completion - reasoning) : null,
        think: reasoning > 0 ? reasoning : null,
        seconds: startedAt > 0 && endedAt >= startedAt ? endedAt - startedAt : null,
        tone: 'assistant'
      })

      for (const call of calls) {
        const callId = String(call.id ?? '')
        const toolStat = (Array.isArray(step?.toolCalls) ? step.toolCalls : []).find(item => String(item.id) === callId) ?? null
        const output = outputs.get(callId) ?? ''
        const toolName = String(call.name ?? toolStat?.name ?? 'tool')
        const callAt = number(toolStat?.callAt)
        const resultAt = number(toolStat?.resultAt)
        const isError = toolStat?.isError === true || /^ERROR /u.test(output)
        current.rows.push({
          id: `t${String(ordinal)}-s${String(stepIndex)}-c${callId === '' ? String(current.rows.length) : callId}`,
          groupId: current.id,
          kind: 'tool',
          label: KIND_LABEL.tool,
          summary: `${toolName}${targetOf(call.arguments) === '' ? '' : ` · ${targetOf(call.arguments)}`}${output === '' ? '' : ` → ${oneLine(output, 60)}`}`,
          detail: [`$ ${toolName} ${String(call.arguments ?? '')}`.trim(), output === '' ? '（无输出）' : clip(output)].join('\n\n'),
          actor: toolName,
          input: null,
          output: null,
          think: null,
          seconds: callAt > 0 && resultAt >= callAt ? resultAt - callAt : null,
          tone: isError ? 'error' : 'tool'
        })
      }
    }

    for (const group of groups) {
      const stats = statsByTurn.get(group.turnIndex) ?? null
      const steps = stepsOf(stats)
      const duration = number(stats?.endedAt) > number(stats?.startedAt) ? number(stats.endedAt) - number(stats.startedAt) : null
      group.title = group.turnIndex === 0 ? '会话' : `第 ${String(group.turnIndex)} 轮`
      group.meta = [
        steps.length > 0 ? `${String(steps.length)} 步` : '',
        stats?.model ?? '',
        duration === null ? '' : `${(duration / 1000).toFixed(1)}s`
      ].filter(Boolean).join(' · ')
      group.collapsed = false
    }

    const all = []
    for (const group of groups) {
      for (const row of group.rows) all.push(row)
    }
    const filteredGroups = query === ''
      ? groups
      : groups
        .map(group => ({ ...group, rows: group.rows.filter(row => matches(row, query)) }))
        .filter(group => group.rows.length > 0)
    const records = []
    for (const group of filteredGroups) {
      for (const row of group.rows) records.push(row)
    }
    return {
      groups: filteredGroups,
      rowCount: records.length,
      records,
      searching: query !== '',
      checkpoint: input?.checkpoint ?? null
    }
  }

  function matches(row, query) {
    return `${row.label} ${row.kind} ${row.summary} ${row.detail} ${row.actor}`.toLowerCase().includes(query)
  }

  return { build, oneLine, targetOf, KIND_LABEL }
})
