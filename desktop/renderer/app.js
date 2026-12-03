/**
 * Desktop renderer: native chat + trace over the Agent RPC bridge.
 *
 * No Node and no filesystem here. Every privileged action goes through the
 * preload surface (`window.miniAgent`); view-model transitions live in the
 * pure `ChatState` module so they can be unit-tested without Electron.
 */
const api = window.miniAgent
const Chat = window.ChatState
const $ = id => document.getElementById(id)

let state = Chat.emptyState()
let sessions = []
let settings = null
let workspace = ''
let frame = null
let traceVisible = false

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

function boot() {
  bindChrome()
  bindComposer()
  bindSettings()
  api.agent.onEvent(onAgentEvent)
  api.app.onTheme(() => updateTheme())
  void start().catch(error => {
    toast(`启动失败：${errorText(error)}`, true)
    pushSystem(`启动失败：${errorText(error)}`, 'danger')
  })
}

async function start() {
  const appState = await api.app.state()
  workspace = appState.workspace
  $('workspace-path').textContent = shortPath(workspace)
  $('status-cwd').textContent = shortPath(workspace)
  updateTheme()
  await Promise.all([refreshSessions(), refreshSettings()])
  await startAgent({ newSession: true })
}

async function startAgent({ session = null, newSession = false } = {}) {
  const permission = state.permission || 'ask'
  try {
    const init = await api.agent.start({ session, permission, newSession: session === null && newSession })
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

function applyInit(init, permission) {
  state.session = init.session ?? null
  state.permission = init.permission ?? permission
  state.model = typeof init.model === 'object' && init.model !== null
    ? `${String(init.model.provider ?? '')}/${String(init.model.model ?? '')}`
    : state.model
  state.contextWindow = Number(init.contextWindow ?? 0)
  state.contextLimit = Number(init.contextWindowLimit ?? state.contextWindow)
  state.messages = Chat.fromHistory(init.messages ?? [])
  state.busy = false
  state.streamingId = null
  state.pending = null
  state.tokens = 0
  state.lastError = null
  setLive('live')
}

function onAgentEvent(event) {
  if (!event || typeof event.type !== 'string') return
  state = Chat.applyEvent(state, event)
  afterEvent(event)
  scheduleRender()
}

function afterEvent(event) {
  if (event.type === 'session' || event.type === 'turn-end' || event.type === 'turn-error') void refreshSessions()
  if (event.type === 'turn-end' && traceVisible) void refreshTrace()
  if (event.type === 'permission-changed') markPermission()
  if (event.type === 'config') applyConfigEvent(event)
  if (event.type === 'agent-exit') setLive('offline')
}

function applyConfigEvent(event) {
  if (event.model !== undefined) $('status-model').textContent = String(event.model.model ?? event.model)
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
  renderStatus()
}

function renderHeader() {
  const hasSession = state.session !== null
  const title = state.title || (hasSession ? `对话 ${state.session}` : '新对话')
  $('chat-title').textContent = title
  $('chat-sub').textContent = modelLine()
  $('send').disabled = state.busy
  $('stop').hidden = !state.busy
  $('composer-hint').textContent = state.busy ? '生成中 · Esc 停止 · 审批会在这里弹出' : 'Shift+Enter 换行 · Esc 停止'
}

function modelLine() {
  const model = state.model === null ? '—' : String(state.model)
  const window = state.contextWindow > 0 ? `窗口 ${Chat.formatTokens(state.contextWindow)}` : '窗口 —'
  const cap = state.contextLimit > state.contextWindow ? `（设置 ${Chat.formatTokens(state.contextLimit)}，按模型上限）` : ''
  return `${model} · ${window}${cap}`
}

function renderChat() {
  const log = $('chat-log')
  const previousTop = log.scrollTop
  const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80
  log.replaceChildren()
  if (state.messages.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'chat-empty'
    empty.innerHTML = '<div class="chat-empty-title">从这里开始</div><div>问一个关于当前工作区的问题；模型会流式回复，工具调用与审批都在对话里。</div>'
    log.append(empty)
    return
  }
  for (const message of state.messages) log.append(renderMessage(message))
  log.scrollTop = nearBottom ? log.scrollHeight : previousTop
}

function renderMessage(message) {
  if (message.role === 'user') {
    const node = document.createElement('div')
    node.className = 'bubble user'
    node.textContent = message.text ?? ''
    return node
  }
  if (message.role === 'assistant') {
    const node = document.createElement('div')
    node.className = 'bubble assistant'
    if (message.reasoning !== undefined && message.reasoning !== '') {
      const reasoning = document.createElement('details')
      reasoning.className = 'reasoning'
      const summary = document.createElement('summary')
      summary.textContent = '推理摘要'
      const body = document.createElement('pre')
      body.textContent = message.reasoning
      reasoning.append(summary, body)
      node.append(reasoning)
    }
    const text = document.createElement('div')
    text.className = 'bubble-text'
    text.textContent = message.text ?? ''
    if (message.streaming === true) {
      const caret = document.createElement('span')
      caret.className = 'caret'
      caret.textContent = '▍'
      text.append(caret)
    }
    node.append(text)
    return node
  }
  if (message.role === 'tool') return renderTool(message)
  const node = document.createElement('div')
  node.className = `system-row${message.tone === 'danger' ? ' is-danger' : ''}`
  node.textContent = message.text ?? ''
  return node
}

function renderTool(message) {
  const card = document.createElement('details')
  card.className = `tool-card is-${message.status === 'error' ? 'error' : message.status === 'running' ? 'running' : 'done'}`
  const summary = document.createElement('summary')
  const name = document.createElement('span')
  name.className = 'tool-name'
  name.textContent = message.name ?? 'tool'
  const args = document.createElement('span')
  args.className = 'tool-args'
  args.textContent = Chat.summarizeArguments(message.arguments)
  const badge = document.createElement('span')
  badge.className = 'tool-badge'
  badge.textContent = message.status === 'running' ? '执行中' : message.status === 'error' ? '失败' : '完成'
  summary.append(name, args, badge)
  const output = document.createElement('pre')
  output.className = 'tool-output'
  output.textContent = message.output === '' ? (message.status === 'running' ? '等待结果…' : '没有输出') : message.output
  card.append(summary, output)
  if (message.status === 'error' && message.output !== '') card.open = true
  return card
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

function setLive(kind) {
  const dot = $('live-dot')
  dot.classList.toggle('is-live', kind === 'live')
  dot.classList.toggle('is-error', kind === 'error')
  $('live-label').textContent = kind
}

async function sendPrompt() {
  const input = $('prompt')
  const text = input.value.trim()
  if (text === '' || state.busy) return
  input.value = ''
  autoGrow()
  state.lastError = null
  state.messages = [...state.messages, { id: `u${String(Date.now())}`, role: 'user', text }]
  state.busy = true
  render()
  try {
    await api.agent.prompt(text)
  } catch (error) {
    state.busy = false
    if (state.lastError === null) pushSystem(`发送失败：${errorText(error)}`, 'danger')
  } finally {
    input.focus()
  }
}

async function cancelTurn() {
  if (!state.busy) return
  try {
    await api.agent.cancel()
  } catch (error) {
    toast(`停止失败：${errorText(error)}`, true)
  }
}

async function respond(allow) {
  const pending = state.pending
  if (pending === null || pending === undefined) return
  try {
    await api.agent.respond(pending.requestId, allow)
    state.pending = null
    renderApproval()
    toast(allow ? '已允许' : '已拒绝')
  } catch (error) {
    state.pending = pending
    renderApproval()
    toast(`审批失败：${errorText(error)}`, true)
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
    renderSessions()
  } catch (error) {
    toast(`对话列表失败：${errorText(error)}`, true)
  }
}

function renderSessions() {
  const list = $('session-list')
  list.replaceChildren()
  if (sessions.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'session-empty'
    empty.textContent = '还没有对话。发送第一条消息后会自动保存。'
    list.append(empty)
    return
  }
  for (const item of sessions) {
    const card = document.createElement('div')
    card.className = `session-item${item.id === state.session ? ' is-active' : ''}`
    card.setAttribute('role', 'listitem')
    const open = document.createElement('button')
    open.type = 'button'
    open.className = 'session-open'
    const title = document.createElement('span')
    title.className = 'session-title'
    title.textContent = item.title || '(新对话)'
    const meta = document.createElement('span')
    meta.className = 'session-meta'
    meta.textContent = `${relativeTime(item.createdAt)} · ${item.model || '—'}`
    open.append(title, meta)
    open.addEventListener('click', () => void switchSession(item.id))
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
    list.append(card)
  }
}

function guardIdle(action) {
  if (!state.busy) return true
  toast(`生成中，先停止或等待再${action}`)
  return false
}

async function switchSession(id) {
  if (id === state.session) return
  if (!guardIdle('切换对话')) return
  try {
    const result = await api.agent.loadSession(id)
    state.session = result.session ?? id
    state.messages = Chat.fromHistory(result.messages ?? [])
    state.busy = false
    state.streamingId = null
    state.pending = null
    state.tokens = 0
    state.lastError = null
    state.title = sessions.find(item => item.id === id)?.title || ''
    render()
    await refreshSessions()
    if (traceVisible) void refreshTrace()
  } catch (error) {
    toast(`打开对话失败：${errorText(error)}`, true)
  }
}

async function newSession() {
  if (!guardIdle('新建对话')) return
  try {
    const result = await api.agent.newSession()
    state.session = result.session ?? null
    state.messages = Chat.fromHistory(result.messages ?? [])
    state.title = ''
    state.busy = false
    state.pending = null
    state.tokens = 0
    state.lastError = null
    render()
    await refreshSessions()
    toast('新对话已建立')
    $('prompt').focus()
  } catch (error) {
    toast(`新建失败：${errorText(error)}`, true)
  }
}

async function deleteSession(item) {
  if (!guardIdle('删除对话')) return
  if (!window.confirm(`删除对话「${item.title || item.id}」？该操作不可撤销。`)) return
  try {
    await api.agent.deleteSession(item.id)
    sessions = sessions.filter(row => row.id !== item.id)
    if (state.session === item.id) await newSession()
    else renderSessions()
    toast('已删除')
  } catch (error) {
    toast(`删除失败：${errorText(error)}`, true)
  }
}

async function renameSession(item) {
  if (!guardIdle('重命名对话')) return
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

async function chooseWorkspace() {
  if (!guardIdle('切换工作区')) return
  try {
    const result = await api.app.workspace()
    if (result.ok !== true) return
    workspace = result.workspace
    $('workspace-path').textContent = shortPath(workspace)
    await startAgent({ newSession: true })
    await refreshSessions()
    toast('工作区已切换')
  } catch (error) {
    toast(`切换失败：${errorText(error)}`, true)
  }
}

async function compact() {
  if (!guardIdle('压缩上下文')) return
  try {
    const result = await api.agent.compact('')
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
  else $('prompt').focus()
}

async function refreshTrace() {
  const body = $('trace-body')
  if (state.session === null) {
    body.textContent = '还没有活动对话。先在对话页发送一条消息。'
    return
  }
  try {
    const result = await api.agent.trace(state.session)
    renderTrace(Chat.traceFromHistory(result.messages ?? [], result.checkpoint ?? null))
  } catch (error) {
    body.textContent = `轨迹读取失败：${errorText(error)}`
  }
}

function renderTrace(trace) {
  const body = $('trace-body')
  body.replaceChildren()
  if (trace.checkpoint !== null) {
    const banner = document.createElement('div')
    banner.className = 'trace-checkpoint'
    banner.textContent = `压缩检查点 · 前 ${String(trace.checkpoint.upto)} 条已摘要 · ${trace.checkpoint.summary.slice(0, 160)}`
    body.append(banner)
  }
  if (trace.turns.length === 0) {
    body.textContent = '这个对话还没有内容。'
    return
  }
  trace.turns.forEach((turn, index) => {
    const section = document.createElement('section')
    section.className = 'trace-turn'
    const head = document.createElement('div')
    head.className = 'trace-turn-head'
    head.textContent = `#${String(index + 1)}`
    section.append(head)
    if (turn.user !== null) section.append(traceBlock('用户', turn.user, 'user'))
    for (const text of turn.assistant) section.append(traceBlock('助手', text, 'assistant'))
    for (const tool of turn.tools) {
      const block = traceBlock(`工具 · ${tool.name}`, `${tool.arguments}${tool.output === '' ? '' : `\n→ ${tool.output}`}`, tool.isError ? 'error' : 'tool')
      section.append(block)
    }
    for (const system of turn.system) section.append(traceBlock('系统', system, 'system'))
    body.append(section)
  })
}

function traceBlock(label, text, kind) {
  const block = document.createElement('div')
  block.className = `trace-block is-${kind}`
  const head = document.createElement('span')
  head.className = 'trace-block-label'
  head.textContent = label
  const pre = document.createElement('pre')
  pre.textContent = text
  block.append(head, pre)
  return block
}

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
  applyDoctorView(doctor)
  fillModels(data.models)
  selectProvider(doctor.provider)
  if (state.permission === 'ask' && typeof doctor.permission === 'string') state.permission = doctor.permission
  markPermission()
}

function applyDoctorView(doctor) {
  const configured = doctor.apiKey === 'configured'
  $('api-state').textContent = configured ? 'configured' : 'missing'
  $('api-state').className = configured ? '' : 'danger'
  $('api-source').textContent = [doctor.credentialRef, doctor.credentialSource].filter(Boolean).join(' · ') || '未检测到'
  $('key-dot').classList.toggle('is-missing', !configured)
  $('key-label').textContent = configured ? '设置 / 登录' : '设置 / 登录（缺 key）'
  $('rail-key').textContent = configured ? `API key · ${doctor.credentialSource || 'file'}` : 'API key · missing'
  $('model-current').textContent = `${doctor.provider || '—'}/${doctor.model || '—'}`
  $('drawer-version').textContent = `mini-agent ${doctor.version || ''}`.trim()
}

function fillModels(raw) {
  const select = $('model-select')
  const rows = String(raw ?? '').split(/\r?\n/).map(line => line.trim().split(/\s+/)).filter(parts => parts.length >= 3)
  select.replaceChildren()
  for (const [provider, model] of rows) {
    const option = document.createElement('option')
    option.value = `${provider}/${model}`
    option.textContent = `${provider}/${model}`
    select.append(option)
  }
  if (settings?.doctor?.model !== undefined) select.value = `${settings.doctor.provider}/${settings.doctor.model}`
}

function selectProvider(provider) {
  if (typeof provider !== 'string' || provider === '') return
  const select = $('provider')
  if ([...select.options].some(option => option.value === provider)) select.value = provider
}

function markPermission() {
  for (const button of $('permission-group').querySelectorAll('button')) {
    button.classList.toggle('is-active', button.dataset.mode === state.permission)
  }
  $('status-permission').textContent = state.permission
}

async function saveKey() {
  if (!guardIdle('登录')) return
  const key = $('api-key').value.trim()
  const provider = $('provider').value
  if (key === '') {
    toast('请输入 API key', true)
    return
  }
  const button = $('save-key')
  button.disabled = true
  try {
    const result = await api.cli.login(provider, key)
    if (result.code !== 0) throw new Error(result.stderr || '登录失败')
    $('api-key').value = ''
    toast('已写入共享凭据')
    await refreshSettings()
    await startAgent({ session: state.session, newSession: false })
  } catch (error) {
    toast(`登录失败：${errorText(error)}`, true)
  } finally {
    button.disabled = false
  }
}

async function saveModel() {
  if (!guardIdle('切换模型')) return
  const value = $('model-select').value
  if (value === '') return
  try {
    await api.agent.setModel(value)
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
    await api.agent.setPermission(mode)
    state.permission = mode
    markPermission()
    render()
    toast(`权限：${mode}`)
  } catch (error) {
    toast(`权限切换失败：${errorText(error)}`, true)
  }
}

function bindChrome() {
  $('win-min').addEventListener('click', () => void api.window.minimize())
  $('win-max').addEventListener('click', () => void api.window.toggle())
  $('win-close').addEventListener('click', () => void api.window.close())
  $('new-session').addEventListener('click', () => void newSession())
  $('choose-workspace').addEventListener('click', () => void chooseWorkspace())
  $('tab-chat').addEventListener('click', () => showView('chat'))
  $('tab-trace').addEventListener('click', () => showView('trace'))
  $('status-trace').addEventListener('click', () => showView(traceVisible ? 'chat' : 'trace'))
  $('refresh-trace').addEventListener('click', () => void refreshTrace())
  $('compact').addEventListener('click', () => void compact())
  $('approval-allow').addEventListener('click', () => void respond(true))
  $('approval-deny').addEventListener('click', () => void respond(false))
  $('send').addEventListener('click', () => void sendPrompt())
  $('stop').addEventListener('click', () => void cancelTurn())
  window.addEventListener('keydown', event => {
    if (event.ctrlKey && event.key.toLowerCase() === 'i') {
      event.preventDefault()
      showView(traceVisible ? 'chat' : 'trace')
    }
    if (event.key === 'Escape') {
      if (!$('settings').hidden) closeSettings()
      else if (state.busy) void cancelTurn()
    }
  })
}

function bindComposer() {
  const input = $('prompt')
  input.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return
    if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey) {
      event.preventDefault()
      void sendPrompt()
    }
  })
  input.addEventListener('input', autoGrow)
}

function autoGrow() {
  const input = $('prompt')
  input.style.height = 'auto'
  input.style.height = `${String(Math.min(200, input.scrollHeight))}px`
}

function bindSettings() {
  $('open-settings').addEventListener('click', () => void openSettings())
  $('close-settings').addEventListener('click', closeSettings)
  $('drawer-backdrop').addEventListener('click', closeSettings)
  $('save-key').addEventListener('click', () => void saveKey())
  $('save-model').addEventListener('click', () => void saveModel())
  for (const button of $('permission-group').querySelectorAll('button')) {
    button.addEventListener('click', () => void applyPermission(button.dataset.mode))
  }
}

async function openSettings() {
  $('drawer-backdrop').hidden = false
  $('settings').hidden = false
  await refreshSettings()
}

function closeSettings() {
  $('drawer-backdrop').hidden = true
  $('settings').hidden = true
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
  if (window.ChatState === undefined) {
    toast('chat-state 模块缺失，无法启动', true)
    return
  }
  boot()
})
