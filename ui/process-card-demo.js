/**
 * 过程卡零依赖演示：与桌面端同一条管线。
 *
 * 事件按时间表喂给 `ChatState.applyEvent`，视图侧只做两件事：
 * 1. rAF 合帧后 `ProcessCard.buildCards` 重建快照；
 * 2. `ProcessCardUI.update` 键控更新已有节点。
 * “朴素对照”用同一份状态整段 innerHTML 重绘并强制贴底，专门用来对比观感。
 */
(function () {
  'use strict'

  const Chat = window.ChatState
  const ProcessCard = window.ProcessCard
  const ProcessCardUI = window.ProcessCardUI
  const log = document.getElementById('log')
  const modeSelect = document.getElementById('mode')
  const speedSelect = document.getElementById('speed')
  const replayButton = document.getElementById('replay')

  const PROMPT = '把 test/slow.test.ts 跑一遍，失败就查原因并修掉'
  const ANSWER = '已修好并复跑通过：\n\n- 失败点：第 3 个用例等 5 秒超时，实际要 7 秒\n- 改动：把断言等待上限从 5000ms 提到 15000ms\n\n`npm run test:slow` 现在 3 passing。'

  const REASONING = [
    '用户让我把 slow.test.ts 跑一遍，失败就定位并修掉。\n',
    '先复现：直接跑慢测试，拿完整退出码和失败用例名。\n',
    '\n从输出看是第 3 个用例超时，',
    '阈值 5 秒、实际 7 秒；先读源码确认等待写在哪。\n',
    '\n改完只动等待上限，不碰被测逻辑，再复跑一次确认。\n'
  ]

  /** 一条回合的假事件流：推理、失败命令、读文件、读图片、修改、复跑、收尾。 */
  const ANSWER_CHUNKS = chunks(ANSWER, 3)
  const TEXT_AT = 5_150
  const TOTAL = TEXT_AT + ANSWER_CHUNKS.length * 55 + 120

  const TIMELINE = [
    { delay: 0, event: { type: 'turn-start', turnId: 'turn-1' } },
    ...REASONING.map((text, index) => ({ delay: 140 + index * 260, event: { type: 'reasoning-delta', text } })),
    { delay: 1_500, event: { type: 'step', step: 1 } },
    { delay: 1_550, event: toolStart('c1', 'bash', '{"command":"npm run test:slow -- --reporter=dot"}') },
    { delay: 2_200, event: toolEnd('c1', 'exit 1\n1 failing\n  slow.test.ts > 解析大文件 > 应在 5s 内完成\n  Error: timeout of 5000ms exceeded', true) },
    { delay: 2_450, event: toolStart('c2', 'read', '{"path":"test/slow.test.ts"}') },
    { delay: 2_800, event: toolEnd('c2', "await expect(run()).resolves.toBe('ok')") },
    { delay: 3_050, event: toolStart('c3', 'read', '{"path":"docs/process-card.png"}') },
    { delay: 3_320, event: toolEnd('c3', '[binary image 1280x820]') },
    { delay: 3_560, event: toolStart('c4', 'edit', '{"path":"test/slow.test.ts"}') },
    { delay: 3_900, event: toolEnd('c4', 'Edited test/slow.test.ts (1 replacement)') },
    { delay: 4_150, event: toolStart('c5', 'bash', '{"command":"npm run test:slow"}') },
    { delay: 4_800, event: toolEnd('c5', 'exit 0\n3 passing') },
    { delay: 5_050, event: { type: 'usage', usage: { totalTokens: 18_420 } } },
    ...ANSWER_CHUNKS.map((text, index) => ({ delay: TEXT_AT + index * 55, event: { type: 'text-delta', text } })),
    { delay: TOTAL, event: { type: 'turn-end', turnId: 'turn-1', text: ANSWER, steps: 5, toolCalls: 5 } }
  ]

  function toolStart(id, name, args) {
    return { type: 'tool-start', call: { id, name, arguments: args } }
  }

  function toolEnd(id, content, isError = false) {
    return { type: 'tool-end', call: { id }, content, isError }
  }

  /** Split an answer into small deltas, like a provider stream. */
  function chunks(text, size) {
    const out = []
    for (let index = 0; index < text.length; index += size) out.push(text.slice(index, index + size))
    return out
  }

  let state = Chat.emptyState()
  let liveTurnId = null
  let timers = []
  let frame = null
  let cards = new Map()
  let userNode = null
  let answerNode = null
  let runId = 0

  function reset() {
    runId += 1
    for (const timer of timers) clearTimeout(timer)
    timers = []
    if (frame !== null) cancelAnimationFrame(frame)
    frame = null
    for (const entry of cards.values()) entry.destroy()
    cards = new Map()
    state = Chat.emptyState()
    state.messages = [{ id: 'u1', role: 'user', text: PROMPT }]
    userNode = null
    answerNode = null
    liveTurnId = null
    log.replaceChildren()
    render()
  }

  function schedule() {
    if (frame !== null) return
    frame = requestAnimationFrame(() => {
      frame = null
      render()
    })
  }

  function apply(event) {
    state = Chat.applyEvent(state, event)
    if (event.type === 'turn-start') liveTurnId = event.turnId
    schedule()
  }

  function play() {
    const id = runId
    const speed = Number(speedSelect.value) || 1
    for (const step of TIMELINE) {
      timers.push(setTimeout(() => {
        if (id !== runId) return
        apply(step.event)
      }, step.delay / speed))
    }
  }

  function render() {
    const follow = ProcessCard.shouldFollow(log.scrollHeight, log.scrollTop, log.clientHeight)
    if (modeSelect.value === 'naive') renderNaive()
    else renderCards()
    if (follow) log.scrollTop = log.scrollHeight
  }

  function renderCards() {
    const snapshot = ProcessCard.buildCards(state.messages, {
      context: { turnId: liveTurnId, detail: 'deepseek/deepseek-v4-flash · ask' }
    })
    const nodes = [ensureUser()]
    for (const card of snapshot) {
      const existing = cards.get(card.id)
      const entry = existing === undefined
        ? ProcessCardUI.create({ model: ProcessCard, scroller: log, turn: card.turn })
        : existing
      if (existing === undefined) cards.set(card.id, entry)
      entry.update(card)
      nodes.push(entry.element)
    }
    const answer = ensureAnswer()
    if (answer !== null) nodes.push(answer)
    sync(nodes)
  }

  function ensureUser() {
    if (userNode === null) {
      userNode = document.createElement('div')
      userNode.className = 'bubble user'
      userNode.textContent = PROMPT
    }
    return userNode
  }

  function ensureAnswer() {
    const message = state.messages.findLast?.(item => item.role === 'assistant') ?? null
    const next = String(message?.text ?? '')
    if (next.trim() === '') return null
    if (answerNode === null) {
      answerNode = document.createElement('div')
      answerNode.className = 'bubble assistant'
      const text = document.createElement('div')
      text.className = 'bubble-text'
      answerNode.append(text)
    }
    const text = answerNode.firstChild
    if (text.textContent !== next) text.textContent = next
    markCaret(text, message?.streaming === true)
    return answerNode
  }

  /** Streaming caret lives inside the text node; removing it never rewrites text. */
  function markCaret(text, streaming) {
    const caret = text.querySelector('.caret')
    if (streaming && caret === null) {
      const mark = document.createElement('span')
      mark.className = 'caret'
      mark.textContent = '▍'
      text.append(mark)
    } else if (!streaming && caret !== null) {
      caret.remove()
    }
  }

  /** Naive: whole subtree rebuilt from a string on every chunk, always pinned. */
  function renderNaive() {
    const turn = state.messages.filter(item => item.role !== 'user')
    const reasoning = state.messages.findLast?.(item => item.role === 'assistant')?.reasoning ?? ''
    const answer = state.messages.findLast?.(item => item.role === 'assistant')?.text ?? ''
    const tools = turn.filter(item => item.role === 'tool')
    const title = state.busy ? '深度求索中' : '已完成'
    const lines = tools.map(item => `${item.name} ${short(item.arguments)} → ${item.status === 'running' ? '执行中' : String(item.output).split('\n')[0]}`)
    const html = [
      '<div class="naive-turn">',
      `<div class="naive-title">${title}</div>`,
      reasoning === '' ? '' : `<div class="naive-line">思考：${escapeHtml(reasoning)}</div>`,
      ...lines.map(line => `<div class="naive-line">${escapeHtml(line)}</div>`),
      `<div class="naive-answer">${escapeHtml(answer)}</div>`,
      '</div>'
    ].join('')
    log.innerHTML = html
    log.scrollTop = log.scrollHeight
  }

  function short(raw) {
    const text = String(raw ?? '')
    return text.length > 60 ? `${text.slice(0, 59)}…` : text
  }

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"]/gu, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char])
  }

  /** Insert/reorder nodes without re-creating the ones already mounted. */
  function sync(nodes) {
    let cursor = log.firstChild
    for (const node of nodes) {
      if (node === cursor) {
        cursor = cursor.nextSibling
        continue
      }
      log.insertBefore(node, cursor)
    }
    while (cursor !== null) {
      const next = cursor.nextSibling
      cursor.remove()
      cursor = next
    }
  }

  modeSelect.addEventListener('change', () => {
    log.replaceChildren()
    cards = new Map()
    userNode = null
    answerNode = null
    render()
  })
  speedSelect.addEventListener('change', () => {
    reset()
    play()
  })
  replayButton.addEventListener('click', () => {
    reset()
    play()
  })

  reset()
  play()
})()
