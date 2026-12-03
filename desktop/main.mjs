/**
 * Electron main process for mini-agent.
 *
 * Privilege stays here: renderer is sandboxed, has no Node, no fs, and can only
 * call the fixed IPC surface in `lib/contracts.mjs`. The Agent itself is the
 * existing `bin/dsh-min.mjs` process running under a PTY.
 */
import { app, BrowserWindow, dialog, ipcMain, nativeTheme } from 'electron'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { CHANNELS, SESSION_ID, assertWriteData } from './lib/contracts.mjs'
import { CliBridge } from './lib/cli-bridge.mjs'
import { authorizeDirectory } from './lib/paths.mjs'
import { PtyManager } from './lib/pty-manager.mjs'
import { normalizeDoctor, normalizeSessions } from './lib/sessions.mjs'

const DESKTOP_ROOT = dirname(fileURLToPath(import.meta.url))
const SMOKE = process.argv.includes('--smoke')
const DEFAULT_BOUNDS = { width: 1280, height: 820 }
const MIN_BOUNDS = { width: 960, height: 600 }

let win = null
let pty = null
let cli = null
let runtimeRoot = ''
let workspace = ''
let allowedRoots = []
let saveTimer = null

app.setName('mini-agent')
if (process.platform === 'win32') app.setAppUserModelId('com.miniagent.desktop')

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
  allowedRoots = unique([app.getPath('home'), workspace, resolve(DESKTOP_ROOT, '..'), runtimeRoot])
  cli = new CliBridge({ nodePath: nodeBinary(), binPath: binPath(), cwd: workspace, env: childEnv() })
  pty = new PtyManager({
    nodePath: nodeBinary(),
    binPath: binPath(),
    env: childEnv(),
    onData: payload => send(CHANNELS.ptyData, payload),
    onExit: payload => send(CHANNELS.ptyExit, payload)
  })
  registerIpc()
  createWindow()
  nativeTheme.on('updated', () => send(CHANNELS.appTheme, themeState()))
}

function failStartup(error) {
  const message = `mini-agent desktop failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`
  process.stderr.write(message)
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
  win.on('closed', () => { win = null })
  win.loadFile(join(DESKTOP_ROOT, 'renderer', 'index.html')).catch(failStartup)
}

function hardenWindow(target) {
  target.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  target.webContents.on('will-navigate', event => event.preventDefault())
  target.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  target.webContents.on('console-message', (_event, ...args) => {
    if (!app.isPackaged) process.stderr.write(`[renderer] ${String(args[1] ?? args[0] ?? '')}\n`)
  })
  target.webContents.on('render-process-gone', () => {
    pty?.dispose()
    if (!SMOKE) target.reload()
  })
}

function runSmoke() {
  setTimeout(() => { void finishSmoke() }, 2200)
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
    theme: themeState()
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
  const image = await win.webContents.capturePage()
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, image.toPNG())
}

function registerIpc() {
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
  handle(CHANNELS.cliRun, async payload => await cli.run(payload?.command, payload?.args ?? []))
  handle(CHANNELS.cliLogin, async payload => await cli.login(String(payload?.provider ?? ''), String(payload?.key ?? '')))
  handle(CHANNELS.appState, async () => await appState())
  handle(CHANNELS.appSettings, async () => await settingsState())
  handle(CHANNELS.appSessions, async () => await listSessions())
  handle(CHANNELS.appSetModel, async payload => await cli.run('model', ['set', String(payload?.value ?? '')]))
  handle(CHANNELS.appWorkspace, async () => await chooseWorkspace())
  handle(CHANNELS.appTrace, async payload => await trace(payload?.session))
  handle(CHANNELS.windowMinimize, () => { win?.minimize(); return { ok: true } })
  handle(CHANNELS.windowToggle, () => {
    if (win === null) return { ok: false }
    if (win.isMaximized()) win.unmaximize()
    else win.maximize()
    return { ok: true }
  })
  handle(CHANNELS.windowClose, () => { win?.close(); return { ok: true } })
}

function handle(channel, fn) {
  ipcMain.handle(channel, async (event, payload) => {
    assertSender(event)
    return await fn(payload)
  })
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

async function settingsState() {
  const doctor = await cli.run('doctor', ['--json'])
  const models = await cli.run('model', ['list'])
  return {
    doctor: doctor.code === 0 ? normalizeDoctor(parseJson(doctor.stdout)) : {},
    models: models.stdout,
    sessions: await listSessions(),
    workspace,
    theme: themeState()
  }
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
  pty.dispose()
  await saveWindowState()
  return { ok: true, workspace }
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
  pty?.dispose()
  if (saveTimer !== null) clearTimeout(saveTimer)
})
app.on('window-all-closed', () => app.quit())
app.on('activate', () => {
  if (win === null && app.isReady()) createWindow()
})
