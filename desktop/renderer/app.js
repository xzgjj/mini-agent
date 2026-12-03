/**
 * Renderer state machine: terminal, session rail, settings drawer, trace pane.
 * No Node and no filesystem here; every privileged action goes through the
 * preload bridge (`window.miniAgent`).
 */
const api = window.miniAgent
const $ = id => document.getElementById(id)

const state = {
  terminal: null,
  fit: null,
  ptyId: null,
  session: null,
  sessions: [],
  workspace: '',
  permission: '',
  settings: null,
  booted: false,
  traceVisible: false
}

function readToken(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim()
}

function terminalTheme() {
  return {
    background: readToken('--terminal-bg'),
    foreground: readToken('--ink'),
    cursor: readToken('--accent-ink'),
    cursorAccent: readToken('--terminal-bg'),
    selectionBackground: readToken('--accent'),
    black: '#173a57',
    red: '#c25b5b',
    green: '#57b894',
    yellow: '#b78b3d',
    blue: '#4fa8d8',
    magenta: '#9b7bb5',
    cyan: '#5aa6b8',
    white: '#e8f3fa',
    brightBlack: '#6e8aa0',
    brightRed: '#d97878',
    brightGreen: '#6cc9a4',
    brightYellow: '#cba25a',
    brightBlue: '#7cc6e8',
    brightMagenta: '#b493cc',
    brightCyan: '#79bdcc',
    brightWhite: '#ffffff'
  }
}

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

async function boot() {
  setupTerminal()
  bindChrome()
  bindSettings()
  const appState = await api.app.state()
  state.workspace = appState.workspace
  $('workspace-path').textContent = shortPath(state.workspace)
  updateTheme()
  await Promise.all([refreshSessions(), refreshSettings()])
  await startTerminal(null)
  state.booted = true
}

function setupTerminal() {
  const TerminalCtor = window.Terminal
  const FitCtor = window.FitAddon?.FitAddon
  if (TerminalCtor === undefined || FitCtor === undefined) {
    toast('xterm 资源缺失：先运行 npm run vendor', true)
    return
  }
  const term = new TerminalCtor({
    fontFamily: readToken('--font-mono') || 'Consolas, monospace',
    fontSize: 13,
    lineHeight: 1.38,
    letterSpacing: 0,
    cursorBlink: true,
    cursorStyle: 'bar',
    scrollback: 12000,
    theme: terminalTheme(),
    allowTransparency: true
  })
  const fit = new FitCtor()
  term.loadAddon(fit)
  term.open($('terminal'))
  state.terminal = term
  state.fit = fit
  term.onData(data => {
    if (state.ptyId !== null) void api.pty.write(state.ptyId, data)
  })
  term.onResize(size => {
    if (state.ptyId !== null) void api.pty.resize(state.ptyId, Math.max(20, size.cols - 1), size.rows)
  })
  api.pty.onData(payload => {
    if (payload.id === state.ptyId) state.terminal?.write(payload.data)
  })
  api.pty.onExit(payload => {
    if (payload.id !== state.ptyId) return
    state.ptyId = null
    setLive('offline', false)
    state.terminal?.write(`\r\n\x1b[38;2;110;138;160m[终端已退出，退出码 ${String(payload.exitCode)}]\x1b[0m\r\n`)
  })
  window.addEventListener('resize', debounce(() => {
    fit.fit()
  }, 120))
}

async function startTerminal(session) {
  if (state.terminal === null) return
  if (state.ptyId !== null) await api.pty.kill(state.ptyId)
  state.ptyId = null
  state.session = session
  state.terminal.reset()
  state.terminal.write('\x1b[38;2;110;138;160m正在启动 mini-agent…\x1b[0m\r\n')
  await new Promise(requestAnimationFrame)
  state.fit.fit()
  try {
    const spawned = await api.pty.spawn({
      cwd: state.workspace,
      cols: Math.max(20, state.terminal.cols - 1),
      rows: state.terminal.rows,
      session: session ?? undefined,
      permission: state.permission || undefined
    })
    state.ptyId = spawned.id
    setLive('live', true)
    state.terminal.focus()
    setTimeout(() => { void refreshSessions() }, 1200)
  } catch (error) {
    setLive('error', false)
    state.terminal.write(`\r\n\x1b[31m启动失败：${errorText(error)}\x1b[0m\r\n`)
  }
  renderSessions()
}

