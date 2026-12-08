/**
 * Electron main process for mini-agent.
 *
 * Privilege stays here: renderer is sandboxed, has no Node, no fs, and can only
 * call the fixed IPC surface in `lib/contracts.mjs`. The Agent itself is the
 * existing `bin/dsh-min.mjs` process running under a PTY.
 */
import { app, BrowserWindow, Menu, Tray, clipboard, dialog, ipcMain, nativeImage, nativeTheme, shell } from 'electron'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

import { CHANNELS, SESSION_ID, assertApproval, assertAttachmentPath, assertAttachmentPaths, assertClipboardText, assertModelValue, assertOptionalAttachmentPaths, assertPermissionMode, assertPrompt, assertSessionId, assertTitle, assertViewerOpenExternal, assertViewerPath, assertWorkspaceId, assertWriteData } from './lib/contracts.mjs'
import { acceptFiles, readAttachmentText } from './lib/attachments.mjs'
import { completeFiles } from './lib/file-complete.mjs'
import { AgentClient } from './lib/agent-client.mjs'
import { preflightRuntime } from './lib/agent-diagnostics.mjs'
import { CliBridge } from './lib/cli-bridge.mjs'
import { contextMenuTemplate } from './lib/context-menu.mjs'
import { authorizeDirectory } from './lib/paths.mjs'
import { PtyManager } from './lib/pty-manager.mjs'
import { SessionPool } from './lib/session-pool.mjs'
import { normalizeDoctor, normalizeSessions } from './lib/sessions.mjs'
import { readViewerText, resolveViewerFile, viewerMediaDataUrl } from './lib/viewer-io.mjs'
import { UpdateChecker } from './lib/update.mjs'
import { allowsMicrophone } from './lib/media-permission.mjs'
import { SpeechPlugin } from './lib/speech-plugin.mjs'
import { WorkspaceRegistry, samePath } from './lib/workspaces.mjs'
import { closeAction, TRAY_MENU, trayAction } from './lib/window-lifecycle.mjs'
import { createFileLog } from './lib/log-file.mjs'
import { probeCopy, readClipboard, smokeAnswerCopy, smokeSelectionCopy } from './lib/smoke-copy.mjs'
import { probeMarkdown, smokeMarkdown } from './lib/smoke-markdown.mjs'

const DESKTOP_ROOT = dirname(fileURLToPath(import.meta.url))
const SMOKE = process.argv.includes('--smoke')
const DEFAULT_BOUNDS = { width: 1280, height: 820 }
const MIN_BOUNDS = { width: 960, height: 600 }

let win = null
let tray = null
/** 真正的退出意图：只有它为真时关窗才放行。 */
let quitting = false
let pty = null
let cli = null
let pool = null
let workspaceRegistry = null
let runtimeRoot = ''
let workspace = ''
let allowedRoots = []
let saveTimer = null
/** 远端 release 检查：主进程拥有网络与缓存，renderer 只拿展示状态。 */
let updateChecker = null
/** 语音识别插件：模型、下载与常驻 Worker 都由主进程持有。 */
let speechPlugin = null

app.setName('mini-agent')
if (process.platform === 'win32') app.setAppUserModelId('com.miniagent.desktop')

