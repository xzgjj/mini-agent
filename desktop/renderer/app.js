/**
 * Desktop renderer: native chat + trace over the Agent RPC bridge.
 *
 * No Node and no filesystem here. Every privileged action goes through the
 * preload surface (`window.miniAgent`); view-model transitions live in the
 * pure `ChatState` module so they can be unit-tested without Electron.
 */
const api = window.miniAgent
const Chat = window.ChatState
const Workspaces = window.WorkspaceState
const Completion = window.Completion
const TurnRail = window.TurnRail
const TurnRailUI = window.TurnRailUI
const ProcessCard = window.ProcessCard
const ScrollPolicy = window.ScrollPolicy
const ProcessCardUI = window.ProcessCardUI
const MiniMarkdown = window.MiniMarkdown
const ComposerModel = window.ComposerModel
const SettingsNav = window.SettingsNav
const SettingsModel = window.SettingsModel
const FoldCommon = window.FoldCommon
const BalanceModel = window.BalanceModel
const AttachmentModel = window.AttachmentModel
const AttachmentUI = window.AttachmentUI
const StatsModel = window.StatsModel
const StatsPillsUI = window.StatsPillsUI
const UpdateModel = window.UpdateModel
const TurnTail = window.TurnTail
const TurnTailUI = window.TurnTailUI
const VoiceWav = window.VoiceWav
const VoiceInput = window.VoiceInput
const TrajectoryModel = window.TrajectoryModel
const TrajectoryUI = window.TrajectoryUI
const $ = id => document.getElementById(id)

let state = Chat.emptyState()
let sessions = []
let workspaces = []
let settings = null
/** 余额快照独立于设置整包：打开余额页才拉，失败不拖慢其它页。 */
let balance = null
let balanceFetchedAt = 0
let balanceLoading = false
let dialogProvider = null
let workspace = ''
let frame = null
let traceVisible = false
let completion = null
let completionSeq = 0
let rail = null
let railPending = false
let statsPills = null
let trajectory = null
let voice = null
/** 语音识别插件快照：主进程推状态，renderer 只渲染。 */
let speechState = null
/** Last `session.trace` payload; stats and the ledger both read from it. */
let traceData = null
let traceQuery = ''
/** Build version from the doctor payload; used by the General update row. */
let appVersion = ''
let trajFolded = false
let traceTimer = null
/** Lazily mounted resource view (P24-1); the registry lives in lib/viewer-*.mjs. */
let resourceView = null
let viewerRegistry = null
/** Per-session view cache: background turns keep folding into their own state. */
const sessionStates = new Map()
/** Sessions with a turn in flight, including ones not on screen. */
const runningSessions = new Set()