function setLive(kind, focus) {
  const dot = $('live-dot')
  dot.classList.toggle('is-live', kind === 'live')
  dot.classList.toggle('is-error', kind === 'error')
  $('live-label').textContent = kind
  if (focus) state.terminal?.focus()
}

async function refreshSessions() {
  try {
    const sessions = await api.app.sessions()
    state.sessions = Array.isArray(sessions) ? sessions : []
    renderSessions()
  } catch (error) {
    toast(`会话列表失败：${errorText(error)}`, true)
  }
}

function renderSessions() {
  const list = $('session-list')
  list.replaceChildren()
  if (state.sessions.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'session-empty'
    empty.textContent = '还没有会话。新建后会自动出现在这里。'
    list.append(empty)
    return
  }
  for (const item of state.sessions) {
    const card = document.createElement('button')
    card.type = 'button'
    card.className = `session-item${item.id === state.session ? ' is-active' : ''}`
    card.setAttribute('role', 'listitem')
    const title = document.createElement('span')
    title.className = 'session-title'
    title.textContent = item.title || '(新会话)'
    const meta = document.createElement('span')
    meta.className = 'session-meta'
    meta.textContent = `${relativeTime(item.createdAt)} · ${item.model || '—'}`
    card.append(title, meta)
    card.addEventListener('click', () => {
      if (item.id === state.session) return
      void startTerminal(item.id)
    })
    list.append(card)
  }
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

async function refreshSettings() {
  try {
    const settings = await api.app.settings()
    state.settings = settings
    renderSettings(settings)
  } catch (error) {
    toast(`设置读取失败：${errorText(error)}`, true)
  }
}

function renderSettings(settings) {
  const doctor = settings.doctor ?? {}
  renderAccount(doctor)
  renderModel(doctor)
  $('status-cwd').textContent = shortPath(state.workspace || doctor.home)
  $('drawer-version').textContent = `mini-agent ${doctor.version || ''}`.trim()
  fillModels(settings.models)
  selectProvider(doctor.provider)
  markPermission()
}

function renderAccount(doctor) {
  const configured = doctor.apiKey === 'configured'
  $('api-state').textContent = configured ? 'configured' : 'missing'
  $('api-state').className = configured ? '' : 'danger'
  $('api-source').textContent = [doctor.credentialRef, doctor.credentialSource].filter(Boolean).join(' · ') || '未检测到'
  $('key-dot').classList.toggle('is-missing', !configured)
  $('key-label').textContent = configured ? '设置 / 登录' : '设置 / 登录（缺 key）'
  $('rail-key').textContent = configured ? `API key · ${doctor.credentialSource || 'file'}` : 'API key · missing'
}

function renderModel(doctor) {
  $('model-current').textContent = `${doctor.provider || '—'}/${doctor.model || '—'}`
  if (state.permission === '' && typeof doctor.permission === 'string' && doctor.permission !== '') {
    state.permission = doctor.permission
  }
  $('status-model').textContent = doctor.model || '—'
  $('status-permission').textContent = state.permission
}

function fillModels(raw) {
  const select = $('model-select')
  const rows = String(raw ?? '').split(/\r?\n/).map(line => line.trim().split(/\s+/))
    .filter(parts => parts.length === 3)
  select.replaceChildren()
  for (const [provider, model] of rows) {
    const option = document.createElement('option')
    option.value = `${provider}/${model}`
    option.textContent = `${provider}/${model}`
    select.append(option)
  }
  if (state.settings?.doctor?.model !== undefined) {
    select.value = `${state.settings.doctor.provider}/${state.settings.doctor.model}`
  }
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

function bindChrome() {
  $('win-min').addEventListener('click', () => void api.window.minimize())
  $('win-max').addEventListener('click', () => void api.window.toggle())
  $('win-close').addEventListener('click', () => void api.window.close())
  $('new-session').addEventListener('click', () => void startTerminal(null))
  $('choose-workspace').addEventListener('click', () => void chooseWorkspace())
  $('tab-chat').addEventListener('click', () => showView('chat'))
  $('tab-trace').addEventListener('click', () => showView('trace'))
  $('status-trace').addEventListener('click', () => showView(state.traceVisible ? 'chat' : 'trace'))
  $('refresh-trace').addEventListener('click', () => void refreshTrace())
  api.app.onTheme(() => updateTheme())
  window.addEventListener('keydown', event => {
    if (event.ctrlKey && event.key.toLowerCase() === 'i') {
      event.preventDefault()
      showView(state.traceVisible ? 'chat' : 'trace')
    }
    if (event.key === 'Escape') closeSettings()
  })
}

async function chooseWorkspace() {
  try {
    const result = await api.app.workspace()
    if (result.ok !== true) return
    state.workspace = result.workspace
    $('workspace-path').textContent = shortPath(state.workspace)
    await refreshSessions()
    await startTerminal(null)
    toast('工作区已切换')
  } catch (error) {
    toast(`切换失败：${errorText(error)}`, true)
  }
}

function showView(view) {
  state.traceVisible = view === 'trace'
  $('terminal-view').hidden = state.traceVisible
  $('trace-view').hidden = !state.traceVisible
  $('tab-chat').classList.toggle('is-active', !state.traceVisible)
  $('tab-trace').classList.toggle('is-active', state.traceVisible)
  if (state.traceVisible) void refreshTrace()
  else state.terminal?.focus()
}

async function refreshTrace() {
  if (state.session === null) {
    $('trace-body').textContent = '还没有活动会话。先在对话页发送一条消息。'
    return
  }
  try {
    const result = await api.app.trace(state.session)
    $('trace-body').textContent = result.code === 0 ? result.stdout : result.stderr
  } catch (error) {
    $('trace-body').textContent = `轨迹读取失败：${errorText(error)}`
  }
}

function bindSettings() {
  $('open-settings').addEventListener('click', () => void openSettings())
  $('close-settings').addEventListener('click', closeSettings)
  $('drawer-backdrop').addEventListener('click', closeSettings)
  $('save-key').addEventListener('click', () => void saveKey())
  $('save-model').addEventListener('click', () => void saveModel())
  for (const button of $('permission-group').querySelectorAll('button')) {
    button.addEventListener('click', () => applyPermission(button.dataset.mode))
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

async function saveKey() {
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
    await Promise.all([refreshSettings(), refreshSessions()])
  } catch (error) {
    toast(`登录失败：${errorText(error)}`, true)
  } finally {
    button.disabled = false
  }
}

async function saveModel() {
  const value = $('model-select').value
  if (value === '') return
  try {
    const result = await api.app.setModel(value)
    if (result.code !== 0) throw new Error(result.stderr || '切换失败')
    toast(`模型已切换：${value}`)
    await refreshSettings()
  } catch (error) {
    toast(`模型切换失败：${errorText(error)}`, true)
  }
}

function applyPermission(mode) {
  if (!['ask', 'acceptEdits', 'plan', 'allow'].includes(mode)) return
  state.permission = mode
  markPermission()
  if (state.ptyId !== null) void api.pty.write(state.ptyId, `/permission ${mode}\r`)
  toast(`当前会话权限：${mode}`)
}

function updateTheme() {
  if (state.terminal !== null) state.terminal.options.theme = terminalTheme()
  state.terminal?.refresh(0, state.terminal.rows - 1)
}

function debounce(fn, wait) {
  let timer = null
  return (...args) => {
    clearTimeout(timer)
    timer = setTimeout(() => fn(...args), wait)
  }
}

window.addEventListener('DOMContentLoaded', () => {
  boot().catch(error => toast(`启动失败：${errorText(error)}`, true))
})