/** 主进程文件日志：只有 warn 及以上落盘，位置在 userData/logs。 */
let appLog = null
function failureLog() {
  if (appLog === null) appLog = createFileLog({ dir: join(app.getPath('userData'), 'logs') })
  return appLog
}
process.on('uncaughtException', (error) => {
  failureLog().error(`uncaughtException: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
})
process.on('unhandledRejection', (reason) => {
  failureLog().error(`unhandledRejection: ${reason instanceof Error ? reason.stack ?? reason.message : String(reason)}`)
})
// Smoke owns a throwaway profile so it can run beside an open app (single-instance lock is per userData).
if (SMOKE) app.setPath('userData', join(tmpdir(), `mini-agent-smoke-${String(process.pid)}`))
// 语音冒烟用 Chromium 假麦克风喂一段 WAV；只有显式开关才替换设备。
if (SMOKE && process.env.DESKTOP_SMOKE_VOICE === '1') {
  app.commandLine.appendSwitch('use-fake-device-for-media-stream')
  app.commandLine.appendSwitch('use-fake-ui-for-media-stream')
  if (process.env.DESKTOP_SMOKE_AUDIO) {
    app.commandLine.appendSwitch('use-file-for-fake-audio-capture', process.env.DESKTOP_SMOKE_AUDIO)
  }
}

const locked = app.requestSingleInstanceLock()
if (!locked) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (win === null) return
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  })
  app.whenReady().then(start).catch(failStartup)
}

/** Resolve packaged vs source layout and wire the shell. */
async function start() {
  runtimeRoot = resolveRuntimeRoot()
  workspace = await initialWorkspace()
  workspaceRegistry = new WorkspaceRegistry(workspaceStatePath())
  await workspaceRegistry.ensure(workspace)
  const registered = await workspaceRegistry.list()
  const extraRoots = []
  for (const item of registered) {
    try { extraRoots.push(await authorizeDirectory(item.path, [item.path])) } catch { /* missing folder stays listed */ }
  }
  allowedRoots = unique([app.getPath('home'), workspace, resolve(DESKTOP_ROOT, '..'), runtimeRoot, ...extraRoots])
  cli = new CliBridge({ nodePath: nodeBinary(), binPath: binPath(), cwd: workspace, env: childEnv() })
  pool = new SessionPool({
    createClient: cwd => newAgentClient(cwd),
    onEvent: (sessionId, payload) => send(CHANNELS.agentEvent, payload)
  })
  pty = new PtyManager({
    nodePath: nodeBinary(),
    binPath: binPath(),
    env: childEnv(),
    onData: payload => send(CHANNELS.ptyData, payload),
    onExit: payload => send(CHANNELS.ptyExit, payload)
  })
  registerIpc()
  createWindow()
  createTray()
  nativeTheme.on('updated', () => send(CHANNELS.appTheme, themeState()))
}

function failStartup(error) {
  const message = `mini-agent desktop failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`
  process.stderr.write(message)
  failureLog().error(message)
  if (process.env.DESKTOP_SMOKE_OUT) {
    void writeFile(process.env.DESKTOP_SMOKE_OUT, `${JSON.stringify({ ok: false, error: message })}\n`, 'utf8')
  }
  app.quit()
}

function createWindow() {
  const bounds = readWindowState()
  win = new BrowserWindow({
    ...DEFAULT_BOUNDS,
    ...bounds,
    minWidth: MIN_BOUNDS.width,
    minHeight: MIN_BOUNDS.height,
    useContentSize: true,
    show: false,
    frame: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0E1720' : '#FFFFFF',
    backgroundMaterial: process.platform === 'win32' ? 'mica' : 'none',
    title: 'mini-agent',
    webPreferences: {
      preload: join(DESKTOP_ROOT, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      devTools: !app.isPackaged
    }
  })
  hardenWindow(win)
  win.once('ready-to-show', () => {
    if (!SMOKE) win.show()
    if (SMOKE) runSmoke()
  })
  win.on('resize', scheduleStateSave)
  win.on('move', scheduleStateSave)
  win.on('close', event => {
    // × 只是收进托盘；只有托盘「退出」（或 /exit）才真正关窗。没有托盘时不能藏，
    // 否则窗口既不在任务栏也没有入口，用户只能去任务管理器结束进程。
    if (closeAction({ quitting, trayReady: tray !== null }) === 'hide') {
      event.preventDefault()
      win?.hide()
    }
  })
  win.on('closed', () => { win = null })
  win.loadFile(join(DESKTOP_ROOT, 'renderer', 'index.html')).catch(failStartup)
}

/**
 * 托盘图标：左键显示主窗口，右键菜单是唯一的退出入口。
 *
 * 冒烟运行不建托盘（`--smoke` 要在无人值守下自己退出）；图标缺失时返回 false，
 * 关窗逻辑随之退化为直接退出。
 */
function createTray() {
  if (SMOKE || tray !== null) return tray !== null
  const icon = nativeImage.createFromPath(join(DESKTOP_ROOT, 'assets', 'icon.png'))
  if (icon.isEmpty()) return false
  tray = new Tray(icon.resize({ width: 16, height: 16 }))
  tray.setToolTip('mini-agent')
  tray.setContextMenu(Menu.buildFromTemplate(TRAY_MENU.map(entry => entry.type === 'separator'
    ? { type: 'separator' }
    : { id: entry.id, label: entry.label, click: () => runTrayAction(entry.id) })))
  tray.on('click', () => showWindow())
  return true
}

function runTrayAction(id) {
  const action = trayAction(id)
  if (action === 'show') showWindow()
  if (action === 'quit') {
    quitting = true
    app.quit()
  }
}

/** 从托盘/二次启动回到前台；窗口被销毁时重建一个。 */
function showWindow() {
  if (win === null || win.isDestroyed()) {
    createWindow()
    return
  }
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

function hardenWindow(target) {
  target.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  target.webContents.on('will-navigate', event => event.preventDefault())
  // 只放行主窗口的麦克风（语音输入）；摄像头、通知、地理位置等继续拒绝。
  target.webContents.session.setPermissionRequestHandler((contents, permission, callback, details) => {
    callback(allowsMicrophone(contents, permission, details, target.webContents))
  })
  target.webContents.session.setPermissionCheckHandler((contents, permission, _origin, details) => {
    return allowsMicrophone(contents, permission, details, target.webContents)
  })
  // 右键菜单：输入框给撤销/剪切/复制/粘贴/全选，只读区域只给能作用于选区的项。
  // 角色由 Electron 执行，粘贴落在当前焦点控件，渲染层不接触剪贴板。
  target.webContents.on('context-menu', (_event, params) => {
    const template = contextMenuTemplate(params)
    if (template.length === 0) return
    Menu.buildFromTemplate(template).popup({ window: target })
  })
  target.webContents.on('console-message', (_event, ...args) => {
    if (!app.isPackaged) process.stderr.write(`[renderer] ${String(args[1] ?? args[0] ?? '')}\n`)
  })
  target.webContents.on('render-process-gone', (_event, details) => {
    failureLog().error(`render-process-gone: ${String(details?.reason ?? 'unknown')} (exit ${String(details?.exitCode ?? '?')})`)
    pty?.dispose()
    if (!SMOKE) target.reload()
  })
}

async function runSmoke() {
  await delay(600)
  await waitForLive()
  await smokeVoice()
  await smokeCompletion()
  await smokePrompt('DESKTOP_SMOKE_PROMPT')
  await smokePrompt('DESKTOP_SMOKE_PROMPT2')
  await smokeRailPreview()
  await smokeRailClick()
  await smokeCardExpand()
  await smokeSettings()
  await smokeSpeechToggle()
  await smokeSwitchSessions()
  await smokeStopTurn()
  await smokeTrajectory()
  await smokeAnswerCopy(win, { smokeValue, typePrompt })
  await smokeSelectionCopy(win, { smokeValue, typePrompt })
  await smokeMarkdown(win, { smokeValue, typePrompt })
  await smokeDrop()
  await smokeImageSend()
  await smokeLongPrompt()
  await finishSmoke()
}

/** Read a smoke switch; empty and unset both mean off. */
function smokeValue(name) {
  const value = process.env[name]
  return value === undefined || value === '' ? null : value
}

/**
 * 等 renderer 完成 `agent.start` 再发 prompt。
 * 固定 1.8s 在慢机器/多会话下会抢跑，prompt 打到空 session 上（session null is not open），
 * 后续每一步都跟着失败；这里以 `#live-label` 为准，失败也立即给出可读原因。
 */
async function waitForLive(timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (win === null || win.isDestroyed()) throw new Error('smoke window closed before agent start')
    const probe = await win.webContents.executeJavaScript(`(() => ({
      live: document.getElementById('live-label')?.textContent ?? '',
      toast: document.getElementById('toast')?.textContent ?? ''
    }))()`)
    if (probe.live === 'live') return
    if (probe.live === 'error') throw new Error(`agent start failed: ${probe.toast}`)
    await delay(100)
  }
  throw new Error(`agent start timed out after ${String(timeoutMs)}ms`)
}

/** 语音冒烟：点击麦克风 → 假设备录音 → 停止 → 等离线听写落进草稿。 */
async function smokeVoice() {
  if (smokeValue('DESKTOP_SMOKE_VOICE') !== '1' || win === null) return
  for (let index = 0; index < 40; index += 1) {
    const status = await win.webContents.executeJavaScript(`document.body.dataset.speechStatus ?? ''`)
    if (status === 'ready') break
    await delay(100)
  }
  await win.webContents.executeJavaScript(`document.getElementById('voice-input').click()`)
  await delay(4200)
  await win.webContents.executeJavaScript(`document.getElementById('voice-stop').click()`)
  let text = ''
  for (let index = 0; index < 80; index += 1) {
    await delay(250)
    text = await win.webContents.executeJavaScript(`document.getElementById('prompt').value`)
    const strip = await win.webContents.executeJavaScript(`document.getElementById('voice-strip').hidden`)
    if (strip === true && text.trim() !== '') break
  }
  await win.webContents.executeJavaScript(`document.body.dataset.smokeVoiceText = ${JSON.stringify(text)}`)
}

async function smokeCompletion() {
  const completion = smokeValue('DESKTOP_SMOKE_COMPLETION')
  if (completion === null || win === null) return
  await win.webContents.executeJavaScript(`(() => {
    const input = document.getElementById('prompt')
    input.value = ${JSON.stringify(completion)}
    input.setSelectionRange(input.value.length, input.value.length)
    input.dispatchEvent(new Event('input'))
  })()`)
  await delay(600)
}

async function smokePrompt(name) {
  const prompt = smokeValue(name)
  if (prompt === null || win === null) return
  await typePrompt(prompt)
  await delay(5000)
}

async function smokeRailPreview() {
  if (smokeValue('DESKTOP_SMOKE_RAIL_PREVIEW') !== '1' || win === null) return
  await win.webContents.executeJavaScript(`document.querySelector('.turn-rail-mark')?.dispatchEvent(new Event('pointermove'))`)
  await delay(300)
}

async function smokeRailClick() {
  if (smokeValue('DESKTOP_SMOKE_RAIL_CLICK') !== '1' || win === null) return
  await win.webContents.executeJavaScript(`document.querySelector('.turn-rail-mark')?.click()`)
  await delay(900)
}

/** Record the settled card, then open it so the probe can reach its rows. */
async function smokeCardExpand() {
  if (smokeValue('DESKTOP_SMOKE_CARD') !== '1' || win === null) return
  await win.webContents.executeJavaScript(`(() => {
    document.body.dataset.smokeCardCollapsed = String(document.querySelectorAll('.process-card.is-collapsed').length)
    document.querySelector('.process-card .process-head')?.click()
  })()`)
  await delay(400)
}

/**
 * Open the ledger, click the first record, and leave the settled numbers on
 * `body.dataset` for `probeUi`. Runs last so the two smoke prompts are already
 * persisted as `turn-stats`.
 */
async function smokeTrajectory() {
  if (smokeValue('DESKTOP_SMOKE_TRACE') !== '1' || win === null) return
  await win.webContents.executeJavaScript(`document.getElementById('tab-trace').click()`)
  await delay(1200)
  await win.webContents.executeJavaScript(`document.querySelector('.traj-row')?.click()`)
  await delay(300)
  await win.webContents.executeJavaScript(`(() => {
    document.body.dataset.smokeTrajRows = String(document.querySelectorAll('.traj-row').length)
    document.body.dataset.smokeTrajGroups = String(document.querySelectorAll('.traj-group').length)
    document.body.dataset.smokeTrajDrawer = String(document.getElementById('trace-drawer').hidden === false)
    document.body.dataset.smokeTrajVisible = String(document.getElementById('trace-view').hidden === false)
    document.body.dataset.smokeStatLabels = [...document.querySelectorAll('#composer-stats .stat-text')].map(node => node.textContent).join('|')
  })()`)
}

/**
 * Prove a running turn does not block another conversation: start a slow turn,
 * open a new session, finish a fast turn there, jump back to the slow one while
 * it is still generating, then return to the finished one.
 */
async function smokeSwitchSessions() {
  if (smokeValue('DESKTOP_SMOKE_SWITCH') !== '1' || win === null) return
  await typePrompt('慢问')
  await delay(1200)
  await win.webContents.executeJavaScript(`document.getElementById('new-session').click()`)
  await delay(1200)
  await typePrompt('快问')
  await delay(2600)
  await win.webContents.executeJavaScript(`(() => {
    document.body.dataset.smokeBackgroundReply = document.querySelector('.bubble.assistant .bubble-text')?.textContent ?? ''
    document.body.dataset.smokeSwitchFound = String(Boolean([...document.querySelectorAll('.session-item')].find(node => node.textContent.includes('慢问'))))
    const slow = [...document.querySelectorAll('.session-item')].find(node => node.textContent.includes('慢问'))
    slow?.querySelector('.session-open')?.click()
  })()`)
  await delay(900)
  await win.webContents.executeJavaScript(`(() => {
    document.body.dataset.smokeSwitchBusy = String(document.getElementById('stop').hidden === false)
    document.body.dataset.smokeSwitchSendHidden = String(document.getElementById('send').hidden === true)
  })()`)
  await delay(3000)
  await win.webContents.executeJavaScript(`(() => {
    const fast = [...document.querySelectorAll('.session-item')].find(node => node.textContent.includes('快问'))
    fast?.querySelector('.session-open')?.click()
  })()`)
  await delay(900)
}

/** Busy composer must expose one primary Stop where Send was, and clicking it ends the turn. */
async function smokeStopTurn() {
  if (smokeValue('DESKTOP_SMOKE_STOP') !== '1' || win === null) return
  await typePrompt('慢问')
  await delay(1200)
  await captureShot(process.env.DESKTOP_SMOKE_SHOT_BUSY)
  await win.webContents.executeJavaScript(`document.getElementById('stop').click()`)
  await delay(1500)
}

async function smokeSettings() {
  if (smokeValue('DESKTOP_SMOKE_SETTINGS') !== '1' || win === null) return
  await win.webContents.executeJavaScript(`document.getElementById('open-settings').click()`)
  await delay(900)
  // 分页切换走真实点击路径：先记下打开时的可见页，再点「模型」验证只显示一页；
  // 截图后可回到通用页，保证 finish 状态与未指定停留页时一致。
  const stay = smokeValue('DESKTOP_SMOKE_SETTINGS_PAGE')
  await win.webContents.executeJavaScript(`(() => {
    const pages = [...document.querySelectorAll('.settings-page')].filter(node => !node.hidden).map(node => node.dataset.page)
    document.body.dataset.smokeSettingsPagesOpen = pages.join(',')
    document.getElementById('settings-nav').querySelector('[data-section="models"]').click()
  })()`)
  await delay(200)
  await win.webContents.executeJavaScript(`(() => {
    const pages = [...document.querySelectorAll('.settings-page')].filter(node => !node.hidden).map(node => node.dataset.page)
    document.body.dataset.smokeSettingsNav = pages.join(',')
    const stay = ${JSON.stringify(stay)}
    document.getElementById('settings-nav').querySelector('[data-section="' + (stay || 'general') + '"]').click()
    document.body.dataset.smokeSettingsStay = [...document.querySelectorAll('.settings-page')].filter(node => !node.hidden).map(node => node.dataset.page).join(',')
  })()`)
  if (smokeValue('DESKTOP_SMOKE_ADD_PROVIDER') === '1') {
    await win.webContents.executeJavaScript(`document.getElementById('open-provider').click()`)
    await delay(400)
  }
  // 余额页要等一次 CLI 查询回来再截图，否则只能拍到「查询中…」；打包后冷启动更慢。
  if (stay === 'balance') await delay(2500)
  await captureSettingsSmoke()
  if (stay !== '') {
    await win.webContents.executeJavaScript(`document.getElementById('settings-nav').querySelector('[data-section="general"]').click()`)
  }
}

/** 插件页真实点击：关掉语音 → 状态 disabled → 再打开 → 等模型重新就绪。 */
async function smokeSpeechToggle() {
  if (smokeValue('DESKTOP_SMOKE_SPEECH_TOGGLE') !== '1' || win === null) return
  await win.webContents.executeJavaScript(`document.getElementById('open-settings').click()`)
  await delay(300)
  await win.webContents.executeJavaScript(`document.getElementById('settings-nav').querySelector('[data-section="plugins"]').click()`)
  await delay(300)
  const readStatus = () => win.webContents.executeJavaScript(`document.body.dataset.speechStatus ?? ''`)
  const waitStatus = async (target, timeoutMs = 8000) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (await readStatus() === target) return true
      await delay(150)
    }
    return false
  }
  await win.webContents.executeJavaScript(`document.getElementById('speech-plugin-enabled').click()`)
  const off = await waitStatus('disabled')
  await win.webContents.executeJavaScript(`document.getElementById('speech-plugin-enabled').click()`)
  const on = await waitStatus('ready', 12000)
  await win.webContents.executeJavaScript(`document.body.dataset.smokeSpeechToggle = ${JSON.stringify(`off:${String(off)};on:${String(on)}`)}`)
  await win.webContents.executeJavaScript(`document.getElementById('close-settings').click()`)
  await delay(200)
}
async function typePrompt(text) {
  await win.webContents.executeJavaScript(`(() => {
    const input = document.getElementById('prompt')
    input.value = ${JSON.stringify(text)}
    input.dispatchEvent(new Event('input'))
    document.getElementById('send').click()
  })()`)
}