function toast(message, isError = false) {
  const node = $('toast')
  node.textContent = message
  node.classList.toggle('is-error', isError)
  node.hidden = false
  clearTimeout(node._timer)
  node._timer = setTimeout(() => { node.hidden = true }, 2600)
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Clipboard bridge: preload answers `{ ok }`, the copy UI wants a boolean. */
async function copyText(text) {
  const result = await window.miniAgent.clipboard.write(text)
  return result?.ok === true
}

/** Workspace-relative path for the viewer contract; absolute paths are rebased. */
function viewerPath(path) {
  const raw = String(path ?? '')
  if (workspace === '') return raw
  const normalized = raw.replaceAll('\\', '/')
  const root = workspace.replaceAll('\\', '/').replace(/\/+$/u, '')
  return normalized.startsWith(`${root}/`) ? normalized.slice(root.length + 1) : normalized
}

/** Mount once; registry/match load through the module script in index.html. */
function ensureResourceView() {
  if (resourceView !== null) return resourceView
  if (window.ResourceView === undefined || window.ViewerRegistry === undefined) return null
  viewerRegistry = window.ViewerRegistry.createViewerRegistry()
  resourceView = window.ResourceView.mountResourceView({
    document,
    container: $('resource-view'),
    bridge: window.miniAgent.viewer
  })
  return resourceView
}

/** Open one resource tab; unknown types fall through to binary-download. */
function openResource(input) {
  const view = ensureResourceView()
  if (view === null) {
    toast('资源视图尚未就绪', true)
    return
  }
  const path = viewerPath(input?.path)
  if (path === '') return
  const match = window.ViewerMatch.matchViewer(path, undefined, viewerRegistry.list())
  view.open({ path, viewerId: match.viewer?.id ?? 'binary-download', why: match.why })
}

function boot() {
  mountTurnRail()
  mountStats()
  mountTrajectory()
  window.CopyUI.mount({ log: $('chat-log'), write: copyText })
  bindChrome()
  bindComposer()
  bindUpdate()
  mountVoice()
  bindSpeechPlugin()
  mountAttachments()
  bindSettings()
  api.agent.onEvent(onAgentEvent)
  api.app.onTheme(() => updateTheme())
  void start().catch(error => {
    toast(`启动失败：${errorText(error)}`, true)
    pushSystem(`启动失败：${errorText(error)}`, 'danger')
  })
}

function mountTurnRail() {
  rail = TurnRailUI.createTurnRail({
    slot: $('turn-rail-slot'),
    transcript: $('chat-log'),
    rail: TurnRail,
    onNavigate: item => rail.scrollToTurn(item.turn)
  })
  setInterval(() => {
    if (document.hidden || traceVisible) return
    rail?.sample()
  }, 500)
}

/** 统计药丸：只吃 `state.turns`，直播回合由 `turn-stats` 逐帧替换。 */
function mountStats() {
  statsPills = StatsPillsUI.create({ root: $('composer-stats'), Stats: StatsModel })
}

/** 轨迹表：行交给详情抽屉，折叠状态留在 UI 模块里。 */
function mountTrajectory() {
  trajectory = TrajectoryUI.create({
    mount: $('trace-table'),
    Stats: StatsModel,
    onSelect: openTraceRow
  })
}

function openTraceRow(row) {
  $('trace-drawer-title').textContent = `${row.label} · ${row.summary}`
  $('trace-drawer-body').textContent = row.detail === '' ? '（无内容）' : row.detail
  $('trace-drawer').hidden = false
}

/** Rebuild rail marks only when the turn ladder can have changed. */
function refreshRail() {
  if (rail === null) return
  rail.setItems(TurnRail.itemsFromMessages(state.messages))
  railPending = true
}

async function start() {
  const appState = await api.app.state()
  workspace = appState.workspace
  $('status-cwd').textContent = shortPath(workspace)
  updateTheme()
  await refreshWorkspaces()
  await Promise.all([refreshSessions(), refreshSettings()])
  await startAgent({ newSession: true })
  void refreshUpdate()
}

async function startAgent({ session = null, newSession = false, restart = false } = {}) {
  const permission = state.permission || 'ask'
  try {
    const init = await api.agent.start({ session, permission, newSession: session === null && newSession, restart })
    applyInit(init, permission)
    render()
    await refreshSessions()
    if (state.session !== null) void refreshTrace()
  } catch (error) {
    setLive('error')
    pushSystem(`Agent 启动失败：${errorText(error)}。先检查登录/API key 与工作区。`, 'danger')
    toast(`Agent 启动失败：${errorText(error)}`, true)
  }
}

function initState(init, permission) {
  const next = Chat.emptyState()
  next.session = init.session ?? null
  next.handle = init.handle ?? null
  next.permission = init.permission ?? permission
  next.model = modelRef(init.model) ?? next.model
  next.contextWindow = Number(init.contextWindow ?? 0)
  next.contextLimit = Number(init.contextWindowLimit ?? next.contextWindow)
  next.imageCapability = typeof init.imageCapability === 'string' ? init.imageCapability : 'unknown'
  next.messages = Chat.fromHistory(init.messages ?? [])
  next.turns = normalizeTurns(init.turns)
  return next
}

/** The `provider/model` label of an initialize payload, or null when absent. */
function modelRef(value) {
  if (typeof value !== 'object' || value === null) return null
  return `${String(value.provider ?? '')}/${String(value.model ?? '')}`
}

/** Kept rows must be structurally usable by the trajectory view. */
function normalizeTurns(value) {
  if (!Array.isArray(value)) return []
  return value.filter(item => item !== null && typeof item === 'object' && typeof item.turnId === 'string')
}

function applyInit(init, permission) {
  state = initState(init, permission)
  chatPinPending = true
  // 附件属于当前草稿，换会话不把它带过去。
  clearAttachments()
  resetTraceView()
  const key = activeKey()
  if (key !== null) sessionStates.set(key, state)
  setLive('live')
  rail?.resetView()
  refreshRail()
}

function activeKey() {
  return state.session ?? state.handle ?? null
}

function cacheActive() {
  const key = activeKey()
  if (key === null) return
  sessionStates.set(key, state)
}

function isTurnEnd(event) {
  return event.type === 'turn-end' || event.type === 'turn-error' || event.type === 'agent-exit'
}

function onAgentEvent(event) {
  if (!event || typeof event.type !== 'string') return
  if (consumeSubagentEvent(event)) return
  const key = activeKey()
  const sessionId = typeof event.sessionId === 'string' ? event.sessionId : null
  if (sessionId !== null && sessionId !== key) {
    applyBackgroundEvent(sessionId, event)
    return
  }
  const previousKey = key
  state = Chat.applyEvent(state, event)
  if (event.type === 'session') rebindSessionView(previousKey)
  if (event.type === 'turn-start' && state.session !== null) runningSessions.add(state.session)
  if (isTurnEnd(event) && state.session !== null) runningSessions.delete(state.session)
  afterEvent(event)
  scheduleRender()
}

/** A blank conversation got a real id: move its cached view before later frames. */
function rebindSessionView(previousKey) {
  if (state.session === null) return
  sessionStates.delete(previousKey)
  sessionStates.set(state.session, state)
  state.handle = null
}

/** Child lifecycle frames feed the settings list, not the chat transcript. */
function consumeSubagentEvent(event) {
  if (event.type !== 'subagent.started' && event.type !== 'subagent.finished') return false
  const snapshot = event.subagent
  if (snapshot !== null && typeof snapshot === 'object') subagentRuns.set(snapshot.id, snapshot)
  if (settingsPage === 'subagents') renderSubagents()
  return true
}

/** Fold a frame for a session that is not on screen; never touch the active view. */
function applyBackgroundEvent(sessionId, event) {
  if (event.type === 'turn-start') runningSessions.add(sessionId)
  if (isTurnEnd(event)) runningSessions.delete(sessionId)
  const cached = sessionStates.get(sessionId)
  if (cached !== undefined) sessionStates.set(sessionId, Chat.applyEvent(cached, event))
  if (event.type === 'turn-start' || isTurnEnd(event)) {
    renderWorkspaceList()
    void refreshSessions()
  }
  if (event.type === 'agent-exit') {
    toast('后台会话的 Agent 已退出', true)
    void refreshSessions()
  }
}

function afterEvent(event) {
  if (event.type === 'turn-start') {
    renderWorkspaceList()
    void refreshSessions()
  }
  // 回答结束把视图对齐到最后一条回答：用户不必手动往下找结果。
  if (event.type === 'turn-end' || event.type === 'turn-error') {
    refreshRail()
    pinChat()
  }
  touchBalanceAfter(event)
  if (event.type === 'session' || event.type === 'turn-end' || event.type === 'turn-error') void refreshSessions()
  if (event.type === 'turn-end' && traceVisible) void refreshTrace()
  if (event.type === 'permission-changed') markPermission()
  if (event.type === 'config') applyConfigEvent(event)
  if (event.type === 'agent-exit') setLive('offline')
}

/** 一回合结束后余额可能已变：标脏，余额页开着就立刻重查。 */
function touchBalanceAfter(event) {
  if (event.type !== 'turn-end') return
  balanceFetchedAt = 0
  if (!$('settings').hidden && settingsPage === 'balance') void refreshBalance({ force: true })
}

function applyConfigEvent(event) {  if (event.model !== undefined) $('status-model').textContent = String(event.model.model ?? event.model)
  $('chat-sub').textContent = modelLine()
}

function pushSystem(text, tone = 'muted') {
  state.messages = [...state.messages, { id: `sys${String(Date.now())}`, role: 'system', text, tone }]
  scheduleRender()
}

function scheduleRender() {
  if (frame !== null) return
  frame = requestAnimationFrame(() => {
    frame = null
    render()
  })
}

function render() {
  renderHeader()
  renderChat()
  renderApproval()
  renderGoal()
  renderStatus()
  renderStats()
  if (railPending) {
    railPending = false
    rail?.sample()
  }
}

function renderHeader() {
  const hasSession = state.session !== null
  const title = state.title || (hasSession ? `对话 ${state.session}` : '新对话')
  $('chat-title').textContent = title
  $('chat-sub').textContent = modelLine()
  // One primary slot: while a turn runs Stop replaces Send in place, so the
  // click target does not move and there is no small ghost button to miss.
  const submit = ComposerModel.submitState(state.busy)
  $('stop').hidden = submit.stopHidden
  $('send').hidden = submit.sendHidden
  $('send').disabled = state.busy
  $('composer-hint').textContent = submit.hint
  $('composer-model').textContent = state.model === null ? '默认模型' : String(state.model)
  $('composer-permission').textContent = state.permission === null ? 'ask' : String(state.permission)
}

function modelLine() {
  const model = state.model === null ? '—' : String(state.model)
  const window = state.contextWindow > 0 ? `窗口 ${Chat.formatTokens(state.contextWindow)}` : '窗口 —'
  const cap = state.contextLimit > state.contextWindow ? `（设置 ${Chat.formatTokens(state.contextLimit)}，按模型上限）` : ''
  return `${model} · ${window}${cap}`
}

/** Keyed entries by unit, so a frame only touches what actually changed. */
const chatUnits = new Map()
/** Last timeline, so only the still-growing turn is rebuilt. */
const timelineCache = { messages: null, units: [] }
/** 用户是否贴在底部；只有它（或显式的发送/完成/切会话）才允许拉动视图。 */
let chatStick = true
/** 切开/载入会话后的第一帧要落到底部。 */
let chatPinPending = false

function renderChat() {
  const log = $('chat-log')
  const pin = chatPinPending || ScrollPolicy.shouldPin('frame', chatStick)
  chatPinPending = false
  if (state.messages.length === 0) {
    resetChatUnits()
    // Build the opening state once: a later render must not restart its entrance
    // animation, which would replay the same motion under the reader's eyes.
    if (log.querySelector('.chat-empty') === null) log.replaceChildren(emptyChat())
    return
  }
  const alive = new Set()
  log.querySelector('.chat-empty')?.remove()
  let previous = null
  for (const unit of ProcessCard.buildTimeline(state.messages, undefined, timelineCache)) {
    alive.add(unit.key)
    const node = unitNode(unit, log)
    // 只在位置真的不对时才动 DOM：每帧 append 既有节点会不断把这些节点搬到末尾。
    const at = previous === null ? log.firstChild : previous.nextSibling
    if (node.parentNode !== log || node !== at) log.insertBefore(node, at)
    previous = node
  }
  for (const [key, entry] of chatUnits) {
    if (alive.has(key)) continue
    entry.destroy()
    entry.node.remove()
    chatUnits.delete(key)
  }
  if (pin) {
    // 贴底时浏览器会把内容增长换算成更大的 scrollHeight，这里显式落到底；
    // 不贴底就什么都不做——用户正在读历史，不该被新内容推走。
    log.scrollTop = log.scrollHeight
  }
}

/** 强制落到最底部（发送、回答结束、切会话），并跟一张后续帧对齐图片等异步高度。 */
function pinChat() {
  const log = $('chat-log')
  chatStick = true
  log.scrollTop = log.scrollHeight
  requestAnimationFrame(() => {
    if (chatStick) log.scrollTop = log.scrollHeight
  })
}

function resetChatUnits() {
  for (const entry of chatUnits.values()) entry.destroy()
  chatUnits.clear()
  timelineCache.messages = null
  timelineCache.units = []
}

/** 统计是另一条事件流：消息引用没变时也要把已显示回合的尾部补全。 */
function refreshTurnTails() {
  for (const entry of chatUnits.values()) entry.refresh?.()
}

function emptyChat() {
  const empty = document.createElement('div')
  empty.className = 'chat-empty'
  empty.innerHTML = '<div class="chat-empty-title">此刻开始</div>'
  return empty
}

function unitNode(unit, log) {
  let entry = chatUnits.get(unit.key)
  if (entry === undefined) {
    entry = createUnit(unit, log)
    entry.stamp = undefined
    chatUnits.set(unit.key, entry)
  }
  // 单元的内容引用没变就不重建：已完成回合的 Markdown 与卡片不会被逐帧重算。
  if (entry.stamp !== unit.stamp) {
    entry.update(unit)
    entry.stamp = unit.stamp
  }
  return entry.node
}

function createUnit(unit, log) {
  if (unit.kind === 'card') return cardUnit(unit, log)
  if (unit.kind === 'user') return bubbleUnit()
  if (unit.kind === 'answer') return answerUnit()
  return systemUnit()
}

/** The card keeps its own collapse state; the host only forwards snapshots. */
function cardUnit(unit, log) {
  const view = ProcessCardUI.create({ model: ProcessCard, scroller: log, turn: unit.card.turn, onOpenResource: openResource })
  return { node: view.element, update: next => view.update(next.card), destroy: () => view.destroy() }
}

function bubbleUnit() {
  const node = document.createElement('div')
  node.className = 'bubble user'
  return {
    node,
    update(unit) {
      node.textContent = unit.message.text ?? ''
      if (unit.turn > 0) node.dataset.chatTurn = String(unit.turn)
    },
    destroy: () => {}
  }
}

function answerUnit() {
  const node = document.createElement('div')
  node.className = 'bubble assistant'
  const text = document.createElement('div')
  text.className = 'bubble-text md'
  const caret = document.createElement('span')
  caret.className = 'caret'
  caret.textContent = '▍'
  const view = MiniMarkdown.create(text, { write: copyText })
  const tail = TurnTailUI.create({ write: copyText })
  node.append(text, tail.element)
  let current = null
  return {
    node,
    update(unit) {
      current = unit
      const source = unit.message.text ?? ''
      // 复制要拿到原始 Markdown（含围栏与星号），渲染结果只给人看。
      text.mdSource = source
      view.update(source, { streaming: unit.message.streaming === true })
      if (unit.message.streaming === true) (text.lastElementChild ?? text).append(caret)
      else caret.remove()
      tail.update(TurnTail.view(unit.message, state.turns, unit.turn, Date.now()))
    },
    /** 轨迹统计后到：消息没变，但步数/用量/时间可以补全。 */
    refresh() {
      if (current === null) return
      tail.update(TurnTail.view(current.message, state.turns, current.turn, Date.now()))
    },
    destroy: () => {
      view.destroy()
      tail.destroy()
    }
  }
}

function systemUnit() {
  const node = document.createElement('div')
  return {
    node,
    update(unit) {
      node.className = `system-row${unit.message.tone === 'danger' ? ' is-danger' : ''}`
      node.textContent = unit.message.text ?? ''
    },
    destroy: () => {}
  }
}

/** Goal strip: objective, phase, round/token budget and one pause/resume action. */
const GOAL_PHASE_LABELS = { active: '进行中', paused: '已暂停', blocked: '受阻', complete: '已完成' }

function goalPhaseLabel(phase) {
  return GOAL_PHASE_LABELS[phase] ?? String(phase)
}

function goalMetaText(goal) {
  const parts = [
    `轮 ${String(goal.roundsStarted ?? 0)}/${String(goal.maxRounds ?? 0)}`,
    `token ${Chat.formatTokens(goal.tokensUsed ?? 0)}/${Chat.formatTokens(goal.maxTokens ?? 0)}`,
    goal.armed ? '续行中' : '续行停'
  ]
  if (goal.blocker) parts.push(`${goal.blocker.code}：${goal.blocker.message}`)
  return parts.join(' · ')
}

function goalToggleState(goal) {
  if (goal.phase === 'complete') return { label: '继续', hidden: true, disabled: true }
  const disabled = goal.phase === 'blocked' && goal.blocker?.code === 'round-limit'
  return { label: goal.armed ? '暂停' : '继续', hidden: false, disabled }
}

function renderGoal() {
  const goal = state.goal
  const strip = $('goal-strip')
  if (!goal) {
    strip.hidden = true
    return
  }
  strip.hidden = false
  strip.dataset.phase = String(goal.phase)
  $('goal-phase').textContent = `目标 · ${goalPhaseLabel(goal.phase)}`
  $('goal-objective').textContent = String(goal.objective ?? '')
  $('goal-meta').textContent = goalMetaText(goal)
  const toggle = goalToggleState(goal)
  $('goal-toggle').textContent = toggle.label
  $('goal-toggle').hidden = toggle.hidden
  $('goal-toggle').disabled = toggle.disabled
}

function renderApproval() {
  const box = $('approval')
  const pending = state.pending
  if (pending === null || pending === undefined) {
    box.hidden = true
    return
  }
  box.hidden = false
  $('approval-title').textContent = pending.title
  $('approval-detail').textContent = pending.detail
  $('approval-body').textContent = pending.body
  $('approval-body').hidden = pending.body === ''
  $('approval-allow').textContent = pending.kind === 'plan' ? '批准并继续' : '允许'
  $('approval-deny').textContent = pending.kind === 'plan' ? '拒绝，保持只读' : '拒绝'
}

function renderStatus() {
  $('status-model').textContent = state.model === null ? '—' : String(state.model)
  $('status-permission').textContent = state.permission
  $('status-tokens').textContent = `${Chat.formatTokens(state.tokens)} tok`
  $('status-context').textContent = state.contextWindow > 0
    ? `ctx ${Chat.formatTokens(state.contextWindow)}${state.contextLimit > state.contextWindow ? ` / ${Chat.formatTokens(state.contextLimit)}` : ''}`
    : 'ctx —'
  $('context-state').textContent = state.contextWindow > 0
    ? `${Chat.formatTokens(state.contextWindow)}${state.contextLimit > state.contextWindow ? ` · 设置 ${Chat.formatTokens(state.contextLimit)}（按模型上限）` : ''}`
    : '—'
  $('status-cwd').textContent = shortPath(workspace)
  markPermission()
}

function renderStats() {
  statsPills?.update(StatsModel.statsView(state.turns, state.contextWindow))
}

function setLive(kind) {
  const dot = $('live-dot')
  dot.classList.toggle('is-live', kind === 'live')
  dot.classList.toggle('is-error', kind === 'error')
  $('live-label').textContent = kind
}

async function sendPrompt() {
  const input = $('prompt')
  const text = input.value.trim()
  if ((text === '' && attachments.length === 0) || state.busy) return
  const command = text.startsWith('/') ? text.split(/\s+/u)[0] : ''
  if (command !== '' && Completion.SLASH_COMMANDS.some(item => item.name === command)) {
    closeCompletion()
    input.value = ''
    autoGrow()
    await executeSlash(text)
    return
  }
  let outgoing
  try {
    outgoing = await composeOutgoing(text)
  } catch (error) {
    // 读附件失败时保留输入框内容，用户可以移除附件后再发。
    state.busy = false
    toast(`附件读取失败：${errorText(error)}`, true)
    return
  }
  const shown = draftWithAttachmentNote(text)
  input.value = ''
  autoGrow()
  closeCompletion()
  clearAttachments()
  state.lastError = null
  state.messages = [...state.messages, { id: `u${String(Date.now())}`, role: 'user', text: shown }]
  state.busy = true
  refreshRail()
  // 自己发消息一定对齐自己的消息：强制贴底，不等用户先滚到底。
  chatStick = true
  render()
  pinChat()
  try {
    await api.agent.prompt(outgoing.text, state.session, outgoing.images)
  } catch (error) {
    state.busy = false
    if (state.lastError === null) pushSystem(`发送失败：${errorText(error)}`, 'danger')
  } finally {
    input.focus()
  }
}

/** Open/refresh the composer panel from the token under the caret. */
function refreshCompletion(force = false) {
  const input = $('prompt')
  if (state.busy) {
    closeCompletion()
    return
  }
  const slash = Completion.slashToken(input.value, input.selectionStart)
  if (slash !== null) {
    const items = Completion.slashItems(slash.query)
    if (items.length === 0) closeCompletion()
    else showCompletion('slash', slash, items)
    return
  }
  const token = Completion.atToken(input.value, input.selectionStart)
  if (token === null) {
    closeCompletion()
    return
  }
  if (!force && completion !== null && completion.kind === 'file' && completion.token.start === token.start && completion.token.query === token.query) return
  const seq = completionSeq + 1
  completionSeq = seq
  void api.fs.complete(token.query).then(result => {
    if (seq !== completionSeq) return
    const current = Completion.atToken(input.value, input.selectionStart)
    if (current === null || current.start !== token.start || current.query !== token.query) return
    const items = result?.items ?? []
    if (items.length === 0) closeCompletion()
    else showCompletion('file', token, items)
  }).catch(() => closeCompletion())
}

function showCompletion(kind, token, items) {
  completion = { kind, token, items, index: 0 }
  renderCompletion()
}

function closeCompletion() {
  completionSeq += 1
  completion = null
  renderCompletion()
}

function renderCompletion() {
  const menu = $('composer-menu')
  if (menu === null) return
  menu.hidden = completion === null
  if (completion === null) {
    $('composer-menu-list').replaceChildren()
    return
  }
  $('composer-menu-title').textContent = completion.kind === 'slash' ? '命令（↑↓ 选择 · Tab 补全 · Enter 执行）' : '@ 文件（↑↓ 选择 · Tab/Enter 插入）'
  const nodes = completion.items.map((item, index) => {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = `composer-menu-item${index === completion.index ? ' is-active' : ''}`
    button.textContent = item.name ?? item.path
    if (item.description !== undefined) {
      const hint = document.createElement('span')
      hint.className = 'muted'
      hint.textContent = item.description
      button.append(hint)
    }
    button.addEventListener('mousedown', event => event.preventDefault())
    button.addEventListener('click', () => {
      applyCompletion(index, completion.kind === 'slash')
    })
    return button
  })
  $('composer-menu-list').replaceChildren(...nodes)
  nodes[completion.index]?.scrollIntoView({ block: 'nearest' })
}

function moveCompletion(delta) {
  if (completion === null) return false
  completion.index = Math.max(0, Math.min(completion.items.length - 1, completion.index + delta))
  renderCompletion()
  return true
}

function applyCompletion(index = null, execute = false) {
  if (completion === null) return
  const item = completion.items[index ?? completion.index]
  if (item === undefined) return
  const input = $('prompt')
  const before = input.value.slice(0, completion.token.start)
  const after = input.value.slice(completion.token.end)
  if (completion.kind === 'slash') {
    const name = item.name
    closeCompletion()
    input.value = ''
    autoGrow()
    if (execute) void executeSlash(name)
    else {
      input.value = `${before}${Completion.applySlashToken(item)}${after}`
      input.setSelectionRange(input.value.length, input.value.length)
      input.focus()
    }
    return
  }
  const applied = Completion.applyFileToken(completion.token, item)
  input.value = `${before}${applied.text}${after}`
  const caret = before.length + applied.cursor
  input.setSelectionRange(caret, caret)
  input.focus()
  closeCompletion()
  if (applied.keepOpen) refreshCompletion()
}

async function runGoalSlash(rest) {
  try {
    if (state.session === null) await newSession()
    const result = await api.agent.goal(rest, state.session)
    pushSystem(result?.text || '目标状态已更新', 'muted')
  } catch (error) {
    pushSystem(`目标命令失败：${errorText(error)}`, 'danger')
  }
}

async function executeSlash(command) {
  const name = String(command).split(/\s+/u)[0]
  const rest = String(command).trim().slice(name.length).trim()
  if (name === '/help') pushSystem(`可用命令：${Completion.SLASH_COMMANDS.map(item => item.name).join(' · ')}`)
  else if (name === '/new') await newSession()
  else if (name === '/model' || name === '/permission') await openSettings()
  else if (name === '/goal') await runGoalSlash(rest)
  else if (name === '/compact') await compact(rest)
  else if (name === '/trace') showView(traceVisible ? 'chat' : 'trace')
  else if (name === '/tools') await showTools()
  else if (name === '/exit') await api.app.quit()
  else toast(`未知命令：${name}`, true)
}

async function showTools() {
  try {
    const result = await api.cli.run('tools', [])
    pushSystem(result.stdout || result.stderr || 'tools 无输出', result.code === 0 ? 'muted' : 'danger')
  } catch (error) {
    pushSystem(`读取工具失败：${errorText(error)}`, 'danger')
  }
}

async function cancelTurn() {
  if (!state.busy) return
  try {
    await api.agent.cancel(state.session)
  } catch (error) {
    toast(`停止失败：${errorText(error)}`, true)
  }
}

async function respond(allow) {
  const pending = state.pending
  if (pending === null || pending === undefined) return
  try {
    await api.agent.respond(pending.requestId, allow, '', state.session)
    state.pending = null
    renderApproval()
    toast(allow ? '已允许' : '已拒绝')
  } catch (error) {
    state.pending = pending
    renderApproval()
    toast(`审批失败：${errorText(error)}`, true)
  }
}

async function refreshWorkspaces() {
  try {
    const result = await api.workspace.list()
    workspaces = Array.isArray(result?.workspaces) ? result.workspaces : []
    if (typeof result?.current === 'string' && result.current !== '') workspace = result.current
    $('status-cwd').textContent = shortPath(workspace)
    renderWorkspaceList()
  } catch (error) {
    toast(`工作区列表失败：${errorText(error)}`, true)
  }
}

async function refreshSessions() {
  try {
    const list = await api.app.sessions()
    sessions = (Array.isArray(list) ? list : []).filter(item => item.title !== '(新会话)')
    const current = sessions.find(item => item.id === state.session)
    if (current !== undefined) {
      state.title = current.title
      $('chat-title').textContent = current.title
    }
    renderWorkspaceList()
  } catch (error) {
    toast(`对话列表失败：${errorText(error)}`, true)
  }
}

function renderWorkspaceList() {
  const list = $('workspace-list')
  list.replaceChildren()
  const groups = Workspaces.groupSessions(sessions, workspaces, workspace)
  if (groups.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'session-empty'
    empty.textContent = '还没有工作区。点上方“添加”选择项目目录。'
    list.append(empty)
    return
  }
  for (const group of groups) list.append(renderWorkspaceGroup(group))
}

function renderWorkspaceGroup(group) {
  const section = document.createElement('section')
  section.className = `workspace-group${group.current ? ' is-current' : ''}${group.exists ? '' : ' is-missing'}`
  section.setAttribute('role', 'listitem')

  const head = document.createElement('div')
  head.className = 'workspace-group-head'
  const heading = document.createElement('div')
  heading.className = 'workspace-group-heading'
  const title = document.createElement('span')
  title.className = 'workspace-group-title'
  title.textContent = group.title
  const badge = document.createElement('span')
  badge.className = 'workspace-badge'
  badge.textContent = group.ungrouped ? '未登记' : group.current ? '当前' : group.exists ? '工作区' : '目录不存在'
  heading.append(title, badge)
  const path = document.createElement('span')
  path.className = 'workspace-group-path'
  path.textContent = group.ungrouped ? '点击对话后按记录目录恢复' : shortPath(group.path, 42)
  path.title = group.path
  head.append(heading, path, workspaceActions(group))

  const rows = document.createElement('div')
  rows.className = 'workspace-sessions'
  if (group.sessions.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'workspace-empty'
    empty.textContent = group.exists ? '还没有对话' : '目录已不存在，登记仍保留'
    rows.append(empty)
  } else {
    for (const item of group.sessions) rows.append(renderSessionRow(item))
  }
  section.append(head, rows)
  return section
}

function workspaceActions(group) {
  const actions = document.createElement('div')
  actions.className = 'workspace-actions'
  if (!group.ungrouped && group.exists) {
    actions.append(
      workspaceAction('＋', '在此工作区新建对话', () => void newSessionIn(group)),
      workspaceAction('↗', '在资源管理器打开', () => void revealWorkspace(group)),
      workspaceAction('✎', '重命名工作区', () => void renameWorkspace(group)),
      workspaceAction('×', '移除工作区登记', () => void removeWorkspace(group), 'danger')
    )
  }
  return actions
}

function workspaceAction(label, title, handler, tone = '') {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = `ws-action${tone === 'danger' ? ' danger' : ''}`
  button.title = title
  button.setAttribute('aria-label', title)
  button.textContent = label
  button.addEventListener('click', event => {
    event.stopPropagation()
    handler()
  })
  return button
}

function renderSessionRow(item) {
  const card = document.createElement('div')
  card.className = `session-item${item.id === state.session ? ' is-active' : ''}`
  card.setAttribute('role', 'listitem')
  card.dataset.sessionId = item.id
  const open = document.createElement('button')
  open.type = 'button'
  open.className = 'session-open'
  const title = document.createElement('span')
  title.className = `session-title${runningSessions.has(item.id) ? ' is-running' : ''}`
  title.textContent = item.title || '(新对话)'
  const meta = document.createElement('span')
  meta.className = 'session-meta'
  meta.textContent = `${relativeTime(item.createdAt)} · ${item.model || '—'}`
  open.append(title, meta)
  open.addEventListener('click', () => void switchSession(item))
  const actions = document.createElement('div')
  actions.className = 'session-actions'
  const rename = document.createElement('button')
  rename.type = 'button'
  rename.className = 'session-action'
  rename.title = '重命名'
  rename.textContent = '✎'
  rename.addEventListener('click', event => { event.stopPropagation(); void renameSession(item) })
  const remove = document.createElement('button')
  remove.type = 'button'
  remove.className = 'session-action danger'
  remove.title = '删除'
  remove.textContent = '×'
  remove.addEventListener('click', event => { event.stopPropagation(); void deleteSession(item) })
  actions.append(rename, remove)
  card.append(open, actions)
  return card
}

function guardIdle(action) {
  if (!state.busy) return true
  toast(`生成中，先停止或等待再${action}`)
  return false
}

async function switchWorkspace(payload, { newSession = false } = {}) {
  const result = await api.workspace.activate(payload)
  if (result?.ok !== true) throw new Error(result?.error || '工作区切换失败')
  const changed = result.changed === true
  if (changed) {
    workspace = result.workspace
    await refreshWorkspaces()
    if (newSession) await newSession()
  }
  return changed
}

async function switchSession(item) {
  if (item.id === state.session) return
  cacheActive()
  const cached = sessionStates.get(item.id)
  try {
    if (!Workspaces.samePath(item.cwd, workspace)) await switchWorkspace({ session: item.id }, { newSession: false })
    if (cached !== undefined) {
      state = cached
      state.title = item.title || state.title
    } else {
      const result = await api.agent.loadSession(item.id, state.permission || 'ask')
      state = initState({ ...result, session: result.session ?? item.id }, state.permission || 'ask')
      state.title = item.title || ''
      sessionStates.set(state.session, state)
    }
    rail?.resetView()
    refreshRail()
    chatPinPending = true
    render()
    await refreshSessions()
    if (traceVisible) void refreshTrace()
    $('prompt').focus()
  } catch (error) {
    toast(`打开对话失败：${errorText(error)}`, true)
  }
}

async function newSession() {
  const permission = state.permission || 'ask'
  try {
    const result = await api.agent.newSession(permission)
    cacheActive()
    state = initState(result, permission)
    const key = activeKey()
    if (key !== null) sessionStates.set(key, state)
    rail?.resetView()
    refreshRail()
    chatPinPending = true
    render()
    await refreshSessions()
    toast('新对话已建立')
    $('prompt').focus()
  } catch (error) {
    toast(`新建失败：${errorText(error)}`, true)
  }
}

async function deleteSession(item) {
  if (item.id === state.session && !guardIdle('删除对话')) return
  if (!window.confirm(`删除对话「${item.title || item.id}」？该操作不可撤销。`)) return
  try {
    await api.agent.deleteSession(item.id)
    sessions = sessions.filter(row => row.id !== item.id)
    sessionStates.delete(item.id)
    runningSessions.delete(item.id)
    if (state.session === item.id) {
      state = Chat.emptyState()
      await newSession()
    } else renderWorkspaceList()
    toast('已删除')
  } catch (error) {
    toast(`删除失败：${errorText(error)}`, true)
  }
}

async function renameSession(item) {
  if (item.id === state.session && !guardIdle('重命名对话')) return
  const title = window.prompt('对话标题', item.title || '')
  if (title === null || title.trim() === '') return
  try {
    await api.agent.renameSession(item.id, title.trim())
    await refreshSessions()
    if (state.session === item.id) {
      state.title = title.trim()
      render()
    }
  } catch (error) {
    toast(`重命名失败：${errorText(error)}`, true)
  }
}

async function newSessionIn(group) {
  if (group.ungrouped) {
    toast('未分组对话没有登记目录；先把它加入工作区再新建', true)
    return
  }
  if (!Workspaces.samePath(group.path, workspace)) {
    try {
      await switchWorkspace({ id: group.id }, { newSession: true })
      toast(`已在 ${group.title} 新建对话`)
    } catch (error) {
      toast(`切换工作区失败：${errorText(error)}`, true)
    }
    return
  }
  await newSession()
}

async function addWorkspace() {
  try {
    const result = await api.workspace.add()
    if (result?.ok !== true) return
    await refreshWorkspaces()
    if (result.added === undefined) return
    const changed = await switchWorkspace({ id: result.added.id }, { newSession: true })
    if (!changed) await newSession()
    toast(`已添加工作区：${result.added.title}`)
  } catch (error) {
    toast(`添加工作区失败：${errorText(error)}`, true)
  }
}

async function renameWorkspace(group) {
  const title = window.prompt('工作区名称', group.title || '')
  if (title === null) return
  const clean = title.trim()
  if (clean === '') return
  if (Workspaces.duplicateTitle(workspaces, clean, group.id)) {
    toast('已有同名工作区', true)
    return
  }
  try {
    await api.workspace.rename(group.id, clean)
    await refreshWorkspaces()
    toast('工作区已重命名')
  } catch (error) {
    toast(`重命名失败：${errorText(error)}`, true)
  }
}

async function removeWorkspace(group) {
  if (!window.confirm(`从工作区列表移除「${group.title}」？\n文件夹和全部对话都会保留，对话归入“未分组”。`)) return
  try {
    const result = await api.workspace.remove(group.id)
    if (result?.ok !== true) throw new Error('移除失败')
    await refreshWorkspaces()
    await refreshSessions()
    toast('已移除工作区登记；文件夹与对话未删除')
  } catch (error) {
    toast(`移除工作区失败：${errorText(error)}`, true)
  }
}

async function revealWorkspace(group) {
  try {
    const result = await api.workspace.reveal(group.id)
    if (result?.ok !== true) throw new Error(result?.error || '无法打开目录')
  } catch (error) {
    toast(`打开目录失败：${errorText(error)}`, true)
  }
}

async function compact(focus = '') {
  if (!guardIdle('压缩上下文')) return
  if (state.session === null) return
  try {
    const result = await api.agent.compact(focus, state.session)
    if (result.ok !== true) toast('没有可压缩的对话')
    else toast(`已压缩：${Chat.formatTokens(result.tokens)}`)
    await refreshSessions()
    if (traceVisible) void refreshTrace()
  } catch (error) {
    toast(`压缩失败：${errorText(error)}`, true)
  } finally {
    // `compacting` marks the view busy; manual compaction has no turn boundary
    // to clear it, so the requester owns the reset.
    state.busy = false
    render()
  }
}

function showView(view) {
  traceVisible = view === 'trace'
  $('chat-view').hidden = traceVisible
  $('trace-view').hidden = !traceVisible
  $('tab-chat').classList.toggle('is-active', !traceVisible)
  $('tab-trace').classList.toggle('is-active', traceVisible)
  if (traceVisible) void refreshTrace()
  else {
    $('prompt').focus()
    rail?.refresh()
  }
}

async function refreshTrace() {
  const table = $('trace-table')
  if (state.session === null) {
    traceData = null
    $('trace-checkpoint').hidden = true
    trajectory?.reset()
    table.textContent = '还没有活动对话。先在对话页发送一条消息。'
    return
  }
  try {
    const result = await api.agent.trace(state.session)
    traceData = {
      messages: Array.isArray(result.messages) ? result.messages : [],
      turns: Array.isArray(result.turns) ? result.turns : [],
      checkpoint: result.checkpoint ?? null
    }
    // Trace and pills read the same persisted stats; refreshing one refreshes both.
    state.turns = traceData.turns
    renderCheckpoint()
    renderTrajectory()
    renderStats()
    refreshTurnTails()
  } catch (error) {
    table.textContent = `轨迹读取失败：${errorText(error)}`
  }
}

function renderCheckpoint() {
  const banner = $('trace-checkpoint')
  const checkpoint = traceData?.checkpoint ?? null
  banner.hidden = checkpoint === null
  banner.textContent = checkpoint === null
    ? ''
    : `压缩检查点 · 前 ${String(checkpoint.upto)} 条已摘要 · ${String(checkpoint.summary ?? '').slice(0, 160)}`
}

function renderTrajectory() {
  if (traceData === null || trajectory === null) return
  trajectory.render(TrajectoryModel.build({
    messages: traceData.messages,
    turns: traceData.turns,
    query: traceQuery,
    checkpoint: traceData.checkpoint
  }))
}

/** 换会话/新对话时清空轨迹缓存与搜索，但保留“全部折叠”的默认状态。 */
function resetTraceView() {
  traceData = null
  traceQuery = ''
  trajFolded = false
  clearTimeout(traceTimer)
  const search = $('trace-search')
  if (search !== null) search.value = ''
  const fold = $('trace-fold')
  if (fold !== null) fold.textContent = '全部折叠'
  $('trace-drawer').hidden = true
  $('trace-checkpoint').hidden = true
  trajectory?.reset()
}

/**
 * 删除要连点两次：第一次变成「确认删除？」，3 秒内再点才真删。
 * 目标换成别人时只移动确认态，不会误删；整行重画时清零。
 */
let pendingDelete = { id: '', at: 0 }

async function refreshSettings() {
  try {
    settings = await api.app.settings()
    renderSettings(settings)
  } catch (error) {
    toast(`设置读取失败：${errorText(error)}`, true)
  }
}

function renderSettings(data) {
  const doctor = data.doctor ?? {}
  const account = data.account ?? { configured: false, source: 'missing' }
  applyDoctorView(doctor, account)
  renderModelSettings(data.model)
  renderBalance()
  renderAccount(account)
  renderWebSettings(data.web)
  renderPreferences(data.preferences)
  renderSubagents()
  if (state.permission === 'ask' && typeof doctor.permission === 'string') state.permission = doctor.permission
  markPermission()
}

function renderPreferences(preferences) {
  const ui = preferences?.ui ?? {}
  const subagent = preferences?.subagent ?? {}
  $('ui-font-size').value = String(ui.fontSize ?? 14)
  $('ui-locale').value = ui.locale ?? 'zh-CN'
  $('ui-density').value = ui.density ?? 'normal'
  $('subagent-enabled').checked = subagent.enabled === true
  $('subagent-permission').value = subagent.permission ?? 'ask'
  $('subagent-max-depth').value = String(subagent.maxDepth ?? 3)
  $('subagent-max-concurrent').value = String(subagent.maxConcurrent ?? 1)
}

async function savePreferences(patch) {
  try {
    const next = await api.app.setSettings(patch)
    if (next !== null && typeof next === 'object') renderSettings(next)
    toast('设置已保存')
  } catch (error) {
    toast(`保存失败：${errorText(error)}`, true)
  }
}

/** Runtime list of one-shot children; the page is read-only over snapshots. */
let subagentRuns = new Map()

function renderSubagents() {
  const list = $('subagent-list')
  const rows = [...subagentRuns.values()]
  $('subagent-count').textContent = String(rows.filter(row => row.status !== 'settled').length)
  $('subagent-empty').hidden = rows.length > 0
  list.replaceChildren(...rows.map(row => {
    const item = document.createElement('li')
    item.className = 'subagent-row'
    const text = document.createElement('span')
    text.textContent = `${row.label || row.id} · ${row.status} · depth ${String(row.depth)} · ${String(row.steps ?? 0)} 步`
    item.append(text)
    if (row.status !== 'settled') {
      const stop = document.createElement('button')
      stop.type = 'button'
      stop.className = 'secondary-btn'
      stop.textContent = '终止'
      stop.addEventListener('click', () => void interruptSubagent(row.id))
      item.append(stop)
    }
    return item
  }))
}

async function refreshSubagents() {
  if (state.session === null || api.agent.subagents === undefined) return
  try {
    const rows = await api.agent.subagents(state.session)
    if (!Array.isArray(rows)) return
    subagentRuns = new Map(rows.map(row => [row.id, row]))
    renderSubagents()
  } catch {
    // A settings page must never break because the agent is between sessions.
  }
}

async function interruptSubagent(id) {
  try {
    await api.agent.interruptSubagent(state.session, id)
    await refreshSubagents()
  } catch (error) {
    toast(`终止失败：${errorText(error)}`, true)
  }
}


function applyDoctorView(doctor, account) {
  const signedIn = account?.configured === true
  $('key-dot').classList.toggle('is-missing', !signedIn)
  $('key-label').textContent = signedIn ? '设置 / 登录' : '设置 / 登录（未登录）'
  $('rail-key').textContent = signedIn ? `账号 · ${account.source || 'file'}` : '账号 · 未登录'
  $('model-current').textContent = `${doctor.provider || '—'}/${doctor.model || '—'}`
  $('drawer-version').textContent = `mini-agent ${doctor.version || ''}`.trim()
  appVersion = String(doctor.version || '')
  $('settings-foot-note').textContent = `desktop · ${doctor.version || 'unknown'}`
}

/** 登录页只有一个账号，且与模型/厂商完全解耦；不登录也能用。 */
function renderAccount(account) {
  const signedIn = account?.configured === true
  $('account-state').textContent = signedIn ? `已登录（凭据来源：${account.source}）` : '未登录（不影响使用）'
  $('account-state').className = signedIn ? 'muted' : 'muted danger'
  $('account-logout').hidden = !signedIn
  $('account-key').placeholder = signedIn ? '已登录，粘贴新的账号凭据可替换' : '粘贴账号凭据，只经 stdin 写入'
}

function renderModelSettings(model) {
  const state_ = model !== null && typeof model === 'object' ? model : null
  const providers = Array.isArray(state_?.providers) ? state_.providers : []
  const current = state_?.current ?? {}
  $('model-current').textContent = current.model === undefined
    ? '未配置'
    : `${current.provider}/${current.modelLabel ?? current.model}`
  $('context-state').textContent = Number(current.contextWindow) > 0
    ? `${formatWindow(current.contextWindow)} · 输出 ${formatWindow(current.maxTokens)}`
    : '—'

  // 行会被整批换掉，旧的「确认删除？」状态不能跟着新按钮走。
  pendingDelete = { id: '', at: 0 }
  // 只列已经能用的：配了凭据的、自己加的、正在用的；被移出的不再显示。
  // 其余厂商仍在「添加模型提供商」里，可随时加回。
  const visible = providers.filter(provider => provider.disabled !== true && (provider.configured === true || provider.custom === true || provider.current === true))
  $('provider-list').replaceChildren(...visible.map(providerRow))
  fillModelSelect(providers, current)
  const catalog = $('catalog-provider')
  catalog.replaceChildren(...providers.filter(provider => !provider.custom).map(provider => option(
    provider.id,
    `${provider.label}（${provider.apiKeyEnv}）`
  )))
}

function option(value, label) {
  const element = document.createElement('option')
  element.value = value
  element.textContent = label
  return element
}

function fillModelSelect(providers, current) {
  const select = $('model-select')
  // 只列「已配置凭据」的模型：选到跑不通的模型等于白切一次。
  const { models, selected } = SettingsModel.switchableModels(providers, current)
  select.replaceChildren(...models.map(item => option(item.value, item.label)))
  select.value = selected
  select.disabled = models.length === 0
  $('model-empty').hidden = models.length > 0
}

function formatWindow(tokens) {
  const value = Number(tokens)
  if (!Number.isFinite(value) || value <= 0) return '—'
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${Math.round(value / 1_000)}K`
  return String(value)
}

function providerRow(provider) {
  const row = document.createElement('div')
  row.className = 'provider-row'
  row.dataset.provider = provider.id
  const dot = document.createElement('span')
  dot.className = `status-dot${provider.configured ? '' : ' is-missing'}`
  dot.title = provider.configured ? `凭据来源：${provider.source}` : '未检测到凭据'
  const text = document.createElement('div')
  text.className = 'provider-text'
  const name = document.createElement('strong')
  name.textContent = provider.label
  const meta = document.createElement('span')
  meta.className = 'muted'
  const status = provider.configured ? `已配置（${provider.source}）` : '未检测到环境变量'
  const protocol = provider.api === 'anthropic-messages' ? ' · Anthropic 协议' : ''
  meta.textContent = `${provider.id} · ${provider.apiKeyEnv} · ${status}${protocol}${provider.current ? ' · 当前' : ''}`
  text.append(name, meta)
  row.append(dot, text)

  const actions = document.createElement('div')
  actions.className = 'provider-actions'
  const edit = document.createElement('button')
  edit.type = 'button'
  edit.className = 'mini-btn'
  edit.textContent = '编辑'
  edit.addEventListener('click', () => openProviderDialog(provider))
  actions.append(edit)

  const remove = document.createElement('button')
  remove.type = 'button'
  remove.className = 'mini-btn danger'
  remove.textContent = '删除'
  if (SettingsModel.removable(provider)) {
    remove.addEventListener('click', () => void confirmRemoveProvider(provider, remove))
  } else {
    remove.disabled = true
    remove.title = provider.id === 'deepseek' ? '置顶的默认提供商不可删除' : '已移除，可在「添加模型提供商」里加回'
  }
  actions.append(remove)
  row.append(actions)
  return row
}

async function confirmRemoveProvider(provider, button) {
  const decision = SettingsModel.nextConfirm(pendingDelete, provider.id)
  pendingDelete = { id: decision.id, at: decision.at }
  if (!decision.confirmed) {
    button.textContent = '确认删除？'
    button.classList.add('is-confirming')
    globalThis.setTimeout(() => {
      if (pendingDelete.id !== provider.id) return
      pendingDelete = { id: '', at: 0 }
      if (button.isConnected) {
        button.textContent = '删除'
        button.classList.remove('is-confirming')
      }
    }, SettingsModel.CONFIRM_MS)
    return
  }
  pendingDelete = { id: '', at: 0 }
  await removeProvider(provider.id)
}

function renderWebSettings(web) {
  const payload = web !== null && typeof web === 'object' ? web : {}
  const selection = payload.selection ?? {}
  if (typeof selection.searchProvider === 'string') $('web-search-provider').value = selection.searchProvider
  if (typeof selection.fetchProvider === 'string') $('web-fetch-provider').value = selection.fetchProvider
  const sources = payload.limits?.searchMaxResults
  if (Number.isInteger(sources)) $('web-count').value = String(sources)
  $('web-hint').textContent = [
    describeWebProvider(payload.providers?.search, selection.searchProvider, '搜索'),
    describeWebProvider(payload.providers?.fetch, selection.fetchProvider, '抓取'),
    payload.deepseekApi?.baseURL === undefined ? '' : `API：${payload.deepseekApi.baseURL}`
  ].filter(Boolean).join(' · ')
}

function describeWebProvider(providers, id, label) {
  const provider = (Array.isArray(providers) ? providers : []).find(item => item.id === id)
  if (provider === undefined) return `${label}：未知`
  return provider.available ? `${label}：ready` : `${label}：不可用（${provider.detail ?? '未配置'}）`
}

/** 10 秒内复用同一份快照，避免切页/重开设置时连打厂商接口。 */
async function refreshBalance({ force = false } = {}) {
  if (balanceLoading) return
  if (!force && balanceFetchedAt > 0 && Date.now() - balanceFetchedAt < 10_000) return
  balanceLoading = true
  const button = $('refresh-balance')
  button.disabled = true
  button.textContent = '查询中…'
  renderBalance()
  try {
    balance = await api.app.balance()
  } catch (error) {
    balance = { checkedAt: new Date().toISOString(), currentProvider: '', providers: [], error: `余额读取失败：${errorText(error)}` }
  } finally {
    balanceFetchedAt = Date.now()
    balanceLoading = false
    button.disabled = false
    button.textContent = '刷新'
    renderBalance()
  }
}

function balanceRows() {
  return Array.isArray(balance?.providers) ? balance.providers : []
}

function balanceError() {
  return typeof balance?.error === 'string' ? balance.error : ''
}

function renderBalance() {
  const view = BalanceModel.primary(balance)
  const rows = balanceRows()
  const error = balanceError()
  const loading = balanceLoading && balance === null
  $('balance-primary').textContent = view.value
  $('balance-caption').textContent = loading ? '正在读取余额…' : view.caption
  $('balance-updated').textContent = error === '' ? BalanceModel.freshness(balance?.checkedAt) : '查询失败'
  $('balance-list').replaceChildren(...rows.map(balanceRow))
  $('balance-empty').hidden = rows.length > 0 || balance === null || error !== ''
  $('balance-error').hidden = error === ''
  $('balance-error').textContent = error
}

function balanceRow(row) {
  const element = document.createElement('div')
  element.className = 'balance-row'
  element.dataset.provider = row.id
  element.dataset.status = row.status
  const dot = document.createElement('span')
  dot.className = `status-dot${row.status === 'ok' ? '' : ' is-missing'}`
  dot.title = BalanceModel.statusLabel(row)
  const text = document.createElement('div')
  text.className = 'balance-text'
  const name = document.createElement('strong')
  name.textContent = row.label
  const meta = document.createElement('span')
  meta.className = 'muted'
  meta.textContent = BalanceModel.detail(row)
  text.append(name, meta)
  const value = document.createElement('div')
  value.className = 'balance-value'
  const amount = document.createElement('strong')
  amount.textContent = BalanceModel.amount(row)
  const status = document.createElement('span')
  status.className = 'balance-status'
  status.textContent = BalanceModel.statusLabel(row)
  value.append(amount, status)
  element.append(dot, text, value)
  return element
}

function openProviderDialog(provider) {
  dialogProvider = provider ?? null
  $('provider-title').textContent = provider === undefined ? '添加模型提供商' : `编辑模型提供商 · ${provider.label}`
  $('provider-key').value = ''
  const custom = provider?.custom === true
  setProviderTab(custom ? 'custom' : 'catalog')
  fillCustomFields(provider, custom)
  if (!custom && typeof provider?.id === 'string') $('catalog-provider').value = provider.id
  $('provider-env').textContent = providerEnvHint(provider)
  $('provider-dialog').hidden = false
  $('provider-key').focus()
}

function fillCustomFields(provider, custom) {
  $('custom-id').value = custom ? provider.id : ''
  $('custom-id').readOnly = custom
  $('custom-base-url').value = custom ? String(provider.baseURL ?? '') : ''
  $('custom-models').value = custom ? (provider.models ?? []).map(model => model.id).join(',') : ''
  $('custom-api').value = custom ? String(provider.api ?? 'openai-completions') : 'openai-completions'
}

function providerEnvHint(provider) {
  if (provider === undefined) return '内置提供商的 key 走环境变量；自定义 provider 默认用 <ID 大写>_API_KEY。'
  const status = provider.configured ? `已配置（${provider.source}）` : '未检测到'
  return `${provider.apiKeyEnv}：${status}`
}

function closeProviderDialog() {
  dialogProvider = null
  $('provider-dialog').hidden = true
  $('provider-key').value = ''
}

function setProviderTab(name) {
  for (const tab of $('provider-dialog').querySelectorAll('[data-tab]')) {
    tab.classList.toggle('is-active', tab.dataset.tab === name)
  }
  for (const panel of $('provider-dialog').querySelectorAll('[data-panel]')) {
    panel.hidden = panel.dataset.panel !== name
  }
}

function currentProviderTab() {
  return $('provider-dialog').querySelector('[data-tab].is-active')?.dataset.tab ?? 'catalog'
}

async function submitProvider(event) {
  event.preventDefault()
  if (!guardIdle('模型提供商')) return
  try {
    if (currentProviderTab() === 'custom') await saveCustomProvider()
    else await saveCatalogKey()
    closeProviderDialog()
    toast('模型提供商已更新')
    await refreshSettings()
    await startAgent({ session: state.session, newSession: false, restart: true })
  } catch (error) {
    toast(`模型提供商：${errorText(error)}`, true)
  }
}

async function saveCustomProvider() {
  const key = $('provider-key').value.trim()
  const id = dialogProvider?.custom === true ? dialogProvider.id : $('custom-id').value.trim()
  const baseUrl = $('custom-base-url').value.trim()
  const models = $('custom-models').value.split(',').map(item => item.trim()).filter(Boolean)
  if (id === '' || baseUrl === '' || models.length === 0) throw new Error('ID、Base URL、模型都不能为空')
  const result = await api.cli.run('model', ['provider', 'set', '--id', id, '--base-url', baseUrl, '--model', models.join(','), '--api', $('custom-api').value])
  if (result.code !== 0) throw new Error(result.stderr || '保存失败')
  if (key !== '') await writeKey(id, key)
}

async function saveCatalogKey() {
  const id = $('catalog-provider').value
  const key = $('provider-key').value.trim()
  // 之前被移出的内置厂商，加回时先恢复行；本身在列表里的反而是一次无害的 no-op。
  const enabled = await api.cli.run('model', ['provider', 'enable', '--id', id])
  if (enabled.code !== 0) throw new Error(enabled.stderr || '恢复提供商失败')
  if (key !== '') await writeKey(id, key)
}

async function removeProvider(id) {
  if (!guardIdle('删除模型提供商')) return
  try {
    const result = await api.cli.run('model', ['provider', 'rm', '--id', id])
    if (result.code !== 0) throw new Error(result.stderr || '删除失败')
    toast(`已删除 ${id}`)
    await refreshSettings()
    await startAgent({ session: state.session, newSession: false, restart: true })
  } catch (error) {
    toast(`删除失败：${errorText(error)}`, true)
  }
}

async function writeKey(provider, key) {
  const result = await api.cli.login(provider, key)
  if (result.code !== 0) throw new Error(result.stderr || '登录失败')
}

function markPermission() {
  for (const button of $('permission-group').querySelectorAll('button')) {
    button.classList.toggle('is-active', button.dataset.mode === state.permission)
  }
  $('status-permission').textContent = state.permission
}

/** 登录 = 单一账号；不在这里选厂商，也不管别家的 key。 */
async function loginAccount() {
  if (!guardIdle('登录')) return
  const key = $('account-key').value.trim()
  if (key === '') {
    toast('请输入账号凭据', true)
    return
  }
  const button = $('account-login')
  button.disabled = true
  try {
    await writeKey('account', key)
    $('account-key').value = ''
    toast('已登录')
    await refreshSettings()
    await startAgent({ session: state.session, newSession: false, restart: true })
  } catch (error) {
    toast(`登录失败：${errorText(error)}`, true)
  } finally {
    button.disabled = false
  }
}

async function logoutAccount() {
  if (!guardIdle('退出登录')) return
  try {
    const result = await api.cli.run('logout', ['--provider', 'account'])
    if (result.code !== 0) throw new Error(result.stderr || '退出失败')
    toast('已退出登录')
    await refreshSettings()
    await startAgent({ session: state.session, newSession: false, restart: true })
  } catch (error) {
    toast(`退出失败：${errorText(error)}`, true)
  }
}

async function saveWeb() {
  if (!guardIdle('联网设置')) return
  const count = Number($('web-count').value)
  if (!Number.isInteger(count) || count < 1 || count > 50) {
    toast('每次结果数需为 1–50 的整数', true)
    return
  }
  const button = $('save-web')
  button.disabled = true
  try {
    const result = await api.cli.run('web', [
      'set',
      '--search-provider', $('web-search-provider').value,
      '--fetch-provider', $('web-fetch-provider').value,
      '--search-max-results', String(count)
    ])
    if (result.code !== 0) throw new Error(result.stderr || '保存失败')
    toast('联网设置已保存')
    await refreshSettings()
    await startAgent({ session: state.session, newSession: false, restart: true })
  } catch (error) {
    toast(`联网设置：${errorText(error)}`, true)
  } finally {
    button.disabled = false
  }
}

async function saveModel() {
  if (!guardIdle('切换模型')) return
  const value = $('model-select').value
  if (value === '') return
  try {
    await api.agent.setModel(value, state.session)
    state.model = value
    toast(`模型已切换：${value}`)
    render()
    await refreshSettings()
  } catch (error) {
    toast(`模型切换失败：${errorText(error)}`, true)
  }
}

async function applyPermission(mode) {
  if (!['ask', 'acceptEdits', 'plan', 'allow'].includes(mode)) return
  try {
    await api.agent.setPermission(mode, state.session)
    state.permission = mode
    markPermission()
    render()
    toast(`权限：${mode}`)
  } catch (error) {
    toast(`权限切换失败：${errorText(error)}`, true)
  }
}

function bindUpdate() {
  const button = $('rail-update')
  if (button === null) return
  button.addEventListener('click', () => { void openUpdatePage() })
}

function mountVoice() {
  voice = VoiceInput.create({
    transcribe: async (audio) => {
      const result = await api.voice.transcribe(audio)
      if (result?.ok !== true) throw new Error(result?.message ?? '语音识别失败')
      return result
    },
    onTranscript: insertTranscript,
    onError: (message) => toast(message, true),
    onState: renderVoiceState
  })
  $('voice-input').addEventListener('click', () => {
    if (voice.phase === 'recording') void voice.stop()
    else if (voice.phase === 'idle') {
      if (!voiceReady()) {
        toast(speechBlockedMessage(), true)
        return
      }
      void voice.start()
    }
  })
  $('voice-stop').addEventListener('click', () => void voice.stop())
  $('voice-cancel').addEventListener('click', () => voice.cancel())
}

function insertTranscript(text) {
  const input = $('prompt')
  input.value = VoiceWav.appendTranscript(input.value, text)
  input.dispatchEvent(new Event('input'))
  input.focus()
  input.setSelectionRange(input.value.length, input.value.length)
}

/** 录音条只反映语音模块的状态；空闲时整条收起，麦克风回到普通色。 */
function renderVoiceState({ phase, elapsed, level }) {
  const strip = $('voice-strip')
  const status = $('voice-status')
  const stop = $('voice-stop')
  const cancel = $('voice-cancel')
  const meter = $('voice-level')
  const mic = $('voice-input')
  strip.hidden = phase === 'idle'
  mic.classList.toggle('is-recording', phase === 'start' || phase === 'recording')
  mic.setAttribute('aria-pressed', phase === 'start' || phase === 'recording' ? 'true' : 'false')
  if (phase === 'idle') return
  if (phase === 'transcribing') {
    status.textContent = '正在转写…'
    stop.hidden = true
    cancel.textContent = '关闭'
    meter.style.width = '0%'
    return
  }
  stop.hidden = false
  cancel.textContent = '取消'
  status.textContent = phase === 'start' ? '正在准备麦克风…' : `正在听… ${VoiceWav.formatElapsed(elapsed)}`
  meter.style.width = `${String(Math.round(Math.max(0, Math.min(1, level)) * 100))}%`
}

/** 只有插件启用且模型可用时才让麦克风真正开录；其余情况给明确原因。 */
function voiceReady() {
  return speechState !== null
    && speechState.enabled === true
    && (speechState.status === 'ready' || speechState.status === 'loading')
}

function speechBlockedMessage() {
  if (speechState === null) return '语音识别插件正在读取状态，请稍后再试'
  if (speechState.enabled !== true) return '语音识别插件未启用，请在 设置 > 插件 里开启'
  if (speechState.status === 'missing' || (speechState.missing?.length ?? 0) > 0) return '语音模型未安装，请在 设置 > 插件 里下载'
  if (speechState.status === 'downloading') return '语音模型正在下载，请稍后再试'
  if (speechState.status === 'loading') return '语音模型正在加载，请稍后再试'
  if (speechState.status === 'error') return speechState.message === '' ? '语音识别插件加载失败' : speechState.message
  return '语音识别暂不可用，请稍后再试'
}

/** 插件页与麦克风共用同一份状态：主进程主动推，打开设置时再拉一次。 */
function bindSpeechPlugin() {
  const toggle = $('speech-plugin-enabled')
  if (toggle === null) return
  if (typeof api.speech?.onState === 'function') api.speech.onState(applySpeech)
  toggle.addEventListener('change', async () => {
    toggle.disabled = true
    try {
      applySpeech(await api.speech.setEnabled(toggle.checked))
    } catch (error) {
      toast(`语音插件设置失败：${errorText(error)}`, true)
    } finally {
      toggle.disabled = false
      renderSpeech()
    }
  })
  $('speech-plugin-download').addEventListener('click', async () => {
    try {
      applySpeech(await api.speech.download())
    } catch (error) {
      toast(`模型下载失败：${errorText(error)}`, true)
    }
  })
  $('speech-plugin-reload').addEventListener('click', async () => {
    try {
      applySpeech(await api.speech.reload())
    } catch (error) {
      toast(`语音插件加载失败：${errorText(error)}`, true)
    }
  })
  $('speech-plugin-choose').addEventListener('click', async () => {
    try {
      applySpeech(await api.speech.chooseDir())
    } catch (error) {
      toast(`选择模型目录失败：${errorText(error)}`, true)
    }
  })
  void refreshSpeech()
}

async function refreshSpeech() {
  if (typeof api.speech?.state !== 'function') return
  try {
    applySpeech(await api.speech.state())
  } catch {
    applySpeech(null)
  }
}

function applySpeech(next) {
  speechState = next !== null && typeof next === 'object' ? next : null
  renderSpeech()
}

const SPEECH_LABELS = {
  disabled: '未启用',
  ready: '已就绪',
  missing: '未安装',
  downloading: '下载中',
  loading: '加载中',
  error: '加载失败'
}

function speechProgressRatio(state) {
  return typeof state?.progress?.ratio === 'number' ? state.progress.ratio : 0
}

function renderSpeechStatus(state, kind) {
  const status = $('speech-plugin-status')
  const hint = $('speech-plugin-hint')
  if (status !== null) {
    status.textContent = SPEECH_LABELS[kind] ?? '未知'
    status.classList.toggle('is-ready', kind === 'ready')
    status.classList.toggle('is-warn', kind === 'missing' || kind === 'downloading' || kind === 'loading')
    status.classList.toggle('is-error', kind === 'error')
  }
  if (hint === null) return
  hint.textContent = state === null
    ? '语音识别插件状态读取中…'
    : '点击麦克风才录音，本地离线识别，不上传音频。'
  hint.classList.toggle('danger', kind === 'error')
  if (kind === 'error' && state.message !== '') hint.textContent = state.message
}

function renderSpeechPath(state) {
  const dir = $('speech-plugin-dir')
  if (dir !== null) dir.textContent = state?.modelDir ?? 'D:\\ai_model\\models\\sensevoice'
}

function renderSpeechToggle(state, kind) {
  const toggle = $('speech-plugin-enabled')
  const choose = $('speech-plugin-choose')
  const busy = kind === 'downloading' || kind === 'loading' || state === null
  if (toggle !== null) {
    toggle.checked = state?.enabled === true
    toggle.disabled = busy
  }
  if (choose !== null) choose.disabled = busy
}

function renderSpeechActions(state, kind) {
  const download = $('speech-plugin-download')
  const reload = $('speech-plugin-reload')
  if (download !== null) {
    const missing = kind === 'missing' || (kind === 'error' && (state.missing?.length ?? 0) > 0)
    download.hidden = !(state?.enabled === true && missing)
    download.textContent = kind === 'error' ? '重试下载模型（约 240MB）' : '下载模型（约 240MB）'
  }
  if (reload !== null) reload.hidden = state?.enabled !== true || kind === 'downloading'
}

function renderSpeechControls(state, kind) {
  renderSpeechPath(state)
  renderSpeechToggle(state, kind)
  renderSpeechActions(state, kind)
}

function renderSpeechProgress(state) {
  const progress = $('speech-plugin-progress')
  const fill = $('speech-plugin-progress-fill')
  const progressText = $('speech-plugin-progress-text')
  const ratio = speechProgressRatio(state)
  if (progress !== null) progress.hidden = state?.progress === null || state?.progress === undefined
  if (fill !== null) fill.style.width = `${String(Math.round(Math.max(0, Math.min(1, ratio)) * 100))}%`
  if (progressText !== null) {
    progressText.textContent = state?.progress === undefined || state.progress === null
      ? ''
      : `${state.progress.file === '' ? '准备下载' : `下载 ${state.progress.file}`} · ${String(Math.round(ratio * 100))}%`
  }
}

function renderSpeechMic() {
  const mic = $('voice-input')
  if (mic === null) return
  const ready = voiceReady()
  mic.classList.toggle('is-disabled', !ready)
  mic.title = ready ? '点击开始语音输入' : speechBlockedMessage()
  mic.setAttribute('aria-disabled', ready ? 'false' : 'true')
}

function renderSpeech() {
  const state = speechState
  const kind = state?.status ?? 'disabled'
  renderSpeechStatus(state, kind)
  renderSpeechControls(state, kind)
  renderSpeechProgress(state)
  renderSpeechMic()
  document.body.dataset.speechStatus = kind
  document.body.dataset.speechEnabled = state?.enabled === true ? '1' : '0'
  document.body.dataset.speechModelDir = state?.modelDir ?? ''
}

/** 后台检查：失败/无 release 都保持隐藏，不打断当前对话。 */
async function refreshUpdate() {
  if (typeof api.app.update !== 'function') return
  try {
    renderUpdate(await api.app.update())
  } catch {
    renderUpdate({ phase: 'error' })
  }
}

function renderUpdate(state) {
  const button = $('rail-update')
  const label = $('rail-update-label')
  if (button !== null && label !== null) {
    const view = UpdateModel.view(state)
    button.hidden = !view.visible
    if (view.visible) {
      label.textContent = view.label
      button.title = view.tooltip
      button.setAttribute('aria-label', view.tooltip)
    }
  }
  renderSettingsUpdate(state)
}

/** 「通用」里的更新行：手动检查、明确结论、可用时打开发布页。 */
function renderSettingsUpdate(state) {
  const status = $('settings-update-state')
  const hint = $('settings-update-hint')
  const action = $('settings-update-action')
  if (status === null || hint === null || action === null) return
  const view = UpdateModel.settingsView(state, appVersion)
  status.textContent = view.status
  hint.textContent = view.hint
  action.textContent = view.actionLabel
  action.dataset.action = view.action
  action.disabled = view.disabled
}

async function runSettingsUpdateAction() {
  const action = $('settings-update-action')
  if (action?.dataset.action === 'open') {
    await openUpdatePage()
    return
  }
  if (typeof api.app.update !== 'function') {
    toast('当前版本不支持检查更新', true)
    return
  }
  renderSettingsUpdate({ phase: 'checking' })
  try {
    const next = await api.app.update(true)
    renderUpdate(next)
    if (next?.phase === 'available') toast(`发现新版本 ${next.version}`)
    else if (next?.phase === 'current') toast('已是最新版本')
  } catch (error) {
    renderSettingsUpdate({ phase: 'error' })
    toast(`检查更新失败：${errorText(error)}`, true)
  }
}

async function openUpdatePage() {
  try {
    const result = await api.app.openUpdate()
    if (result?.ok !== true) toast('打开发布页失败，请稍后重试', true)
  } catch (error) {
    toast(`打开发布页失败：${errorText(error)}`, true)
  }
}

function bindChrome() {
  // 记录用户的阅读位置：只有停在底部时才让新内容继续贴底。
  $('chat-log').addEventListener('scroll', () => {
    const log = $('chat-log')
    chatStick = ScrollPolicy.stickAfterScroll(log)
  }, { passive: true })
  $('win-min').addEventListener('click', () => void api.window.minimize())
  $('win-max').addEventListener('click', () => void api.window.toggle())
  $('win-close').addEventListener('click', () => void api.window.close())
  $('new-session').addEventListener('click', () => void newSession())
  $('add-workspace').addEventListener('click', () => void addWorkspace())
  $('tab-chat').addEventListener('click', () => showView('chat'))
  $('tab-trace').addEventListener('click', () => showView('trace'))
  $('status-trace').addEventListener('click', () => showView(traceVisible ? 'chat' : 'trace'))
  $('refresh-trace').addEventListener('click', () => void refreshTrace())
  $('trace-fold').addEventListener('click', () => {
    trajFolded = !trajFolded
    $('trace-fold').textContent = trajFolded ? '全部展开' : '全部折叠'
    trajectory?.foldAll(trajFolded)
  })
  $('trace-search').addEventListener('input', event => {
    traceQuery = String(event.target.value ?? '').trim()
    clearTimeout(traceTimer)
    traceTimer = setTimeout(() => {
      // 搜索不重新读盘：过滤的是已经拿到的 trace，边打字边收窄。
      renderTrajectory()
    }, 120)
  })
  $('trace-drawer-close').addEventListener('click', () => { $('trace-drawer').hidden = true })
  $('compact').addEventListener('click', () => void compact())
  $('goal-toggle').addEventListener('click', () => {
    const armed = state.goal?.armed === true
    void executeSlash(armed ? '/goal pause' : '/goal resume')
  })
  $('goal-clear').addEventListener('click', () => void executeSlash('/goal clear'))
  $('approval-allow').addEventListener('click', () => void respond(true))
  $('approval-deny').addEventListener('click', () => void respond(false))
  $('send').addEventListener('click', () => void sendPrompt())
  $('stop').addEventListener('click', () => void cancelTurn())
  window.addEventListener('keydown', event => {
    if (event.ctrlKey && event.key.toLowerCase() === 'i') {
      event.preventDefault()
      showView(traceVisible ? 'chat' : 'trace')
      return
    }
    if (event.ctrlKey && event.key === ',') {
      event.preventDefault()
      void openSettings()
      return
    }
    if (event.key === 'Escape') {
      // Top-most layer closes first: provider dialog → settings → running turn.
      if (!$('provider-dialog').hidden) closeProviderDialog()
      else if (!$('settings').hidden) closeSettings()
      else if (state.busy) void cancelTurn()
    }
  })
}

function bindComposer() {
  const input = $('prompt')
  input.addEventListener('keydown', onComposerKey)
  input.addEventListener('input', () => {
    autoGrow()
    refreshCompletion()
  })
  input.addEventListener('click', () => refreshCompletion())
}

/** 当前草稿上的附件；发送或换会话就清空。 */
let attachments = []
let attachmentUI = null

function mountAttachments() {
  attachmentUI = AttachmentUI.bind({
    surface: $('chat-body'),
    overlay: $('drop-overlay'),
    strip: $('attachment-strip'),
    onDrop: files => void acceptDropped(files),
    onRemove: index => {
      attachments = attachments.filter((_, at) => at !== index)
      renderAttachments()
    },
    formatBytes: AttachmentModel.formatBytes
  })
  renderAttachments()
}

function renderAttachments() {
  attachmentUI?.render(attachments)
}

function clearAttachments() {
  if (attachments.length === 0) return
  attachments = []
  renderAttachments()
}

/** 拖进来的 File 先在 preload 里换成路径，再交给主进程校验大小与类型。 */
async function acceptDropped(files) {
  if (api.attachments === undefined) {
    toast('当前版本不支持拖入文件', true)
    return
  }
  const paths = files.map(file => api.attachments.pathOf(file)).filter(path => typeof path === 'string' && path !== '')
  if (paths.length === 0) {
    toast('读不到拖入文件的路径', true)
    return
  }
  const known = new Set(attachments.map(item => item.path))
  const fresh = paths.filter(path => !known.has(path))
  if (fresh.length === 0) {
    toast('这些附件已经在列表里了')
    return
  }
  const result = await api.attachments.accept(fresh)
  if (result?.ok !== true) {
    toast('附件读取失败', true)
    return
  }
  const batch = AttachmentModel.acceptBatch(attachments, result.accepted)
  attachments = [...attachments, ...batch.kept]
  renderAttachments()
  // 路由自己声明只看文本：现在就说清楚，别让模型回头答「我只收到一个 sha256」。
  // 已配置视觉路由时由代看兜底，提示里不要吓唬用户说图片一定白丢。
  if (state.imageCapability === 'no' && batch.kept.some(item => item.kind === 'image')) {
    toast('当前模型只收文本：图片会先交给已配置的视觉模型代看，再把画面描述带给它')
  }
  const rejected = [...result.rejected, ...batch.rejected.map(item => ({ name: item.name, reason: item.reason }))]
  if (rejected.length > 0) {
    toast(`已跳过 ${String(rejected.length)} 个：${rejected[0].name}（${rejected[0].reason}）`, true)
  }
}

/** 文本附件读内容内联进消息；图片只带路径与元信息。 */
async function composeOutgoing(text) {
  // 没有路径的条目什么都做不了：不递 undefined 进 IPC，也不假装它是附件。
  const ready = attachments.filter(item => typeof item.path === 'string' && item.path !== '')
  const images = ready.filter(item => item.kind === 'image').map(item => item.path)
  const rest = ready.filter(item => item.kind !== 'image')
  if (rest.length === 0) return { text, images }
  const items = []
  for (const item of rest) {
    if (item.kind !== 'text' || api.attachments === undefined) {
      items.push(item)
      continue
    }
    const read = await api.attachments.read(item.path)
    // 读失败时不留 text，composePrompt 会写明「只能给路径」，不假装读过。
    items.push(read?.ok === true ? { ...item, text: read.text } : item)
  }
  return { text: AttachmentModel.composePrompt(text, items), images }
}

/** 消息里显示成一行附件摘要，正文仍是用户原话。 */
function draftWithAttachmentNote(text) {
  if (attachments.length === 0) return text
  const names = attachments.map(item => item.name).join('、')
  return text === '' ? `[附件] ${names}` : `${text}\n\n[附件] ${names}`
}

function onComposerKey(event) {
  if (event.isComposing || event.keyCode === 229) return
  if (handleOpenCompletion(event)) return
  if (event.key === 'Tab') {
    event.preventDefault()
    refreshCompletion(true)
    return
  }
  if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey) {
    event.preventDefault()
    void sendPrompt()
  }
}

function handleOpenCompletion(event) {
  if (completion === null) return false
  if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
    event.preventDefault()
    moveCompletion(event.key === 'ArrowUp' ? -1 : 1)
    return true
  }
  if (event.key === 'Tab') {
    event.preventDefault()
    applyCompletion(null, false)
    return true
  }
  if (event.key === 'Escape') {
    event.preventDefault()
    closeCompletion()
    return true
  }
  if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey) {
    event.preventDefault()
    applyCompletion(null, completion.kind === 'slash')
    return true
  }
  return false
}

function autoGrow() {
  const input = $('prompt')
  input.style.height = 'auto'
  input.style.height = `${String(ComposerModel.clampHeight(input.scrollHeight))}px`
}

function bindSettings() {
  buildSettingsNav()
  $('open-settings').addEventListener('click', () => void openSettings())
  $('close-settings').addEventListener('click', closeSettings)
  $('settings-done').addEventListener('click', closeSettings)
  $('settings').addEventListener('click', event => {
    // Click on the mask (never on the card) closes, like any modal.
    if (event.target === $('settings')) closeSettings()
  })
  $('composer-model').addEventListener('click', () => void openSettings('models'))
  $('composer-permission').addEventListener('click', () => void openSettings('permission'))
  $('account-login').addEventListener('click', () => void loginAccount())
  $('account-logout').addEventListener('click', () => void logoutAccount())
  $('account-key').addEventListener('keydown', event => {
    if (event.key !== 'Enter') return
    event.preventDefault()
    void loginAccount()
  })
  $('save-model').addEventListener('click', () => void saveModel())
  $('save-web').addEventListener('click', () => void saveWeb())
  $('save-ui').addEventListener('click', () => void savePreferences({
    ui: {
      fontSize: Number($('ui-font-size').value),
      locale: $('ui-locale').value,
      density: $('ui-density').value
    }
  }))
  $('settings-update-action').addEventListener('click', () => void runSettingsUpdateAction())
  $('save-subagent').addEventListener('click', () => void savePreferences({
    subagent: {
      enabled: $('subagent-enabled').checked,
      permission: $('subagent-permission').value,
      maxDepth: Number($('subagent-max-depth').value),
      maxConcurrent: Number($('subagent-max-concurrent').value)
    }
  }))
  if (FoldCommon !== undefined) {
    for (const [head, body] of [['ui-preferences-head', 'ui-preferences-body'], ['subagent-settings-head', 'subagent-settings-body']]) {
      FoldCommon.bindFold({ head: $(head), body: $(body), open: true, anchor: 'top' })
    }
  }
  $('refresh-balance').addEventListener('click', () => void refreshBalance({ force: true }))
  // 余额页停留时每分钟刷一次；页面隐藏或切走就停，离开设置不产生后台请求。
  setInterval(() => {
    if ($('settings').hidden || settingsPage !== 'balance') return
    void refreshBalance({ force: true })
  }, 60_000)
  $('open-provider').addEventListener('click', () => openProviderDialog())
  $('provider-form').addEventListener('submit', event => void submitProvider(event))
  $('provider-cancel').addEventListener('click', closeProviderDialog)
  $('provider-dismiss').addEventListener('click', closeProviderDialog)
  for (const tab of $('provider-dialog').querySelectorAll('[data-tab]')) {
    tab.addEventListener('click', () => setProviderTab(tab.dataset.tab ?? 'catalog'))
  }
  for (const button of $('permission-group').querySelectorAll('button')) {
    button.addEventListener('click', () => void applyPermission(button.dataset.mode))
  }
}

/** Active settings page; kept across closes so reopening lands where you left. */
let settingsPage = SettingsNav.DEFAULT_SECTION
/** Element that had focus before the dialog opened, restored on close. */
let settingsReturnFocus = null

function buildSettingsNav() {
  const nav = $('settings-nav')
  nav.replaceChildren()
  for (const section of SettingsNav.SECTIONS) {
    const button = document.createElement('button')
    button.type = 'button'
    button.dataset.section = section.id
    button.textContent = section.label
    button.addEventListener('click', () => showSettingsPage(section.id, { focus: false }))
    nav.append(button)
  }
  nav.addEventListener('keydown', onSettingsNavKey)
}

function onSettingsNavKey(event) {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
  event.preventDefault()
  const next = SettingsNav.step(settingsPage, event.key === 'ArrowDown' ? 1 : -1)
  showSettingsPage(next)
}

function showSettingsPage(id, { focus = true } = {}) {
  settingsPage = SettingsNav.resolve(id)
  for (const button of $('settings-nav').querySelectorAll('[data-section]')) {
    const active = button.dataset.section === settingsPage
    button.classList.toggle('is-active', active)
    if (active) button.setAttribute('aria-current', 'page')
    else button.removeAttribute('aria-current')
    if (active && focus) button.focus()
  }
  for (const page of $('settings').querySelectorAll('[data-page]')) {
    page.hidden = page.dataset.page !== settingsPage
  }
  if (settingsPage === 'balance' && !$('settings').hidden) void refreshBalance()
  if (settingsPage === 'subagents' && !$('settings').hidden) void refreshSubagents()
}

async function openSettings(page = null) {
  if (page !== null) settingsPage = SettingsNav.resolve(page)
  if ($('settings').hidden) settingsReturnFocus = document.activeElement
  $('settings').hidden = false
  showSettingsPage(settingsPage, { focus: false })
  $('settings-nav').querySelector('.is-active')?.focus()
  await refreshSettings()
  if (settingsPage === 'balance') void refreshBalance()
}

function closeSettings() {
  $('settings').hidden = true
  const back = settingsReturnFocus
  settingsReturnFocus = null
  if (back !== null && typeof back.focus === 'function') back.focus()
}

function relativeTime(iso) {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'
  const diff = Date.now() - date.getTime()
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${String(Math.floor(diff / 60_000))} 分钟前`
  if (diff < 86_400_000) return `${String(Math.floor(diff / 3_600_000))} 小时前`
  if (diff < 7 * 86_400_000) return `${String(Math.floor(diff / 86_400_000))} 天前`
  return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function shortPath(value) {
  if (typeof value !== 'string') return '—'
  return value.length > 34 ? `…${value.slice(-31)}` : value
}

function updateTheme() {
  // Theme is pure CSS tokens; nothing imperative to refresh.
}

window.addEventListener('DOMContentLoaded', () => {
  const missing = ['ChatState', 'WorkspaceState', 'TurnRail', 'TurnRailUI', 'ComposerModel', 'SettingsNav', 'BalanceModel', 'TurnTail', 'TurnTailUI', 'UpdateModel', 'VoiceWav', 'VoiceInput']
    .filter(name => window[name] === undefined)
  if (missing.length > 0) {
    toast(`renderer 模块缺失：${missing.join('、')}，无法启动`, true)
    return
  }
  boot()
})