/** 拖放：合成 dragenter/dragleave 验事件链，再真走一遍 IPC 的 accept/read。 */
let dropProbe = null

async function smokeDrop() {
  if (smokeValue('DESKTOP_SMOKE_DROP') !== '1' || win === null) return
  await win.webContents.executeJavaScript(`(() => {
    const body = document.getElementById('chat-body')
    const data = new DataTransfer()
    data.items.add(new File(['hi'], 'note.txt', { type: 'text/plain' }))
    body.dispatchEvent(new DragEvent('dragenter', { dataTransfer: data, bubbles: true }))
    document.body.dataset.smokeDropEnter = String(!document.getElementById('drop-overlay').hidden)
  })()`)
  await captureShot(smokeValue('DESKTOP_SMOKE_SHOT_DROP'))
  await win.webContents.executeJavaScript(`(() => {
    const body = document.getElementById('chat-body')
    const data = new DataTransfer()
    data.items.add(new File(['hi'], 'note.txt', { type: 'text/plain' }))
    body.dispatchEvent(new DragEvent('dragleave', { dataTransfer: data, bubbles: true }))
    document.body.dataset.smokeDropLeave = String(document.getElementById('drop-overlay').hidden)
    document.body.dataset.smokeAttachmentApi = typeof window.miniAgent.attachments?.accept
    // 合成 File 没有磁盘路径，但调用本身不能抛（真实拖放才有路径）。
    document.body.dataset.smokeAttachmentPath = typeof window.miniAgent.attachments?.pathOf(new File(['x'], 'a.txt'))
  })()`)
  // 合成 File 没有磁盘路径（webUtils 只认真实拖放），所以这里用真文件走一遍 IPC。
  const dir = join(tmpdir(), `mini-agent-smoke-drop-${String(process.pid)}`)
  await mkdir(dir, { recursive: true })
  const note = join(dir, 'note.txt')
  const shot = join(dir, 'shot.png')
  const blob = join(dir, 'blob.exe')
  await writeFile(note, 'smoke 内容', 'utf8')
  await writeFile(shot, 'png-bytes', 'utf8')
  await writeFile(blob, 'x', 'utf8')
  dropProbe = await win.webContents.executeJavaScript(`(async () => {
    const api = window.miniAgent.attachments
    const batch = await api.accept(${JSON.stringify([note, shot, blob])})
    const kept = window.AttachmentModel.acceptBatch([], batch.accepted)
    const read = await api.read(batch.accepted[0].path)
    return {
      entry: typeof api.accept,
      accepted: batch.accepted.map(item => item.kind),
      rejected: batch.rejected.map(item => item.reason),
      keptPaths: kept.kept.map(item => item.path),
      keptImages: kept.kept.filter(item => item.kind === 'image').map(item => item.path),
      text: read.ok === true ? read.text : '',
      readOk: read.ok === true
    }
  })()`)
  await delay(120)
}

/** 图片附件端到端：真走 accept → renderer 模型 → agent.prompt，回包留给探针。 */
async function smokeImageSend() {
  if (smokeValue('DESKTOP_SMOKE_IMAGE') !== '1' || win === null) return
  const dir = join(tmpdir(), `mini-agent-smoke-image-${String(process.pid)}`)
  await mkdir(dir, { recursive: true })
  const shot = join(dir, 'shot.png')
  // 完整 1×1 PNG（含 IDAT/IEND）：真模型会解码，截断的头部会被 400 拒掉。
  await writeFile(shot, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'))
  await win.webContents.executeJavaScript(`(async () => {
    const api = window.miniAgent
    try {
      const batch = await api.attachments.accept([${JSON.stringify(shot)}])
      const kept = window.AttachmentModel.acceptBatch([], batch.accepted)
      const images = kept.kept.filter(item => item.kind === 'image').map(item => item.path)
      const sent = await api.agent.prompt('看图', null, images)
      document.body.dataset.smokeImageImages = images.join('|')
      document.body.dataset.smokeImageReply = String(sent?.text ?? '')
    } catch (error) {
      document.body.dataset.smokeImageImages = ''
      document.body.dataset.smokeImageReply = ''
      document.body.dataset.smokeImageError = String(error?.message ?? error)
    }
  })()`)
  await delay(300)
}

/** 长提示词端到端：52k 字符（真实笔记体量）不再被 IPC 判超长。 */
async function smokeLongPrompt() {
  if (smokeValue('DESKTOP_SMOKE_LONG') !== '1' || win === null) return
  await win.webContents.executeJavaScript(`(async () => {
    const text = 'x'.repeat(52098)
    try {
      // 空白会话在第一条 prompt 后就被占用；这里显式开一条，保证和图片探针可同时跑。
      const opened = await window.miniAgent.agent.newSession('ask')
      const sent = await window.miniAgent.agent.prompt(text, opened?.session ?? null, [])
      document.body.dataset.smokeLongLength = String(text.length)
      document.body.dataset.smokeLongReply = String(sent?.text ?? '')
    } catch (error) {
      document.body.dataset.smokeLongLength = String(text.length)
      document.body.dataset.smokeLongReply = ''
      document.body.dataset.smokeLongError = String(error?.message ?? error)
    }
  })()`)
  await delay(300)
}

/** Screenshot the window to `target` (no-op when unset or no window). */
async function captureShot(target) {
  if (typeof target !== 'string' || target === '' || win === null) return
  win.showInactive()
  await delay(400)
  const image = await win.webContents.capturePage()
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, image.toPNG())
}

/** Screenshot while the settings modal is actually on screen (finish-time is too late). */
async function captureSettingsSmoke() {
  await captureShot(process.env.DESKTOP_SMOKE_SHOT_SETTINGS)
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function probeUi() {
  if (win === null) return {}
  const state = await win.webContents.executeJavaScript(`(() => ({
    users: document.querySelectorAll('.bubble.user').length,
    assistants: document.querySelectorAll('.bubble.assistant').length,
    tools: document.querySelectorAll('.process-row[data-kind="tool"]').length,
    process: {
      cards: document.querySelectorAll('.process-card').length,
      running: document.querySelectorAll('.process-card.is-running').length,
      collapsed: document.querySelectorAll('.process-card.is-collapsed').length,
      statuses: [...document.querySelectorAll('.process-card')].map(node => node.dataset.status ?? ''),
      titles: [...document.querySelectorAll('.process-card .process-title')].map(node => node.textContent),
      summary: document.querySelector('.process-card .process-group-title')?.textContent ?? '',
      kinds: [...document.querySelectorAll('.process-card .process-row')].map(node => node.dataset.kind ?? ''),
      labels: [...document.querySelectorAll('.process-card .process-row-label')].map(node => node.textContent),
      bodies: document.querySelectorAll('.process-card .process-row-body:not([hidden])').length,
      expanded: document.querySelector('.process-card .process-head')?.getAttribute('aria-expanded') ?? '',
      height: Math.round(document.querySelector('.process-card .process-body')?.getBoundingClientRect().height ?? 0),
      overflow: document.querySelector('.process-card .process-body')?.classList.contains('is-scrollable') ?? false
    },
    empty: Boolean(document.querySelector('.chat-empty')),
    pending: !document.getElementById('approval').hidden,
    trace: !document.getElementById('trace-view').hidden,
    stats: {
      hidden: document.getElementById('composer-stats').hidden,
      pills: document.querySelectorAll('#composer-stats .stat-pill').length,
      labels: [...document.querySelectorAll('#composer-stats .stat-text')].map(node => node.textContent),
      dataset: document.body.dataset.smokeStatLabels ?? ''
    },
    trajectory: {
      visible: document.body.dataset.smokeTrajVisible ?? '',
      rows: Number(document.body.dataset.smokeTrajRows ?? 0),
      groups: Number(document.body.dataset.smokeTrajGroups ?? 0),
      drawer: document.body.dataset.smokeTrajDrawer ?? ''
    },
    live: document.getElementById('live-label').textContent,
    session: document.getElementById('chat-title').textContent,
    busy: document.getElementById('stop').hidden === false,
    stopVisible: document.getElementById('stop').hidden === false,
    sendVisible: document.getElementById('send').hidden === false,
    running: document.querySelectorAll('.session-title.is-running').length,
    sessionRows: document.querySelectorAll('.session-item').length,
    backgroundReply: document.body.dataset.smokeBackgroundReply ?? '',
    cardCollapsed: document.body.dataset.smokeCardCollapsed ?? '',
    switchBusy: document.body.dataset.smokeSwitchBusy ?? '',
    switchFound: document.body.dataset.smokeSwitchFound ?? '',
    switchSendHidden: document.body.dataset.smokeSwitchSendHidden ?? '',
    error: document.querySelector('.system-row.is-danger')?.textContent ?? '',
    rail: {
      hidden: document.querySelector('.turn-rail-frame')?.hidden ?? true,
      label: document.querySelector('.turn-rail-frame')?.getAttribute('aria-label') ?? '',
      marks: document.querySelectorAll('.turn-rail-mark').length,
      active: document.querySelector('.turn-rail-mark.is-active')?.dataset.turn ?? '',
      preview: {
        visible: document.querySelector('.turn-rail-preview')?.hidden === false,
        prompt: document.querySelector('.turn-rail-preview-prompt')?.textContent ?? ''
      }
    },
    completion: {
      visible: !document.getElementById('composer-menu').hidden,
      title: document.getElementById('composer-menu-title').textContent,
      items: [...document.querySelectorAll('.composer-menu-item')].map(node => node.textContent)
    },
    composer: {
      card: Math.round(document.querySelector('.composer-card')?.getBoundingClientRect().height ?? 0),
      text: Math.round(document.getElementById('prompt').getBoundingClientRect().height ?? 0),
      toolbar: Math.round(document.querySelector('.composer-toolbar')?.getBoundingClientRect().height ?? 0),
      // 卡片底边到窗口底边的留白：贴底验收用。
      bottom: Math.round(window.innerHeight - (document.querySelector('.composer-card')?.getBoundingClientRect().bottom ?? 0)),
      stopInside: document.getElementById('stop').closest('.composer-card') !== null,
      sendInside: document.getElementById('send').closest('.composer-card') !== null,
      permission: document.getElementById('composer-permission').textContent,
      model: document.getElementById('composer-model').textContent,
      placeholder: document.getElementById('prompt').getAttribute('placeholder') ?? '',
      // 用户要求的是「输入框纯白」：白底 + 发丝边，而不是浅蓝卡片。
      background: getComputedStyle(document.querySelector('.composer-card')).backgroundColor,
      border: getComputedStyle(document.querySelector('.composer-card')).borderTopColor,
      borderWidth: getComputedStyle(document.querySelector('.composer-card')).borderTopWidth
    },
    voice: {
      visible: document.getElementById('voice-input')?.hidden === false,
      inside: document.getElementById('voice-input')?.closest('.composer-card') !== null,
      recording: document.getElementById('voice-input')?.classList.contains('is-recording') ?? false,
      stripHidden: document.getElementById('voice-strip')?.hidden ?? true,
      text: document.body.dataset.smokeVoiceText ?? ''
    },
    speech: {
      status: document.body.dataset.speechStatus ?? '',
      enabled: document.body.dataset.speechEnabled === '1',
      modelDir: document.body.dataset.speechModelDir ?? '',
      pluginStatus: document.getElementById('speech-plugin-status')?.textContent ?? '',
      toggle: document.getElementById('speech-plugin-enabled')?.checked ?? false,
      toggleFlow: document.body.dataset.smokeSpeechToggle ?? '',
      pages: [...document.querySelectorAll('.settings-page')].map(node => node.dataset.page)
    },
    settingsUpdate: {
      status: document.getElementById('settings-update-state')?.textContent ?? '',
      hint: document.getElementById('settings-update-hint')?.textContent ?? '',
      action: document.getElementById('settings-update-action')?.dataset.action ?? '',
      label: document.getElementById('settings-update-action')?.textContent ?? '',
      disabled: document.getElementById('settings-update-action')?.disabled ?? true
    },
    drop: {
      enter: document.body.dataset.smokeDropEnter ?? '',
      leave: document.body.dataset.smokeDropLeave ?? '',
      api: document.body.dataset.smokeAttachmentApi ?? '',
      pathOf: document.body.dataset.smokeAttachmentPath ?? '',
      strip: Boolean(document.getElementById('attachment-strip')),
      stripHidden: document.getElementById('attachment-strip').hidden
    },
    dropIpc: ${JSON.stringify(dropProbe)},
    image: {
      images: document.body.dataset.smokeImageImages ?? '',
      reply: document.body.dataset.smokeImageReply ?? '',
      error: document.body.dataset.smokeImageError ?? ''
    },
    long: {
      length: document.body.dataset.smokeLongLength ?? '',
      reply: document.body.dataset.smokeLongReply ?? '',
      error: document.body.dataset.smokeLongError ?? ''
    },
    settings: {
      open: !document.getElementById('settings').hidden,
      modal: document.getElementById('settings').classList.contains('modal'),
      pages: [...document.querySelectorAll('.settings-page')].map(node => node.dataset.page),
      visiblePages: [...document.querySelectorAll('.settings-page')].filter(node => !node.hidden).map(node => node.dataset.page),
      activeSection: document.querySelector('#settings-nav .is-active')?.dataset.section ?? '',
      navLabels: [...document.querySelectorAll('#settings-nav button')].map(node => node.textContent),
      navClick: document.body.dataset.smokeSettingsNav ?? '',
      stay: document.body.dataset.smokeSettingsStay ?? '',
      pagesAtOpen: document.body.dataset.smokeSettingsPagesOpen ?? '',
      generalKeys: document.querySelectorAll('.settings-page[data-page="general"] kbd').length,
      credential: document.getElementById('general-credential')?.textContent ?? '',
      modelOptions: [...document.querySelectorAll('#model-select option')].map(node => node.value),
      catalogOptions: [...document.querySelectorAll('#catalog-provider option')].map(node => node.value),
      account: {
        state: document.getElementById('account-state')?.textContent ?? '',
        logout: document.getElementById('account-logout')?.hidden === false,
        key: document.getElementById('account-key') !== null,
        login: document.getElementById('account-login') !== null,
        providerSelect: document.getElementById('provider') !== null
      },
      deleteButtons: [...document.querySelectorAll('.provider-row .mini-btn.danger')].map(node => ({
        label: node.textContent,
        disabled: node.disabled
      })),
      current: document.getElementById('model-current').textContent,
      context: document.getElementById('context-state').textContent,
      providers: [...document.querySelectorAll('.provider-row')].map(node => ({
        id: node.dataset.provider ?? '',
        name: node.querySelector('strong')?.textContent ?? '',
        meta: node.querySelector('.muted')?.textContent ?? '',
        missing: Boolean(node.querySelector('.status-dot.is-missing')),
        removable: Boolean(node.querySelector('.mini-btn.danger:not([disabled])'))
      })),
      webHint: document.getElementById('web-hint').textContent,
      webSearch: document.getElementById('web-search-provider').value,
      webFetch: document.getElementById('web-fetch-provider').value,
      balance: {
        page: Boolean(document.querySelector('.settings-page[data-page="balance"]')),
        nav: document.querySelector('#settings-nav [data-section="balance"]')?.textContent ?? '',
        hero: Boolean(document.querySelector('.settings-page[data-page="balance"] .balance-hero')),
        refresh: document.getElementById('refresh-balance') !== null
      },
      dialog: {
        visible: !document.getElementById('provider-dialog').hidden,
        title: document.getElementById('provider-title').textContent,
        tab: document.querySelector('#provider-dialog [data-tab].is-active')?.dataset.tab ?? ''
      }
    }
  }))()`)
  state.copy = await probeCopy(win)
  state.markdown = await probeMarkdown(win)
  return state
}

async function finishSmoke() {
  const payload = {
    ok: true,
    window: Boolean(win),
    size: win?.getContentSize() ?? [],
    runtime: runtimeRoot,
    workspace,
    version: app.getVersion(),
    node: nodeBinary(),
    theme: themeState(),
    ui: await probeUi(),
    clipboard: await readClipboard(win, smokeValue)
  }
  process.stdout.write(`${JSON.stringify(payload)}\n`)
  if (process.env.DESKTOP_SMOKE_OUT) {
    await writeFile(process.env.DESKTOP_SMOKE_OUT, `${JSON.stringify(payload)}\n`, 'utf8')
  }
  await captureSmoke()
  app.quit()
}

async function captureSmoke() {
  const target = process.env.DESKTOP_SMOKE_SHOT
  if (target === undefined || target === '' || win === null) return
  // A window that never painted hands back a stale frame; one frame is enough.
  win.showInactive()
  await delay(400)
  const image = await win.webContents.capturePage()
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, image.toPNG())
}

function speechRuntimePaths() {
  if (app.isPackaged) {
    return {
      workerPath: join(process.resourcesPath, 'runtime', 'sensevoice-worker.cjs'),
      sherpaRoot: join(process.resourcesPath, 'app.asar.unpacked', 'node_modules')
    }
  }
  return {
    workerPath: join(DESKTOP_ROOT, 'lib', 'sensevoice-worker.cjs'),
    sherpaRoot: join(DESKTOP_ROOT, 'node_modules')
  }
}

function emptySpeechState(message = '') {
  return {
    enabled: false,
    status: 'error',
    modelDir: '',
    missing: [],
    progress: null,
    message,
    loaded: false
  }
}

function registerIpc() {
  updateChecker = createUpdateChecker()
  const paths = speechRuntimePaths()
  speechPlugin = new SpeechPlugin({
    configFile: join(app.getPath('userData'), 'speech-plugin.json'),
    nodePath: nodeBinary(),
    workerPath: paths.workerPath,
    sherpaRoot: paths.sherpaRoot,
    onState: state => send(CHANNELS.speechEvent, state)
  })
  void speechPlugin.init().catch(error => {
    send(CHANNELS.speechEvent, emptySpeechState(error instanceof Error ? error.message : '语音插件初始化失败'))
  })
  handle(CHANNELS.ptySpawn, async payload => {
    const cwd = await authorizeDirectory(payload?.cwd, allowedRoots)
    return await pty.spawn({
      cwd,
      cols: payload.cols,
      rows: payload.rows,
      session: payload.session,
      permission: payload.permission
    })
  })
  handle(CHANNELS.ptyWrite, payload => pty.write(String(payload?.id ?? ''), assertWriteData(payload?.data)))
  handle(CHANNELS.ptyResize, payload => pty.resize(String(payload?.id ?? ''), payload?.cols, payload?.rows))
  handle(CHANNELS.ptyKill, payload => pty.kill(String(payload?.id ?? '')))
  handle(CHANNELS.agentStart, async payload => await startAgent(payload))
  handle(CHANNELS.agentPrompt, async payload => await pool.request(requireSession(payload), 'prompt', {
    message: assertPrompt(payload?.message),
    images: assertOptionalAttachmentPaths(payload?.images)
  }))
  handle(CHANNELS.agentCancel, async payload => await pool.request(requireSession(payload), 'cancel'))
  handle(CHANNELS.agentRespond, async payload => {
    const approval = assertApproval(payload)
    const client = pool.require(requireSession(payload)).client
    return await client.respond(approval.requestId, approval.allow, approval.feedback)
  })
  handle(CHANNELS.agentCompact, async payload => await pool.request(requireSession(payload), 'compact', { focus: String(payload?.focus ?? '').slice(0, 2000) }))
  handle(CHANNELS.agentGoal, async payload => await pool.request(requireSession(payload), 'goal', { command: String(payload?.command ?? '').slice(0, 4000) }))
  handle(CHANNELS.agentPermissionSet, async payload => await pool.request(requireSession(payload), 'permission.set', { mode: assertPermissionMode(payload?.mode) }))
  handle(CHANNELS.agentModelSet, async payload => await pool.request(requireSession(payload), 'model.set', { value: assertModelValue(payload?.value) }))
  handle(CHANNELS.agentSessionNew, async payload => await pool.open({
    newSession: true,
    cwd: workspace,
    permission: payload?.permission === undefined ? 'ask' : assertPermissionMode(payload.permission)
  }))
  handle(CHANNELS.agentSessionLoad, async payload => await pool.open({
    session: assertSessionId(payload?.session),
    cwd: workspace,
    permission: payload?.permission === undefined ? 'ask' : assertPermissionMode(payload.permission)
  }))
  handle(CHANNELS.agentSessionDelete, async payload => {
    const session = assertSessionId(payload?.session)
    if (pool.isRunning(session)) throw new Error('当前回合还在运行，先停止再删除会话')
    const result = await pool.requestIdle('session.delete', { session })
    pool.close(session)
    return result
  })
  handle(CHANNELS.agentSessionRename, async payload => await pool.requestIdle('session.rename', {
    session: assertSessionId(payload?.session),
    title: assertTitle(payload?.title)
  }))
  handle(CHANNELS.agentTrace, async payload => await pool.requestAny('session.trace', {
    session: payload?.session === undefined ? undefined : assertSessionId(payload.session)
  }))
  handle(CHANNELS.agentSubagents, async payload => {
    // 会话级数据必须问拥有它的进程；其它进程的 subagent 列表属于别的会话。
    const session = typeof payload?.session === 'string' && payload.session !== '' ? assertSessionId(payload.session) : null
    const pending = pool.requestOwned(session, 'subagent.list', {})
    return pending === null ? [] : await pending
  })
  handle(CHANNELS.agentSubagentInterrupt, async payload => {
    const session = typeof payload?.session === 'string' && payload.session !== '' ? assertSessionId(payload.session) : null
    const pending = pool.requestOwned(session, 'subagent.interrupt', { id: assertTitle(payload?.id) })
    return pending === null ? false : await pending
  })
  handle(CHANNELS.cliRun, async payload => await cli.run(payload?.command, payload?.args ?? []))
  handle(CHANNELS.cliLogin, async payload => await cli.login(String(payload?.provider ?? ''), String(payload?.key ?? '')))
  handle(CHANNELS.appState, async () => await appState())
  handle(CHANNELS.appUpdate, async payload => (updateChecker === null ? { phase: 'idle' } : await updateChecker.check({ force: payload?.force === true })))
  handle(CHANNELS.appUpdateOpen, async () => await openUpdatePage())
  handle(CHANNELS.speechState, async () => (speechPlugin === null ? emptySpeechState('语音插件未初始化') : speechPlugin.state()))
  handle(CHANNELS.speechSetEnabled, async payload => (speechPlugin === null ? emptySpeechState('语音插件未初始化') : await speechPlugin.setEnabled(payload?.enabled === true)))
  handle(CHANNELS.speechDownload, async () => (speechPlugin === null ? emptySpeechState('语音插件未初始化') : await speechPlugin.download()))
  handle(CHANNELS.speechReload, async () => (speechPlugin === null ? emptySpeechState('语音插件未初始化') : await speechPlugin.reload()))
  handle(CHANNELS.speechChooseDir, async () => {
    if (speechPlugin === null) return emptySpeechState('语音插件未初始化')
    const options = { title: '选择 SenseVoice 模型目录', properties: ['openDirectory'] }
    const picked = win === null ? await dialog.showOpenDialog(options) : await dialog.showOpenDialog(win, options)
    if (picked.canceled || picked.filePaths.length === 0) return speechPlugin.state()
    return await speechPlugin.setModelDir(picked.filePaths[0])
  })
  handle(CHANNELS.voiceTranscribe, async payload => {
    if (speechPlugin === null) return { ok: false, code: 'VOICE_UNAVAILABLE', message: '语音输入未就绪' }
    try {
      return { ok: true, text: await speechPlugin.transcribe(payload?.audio) }
    } catch (error) {
      const code = error?.code === 'VOICE_UNAVAILABLE' || error?.code === 'VOICE_EMPTY' ? error.code : 'VOICE_FAILED'
      return {
        ok: false,
        code,
        message: error instanceof Error ? error.message : '语音识别失败'
      }
    }
  })
  handle(CHANNELS.appSettings, async () => await settingsState())
  handle(CHANNELS.appBalance, async () => await balanceState())
  handle(CHANNELS.appSessions, async () => await listSessions())
  handle(CHANNELS.appSetModel, async payload => await cli.run('model', ['set', String(payload?.value ?? '')]))
  handle(CHANNELS.appSettingsSet, async payload => await savePreferences(payload))
  handle(CHANNELS.appWorkspace, async () => await chooseWorkspace())
  handle(CHANNELS.appWorkspaceList, async () => await workspaceListPayload())
  handle(CHANNELS.appWorkspaceAdd, async () => await workspaceAdd())
  handle(CHANNELS.appWorkspaceRename, async payload => await workspaceRename(payload))
  handle(CHANNELS.appWorkspaceRemove, async payload => await workspaceRemove(payload))
  handle(CHANNELS.appWorkspaceActivate, async payload => await workspaceActivate(payload))
  handle(CHANNELS.appWorkspaceReveal, async payload => await workspaceReveal(payload))
  handle(CHANNELS.appTrace, async payload => await trace(payload?.session))
  handle(CHANNELS.fsComplete, async payload => await completeFiles(workspace, payload?.query))
  handle(CHANNELS.clipboardWrite, async payload => {
    await clipboard.writeText(assertClipboardText(payload?.text))
    return { ok: true }
  })
  handle(CHANNELS.attachmentsAccept, async payload => await acceptFiles(assertAttachmentPaths(payload?.paths)))
  handle(CHANNELS.attachmentsRead, async payload => await readAttachmentText(assertAttachmentPath(payload?.path)))
  handle(CHANNELS.viewerRead, async payload => await readViewerText(workspace, allowedRoots, assertViewerPath(payload?.path)))
  handle(CHANNELS.viewerMediaUrl, async payload => await viewerMediaDataUrl(workspace, allowedRoots, assertViewerPath(payload?.path)))
  handle(CHANNELS.viewerOpenExternal, async payload => await openExternalViewerFile(payload))
  handle(CHANNELS.windowMinimize, () => { win?.minimize(); return { ok: true } })
  handle(CHANNELS.windowToggle, () => {
    if (win === null) return { ok: false }
    if (win.isMaximized()) win.unmaximize()
    else win.maximize()
    return { ok: true }
  })
  handle(CHANNELS.windowClose, () => { win?.close(); return { ok: true } })
  // /exit：真正的退出。窗口的 × 与在此不同，只收起窗口。
  handle(CHANNELS.appQuit, () => {
    quitting = true
    app.quit()
    return { ok: true }
  })
}

function handle(channel, fn) {
  ipcMain.handle(channel, async (event, payload) => {
    assertSender(event)
    return await fn(payload)
  })
}

/**
 * Build one client, but only after proving the child can even be launched.
 *
 * A stripped install used to surface as "agent exited with code 1" on the first
 * message; naming the missing file turns that into a two-second fix.
 */
function newAgentClient(cwd) {
  const check = preflightRuntime({ nodePath: nodeBinary(), binPath: binPath(), exists: existsSync })
  if (!check.ok) throw new Error(`运行时缺失：${check.missing.join('；')}。安装包可能不完整，请重新安装或改用便携版。`)
  const client = new AgentClient({
    nodePath: nodeBinary(),
    binPath: binPath(),
    cwd,
    env: childEnv()
  })
  return client
}

async function startAgent(payload) {
  const options = agentStartOptions(payload)
  if (options.restart) return await pool.restart({ ...options, cwd: workspace })
  return await pool.open({ ...options, cwd: workspace })
}

function agentStartOptions(payload) {
  const session = payload?.session === undefined || payload?.session === null ? null : assertSessionId(payload.session)
  const permission = payload?.permission === undefined ? 'ask' : assertPermissionMode(payload.permission)
  return {
    session,
    permission,
    restart: payload?.restart === true,
    newSession: payload?.newSession !== false
  }
}

function requireSession(payload) {
  if (payload?.session === undefined || payload.session === null) return null
  return assertSessionId(payload.session)
}

function assertSender(event) {
  if (win === null || event.sender !== win.webContents) throw new Error('untrusted sender')
  const url = event.senderFrame?.url ?? ''
  if (!url.startsWith('file://') || !url.includes('/renderer/index.html')) throw new Error('untrusted frame')
}

async function appState() {
  return {
    version: app.getVersion(),
    workspace,
    platform: process.platform,
    theme: themeState(),
    roots: allowedRoots
  }
}

/** 默认检查 GitHub 最新 release；环境变量只用于线下验证，不写进用户配置。 */
function updateApiUrl() {
  return process.env.MINI_AGENT_UPDATE_API
    ?? 'https://api.github.com/repos/xzgjj/mini-agent/releases/latest'
}

/** 404 = 还没有正式发布，按「无更新」处理，不当错误上报。 */
async function fetchLatestRelease() {
  const response = await fetch(updateApiUrl(), {
    headers: {
      accept: 'application/vnd.github+json',
      'user-agent': `mini-agent/${app.getVersion()}`
    },
    signal: AbortSignal.timeout(8_000)
  })
  if (response.status === 404) return null
  if (!response.ok) throw new Error(`update check failed: HTTP ${String(response.status)}`)
  return await response.json()
}

function createUpdateChecker() {
  return new UpdateChecker({
    currentVersion: app.getVersion(),
    cacheFile: join(app.getPath('userData'), 'update-check.json'),
    fetchLatest: fetchLatestRelease
  })
}

/** renderer 不能传 URL；只打开 checker 当前候选的 https 发布页。 */
async function openUpdatePage() {
  const state = updateChecker?.snapshot()
  if (state?.phase !== 'available' || typeof state.url !== 'string') return { ok: false, error: 'no-update' }
  try {
    await shell.openExternal(state.url)
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message.slice(0, 200) : 'open-failed' }
  }
}

async function settingsState() {
  const [doctor, model, web, account, preferences] = await Promise.all([
    cli.run('doctor', ['--json']),
    cli.run('model', ['list', '--json']),
    cli.run('web', ['status', '--json']),
    cli.loginStatus('account'),
    cli.run('settings', ['show', '--json'])
  ])
  return {
    doctor: doctor.code === 0 ? normalizeDoctor(parseJson(doctor.stdout)) : {},
    model: model.code === 0 ? parseJson(model.stdout) : null,
    web: web.code === 0 ? parseJson(web.stdout) : null,
    preferences: preferences.code === 0 ? parseJson(preferences.stdout) : null,
    // 账号是账号：只报自己的状态，与模型凭据无关。
    account: account.code === 0 ? parseAccountStatus(account.stdout) : { configured: false, source: 'missing' },
    sessions: await listSessions(),
    workspace,
    theme: themeState()
  }
}

/**
 * Persist the seven P23-4 preference fields through the CLI, one key at a time.
 *
 * The renderer never writes config.json: `settings set` validates each value and
 * reports a real error code, which the settings page can show as-is.
 */
async function savePreferences(payload) {
  const ui = payload?.ui ?? {}
  const subagent = payload?.subagent ?? {}
  const writes = [
    ...['fontSize', 'locale', 'density'].map(key => [`ui.${key}`, ui[key]]),
    ...['enabled', 'permission', 'maxDepth', 'maxConcurrent'].map(key => [`subagent.${key}`, subagent[key]])
  ].filter(([, value]) => value !== undefined && value !== null && String(value) !== '')
  for (const [key, value] of writes) {
    const result = await cli.run('settings', ['set', String(key).replace(/^ui\./u, '').replace(/^subagent\./u, ''), String(value)])
    if (result.code !== 0) throw new Error(result.stderr.trim() || `保存 ${String(key)} 失败`)
  }
  return await settingsState()
}
async function balanceState() {
  const result = await cli.run('balance', ['--json'])
  const fallback = { checkedAt: new Date().toISOString(), currentProvider: '', providers: [], error: '余额查询失败' }
  if (result.code !== 0) {
    return { ...fallback, error: String(result.stderr || fallback.error).trim().slice(0, 300) }
  }
  const payload = parseJson(result.stdout)
  if (payload === null || typeof payload !== 'object' || !Array.isArray(payload.providers)) {
    return { ...fallback, error: '余额返回格式无法识别' }
  }
  return payload
}

/** `MINI_AGENT_ACCOUNT: configured（来源 file，只读）` → redacted state. */
function parseAccountStatus(text) {  const line = String(text ?? '')
  const configured = /:\s*configured/u.test(line)
  const source = /来源\s*([a-z-]+)/u.exec(line)?.[1] ?? (configured ? 'file' : 'missing')
  return { configured, source }
}

async function listSessions() {
  const result = await cli.run('sessions', ['list', '--json'])
  if (result.code !== 0) return []
  return normalizeSessions(parseJson(result.stdout))
}

async function trace(session) {
  if (!SESSION_ID.test(String(session ?? ''))) throw new TypeError('invalid session id')
  return await cli.run('sessions', ['show', String(session)])
}

async function chooseWorkspace() {
  const picked = await dialog.showOpenDialog(win, {
    title: '选择工作区',
    defaultPath: workspace,
    properties: ['openDirectory', 'createDirectory']
  })
  if (picked.canceled || picked.filePaths[0] === undefined) return { ok: false }
  workspace = await authorizeDirectory(picked.filePaths[0], unique([...allowedRoots, picked.filePaths[0]]))
  allowedRoots = unique([...allowedRoots, workspace])
  await workspaceRegistry.ensure(workspace)
  pty.dispose()
  await saveWindowState()
  return { ok: true, workspace }
}

function requireWorkspaceRegistry() {
  if (workspaceRegistry === null) throw new Error('workspace registry is not initialized')
  return workspaceRegistry
}

async function workspaceListPayload() {
  const items = await requireWorkspaceRegistry().list()
  const workspaces = await Promise.all(items.map(async item => ({
    ...item,
    exists: (await stat(item.path).catch(() => null))?.isDirectory() === true,
    current: samePath(item.path, workspace)
  })))
  return { ok: true, current: workspace, workspaces }
}

async function workspaceAdd() {
  const picked = await dialog.showOpenDialog(win, {
    title: '添加工作区',
    defaultPath: workspace,
    properties: ['openDirectory', 'createDirectory']
  })
  if (picked.canceled || picked.filePaths[0] === undefined) return { ok: false }
  const path = await authorizeDirectory(picked.filePaths[0], unique([...allowedRoots, picked.filePaths[0]]))
  allowedRoots = unique([...allowedRoots, path])
  const added = await requireWorkspaceRegistry().ensure(path)
  return { ...(await workspaceListPayload()), added }
}

async function workspaceRename(payload) {
  const id = assertWorkspaceId(payload?.id)
  const title = assertTitle(payload?.title)
  await requireWorkspaceRegistry().rename(id, title)
  return await workspaceListPayload()
}

async function workspaceRemove(payload) {
  const id = assertWorkspaceId(payload?.id)
  const removed = await requireWorkspaceRegistry().remove(id)
  return { ...(await workspaceListPayload()), removed }
}

async function workspaceCandidate(payload) {
  if (payload?.id !== undefined) {
    const item = await requireWorkspaceRegistry().find(assertWorkspaceId(payload.id))
    if (item === null) throw new Error(`no workspace ${String(payload.id)}`)
    return item.path
  }
  if (payload?.session !== undefined) {
    const session = assertSessionId(payload.session)
    const row = (await listSessions()).find(item => item.id === session)
    if (row === undefined || row.cwd === '') throw new Error(`session ${session} has no workspace`)
    return row.cwd
  }
  throw new TypeError('workspace id or session is required')
}

async function workspaceActivate(payload) {
  const candidate = await workspaceCandidate(payload)
  const path = await authorizeDirectory(candidate, unique([...allowedRoots, candidate]))
  if (samePath(path, workspace)) return { ok: true, workspace, changed: false }
  workspace = path
  allowedRoots = unique([...allowedRoots, path])
  pty?.dispose()
  await saveWindowState()
  return { ok: true, workspace, changed: true }
}

async function workspaceReveal(payload) {
  const item = await requireWorkspaceRegistry().find(assertWorkspaceId(payload?.id))
  if (item === null) throw new Error(`no workspace ${String(payload?.id)}`)
  const error = await shell.openPath(item.path)
  return { ok: error === '', error }
}

/** 文件级外开：存在性 / realpath 钉根通过后才交给系统默认应用。 */
async function openExternalViewerFile(payload) {
  const relativePath = assertViewerOpenExternal(payload?.path)
  const file = await resolveViewerFile(workspace, allowedRoots, relativePath)
  const error = await shell.openPath(file.path)
  return { ok: error === '', error, path: relativePath }
}

function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return {}
  }
}

function themeState() {
  return { dark: nativeTheme.shouldUseDarkColors, system: true }
}

function send(channel, payload) {
  if (win !== null && !win.isDestroyed()) win.webContents.send(channel, payload)
}

function resolveRuntimeRoot() {
  if (app.isPackaged) return join(process.resourcesPath, 'runtime')
  return resolve(DESKTOP_ROOT, '..')
}

function binPath() {
  return join(runtimeRoot, 'bin', 'dsh-min.mjs')
}

function nodeBinary() {
  if (process.env.DSH_MIN_NODE) return process.env.DSH_MIN_NODE
  const bundled = join(runtimeRoot, 'node.exe')
  if (existsSync(bundled)) return bundled
  const command = process.platform === 'win32' ? 'where' : 'which'
  const found = spawnSync(command, ['node'], { encoding: 'utf8', windowsHide: true })
  const first = found.status === 0 ? found.stdout.split(/\r?\n/)[0]?.trim() : ''
  return first !== '' && first !== undefined ? first : process.execPath
}

function childEnv() {
  return { ...process.env, ELECTRON_RUN_AS_NODE: '1', TERM: 'xterm-256color', COLORTERM: 'truecolor' }
}

async function initialWorkspace() {
  const env = process.env.DSH_MIN_CWD
  const state = await readState()
  const candidate = env ?? state.workspace ?? (app.isPackaged ? app.getPath('home') : resolve(DESKTOP_ROOT, '..'))
  try {
    return await authorizeDirectory(candidate, unique([app.getPath('home'), candidate]))
  } catch {
    return app.getPath('home')
  }
}

function statePath() {
  return join(app.getPath('userData'), 'window-state.json')
}

/** The CLI's home is the shared source of truth for the workspace registry. */
function workspaceStatePath() {
  return join(process.env.DSH_MIN_HOME ?? join(app.getPath('home'), '.dsh-min'), 'workspaces.json')
}

async function readState() {
  try {
    return JSON.parse(await readFile(statePath(), 'utf8'))
  } catch {
    return {}
  }
}

async function readWindowState() {
  const state = await readState()
  const bounds = state.bounds
  if (bounds === undefined || typeof bounds !== 'object') return {}
  return ['x', 'y', 'width', 'height'].reduce((out, key) => {
    if (Number.isInteger(bounds[key])) out[key] = bounds[key]
    return out
  }, {})
}

function scheduleStateSave() {
  if (saveTimer !== null) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => { void saveWindowState() }, 400)
}

async function saveWindowState() {
  if (win === null || win.isDestroyed()) return
  const bounds = win.getNormalBounds()
  await mkdir(dirname(statePath()), { recursive: true })
  await writeFile(statePath(), `${JSON.stringify({ bounds, workspace }, null, 2)}\n`, 'utf8').catch(() => undefined)
}

function unique(values) {
  return [...new Set(values.filter(value => typeof value === 'string' && value !== ''))]
}

app.on('before-quit', () => {
  quitting = true
  tray?.destroy()
  tray = null
  pool?.closeAll()
  pty?.dispose()
  speechPlugin?.dispose()
  if (saveTimer !== null) clearTimeout(saveTimer)
})
app.on('window-all-closed', () => app.quit())
app.on('activate', () => {
  if (app.isReady()) showWindow()
})

