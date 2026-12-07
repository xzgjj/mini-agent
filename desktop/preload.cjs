/**
 * Sandboxed preload: expose one tiny, typed surface. No Node, no fs, no spawn.
 * Every channel name is copied from lib/contracts.mjs (kept in sync by tests).
 */
const { contextBridge, ipcRenderer, webUtils } = require('electron')

const CHANNELS = Object.freeze({
  ptySpawn: 'desktop:pty:spawn',
  ptyWrite: 'desktop:pty:write',
  ptyResize: 'desktop:pty:resize',
  ptyKill: 'desktop:pty:kill',
  ptyData: 'desktop:pty:data',
  ptyExit: 'desktop:pty:exit',
  agentStart: 'desktop:agent:start',
  agentPrompt: 'desktop:agent:prompt',
  agentCancel: 'desktop:agent:cancel',
  agentRespond: 'desktop:agent:respond',
  agentCompact: 'desktop:agent:compact',
  agentGoal: 'desktop:agent:goal',
  agentPermissionSet: 'desktop:agent:permission',
  agentModelSet: 'desktop:agent:model',
  agentSessionNew: 'desktop:agent:session:new',
  agentSessionLoad: 'desktop:agent:session:load',
  agentSessionDelete: 'desktop:agent:session:delete',
  agentSessionRename: 'desktop:agent:session:rename',
  agentTrace: 'desktop:agent:trace',
  agentSubagents: 'desktop:agent:subagents',
  agentSubagentInterrupt: 'desktop:agent:subagents:interrupt',
  agentEvent: 'desktop:agent:event',
  fsComplete: 'desktop:fs:complete',
  clipboardWrite: 'desktop:clipboard:write',
  attachmentsAccept: 'desktop:attachments:accept',
  attachmentsRead: 'desktop:attachments:read',
  viewerRead: 'desktop:viewer:read',
  viewerMediaUrl: 'desktop:viewer:media-url',
  viewerOpenExternal: 'desktop:viewer:open-external',
  cliRun: 'desktop:cli:run',
  cliLogin: 'desktop:cli:login',
  appState: 'desktop:app:state',
  appWorkspace: 'desktop:app:workspace',
  appWorkspaceList: 'desktop:workspace:list',
  appWorkspaceAdd: 'desktop:workspace:add',
  appWorkspaceRename: 'desktop:workspace:rename',
  appWorkspaceRemove: 'desktop:workspace:remove',
  appWorkspaceActivate: 'desktop:workspace:activate',
  appWorkspaceReveal: 'desktop:workspace:reveal',
  appSettings: 'desktop:app:settings',
  appSettingsSet: 'desktop:app:settings:set',
  appSessions: 'desktop:app:sessions',
  appBalance: 'desktop:app:balance',
  appSetModel: 'desktop:app:model',
  appTheme: 'desktop:app:theme',
  appTrace: 'desktop:app:trace',
  appQuit: 'desktop:app:quit',
  appUpdate: 'desktop:app:update',
  appUpdateOpen: 'desktop:app:update:open',
  speechState: 'desktop:speech:state',
  speechSetEnabled: 'desktop:speech:enabled',
  speechDownload: 'desktop:speech:download',
  speechReload: 'desktop:speech:reload',
  speechChooseDir: 'desktop:speech:dir',
  speechEvent: 'desktop:speech:event',
  voiceTranscribe: 'desktop:voice:transcribe',
  windowMinimize: 'desktop:window:minimize',
  windowToggle: 'desktop:window:toggle',
  windowClose: 'desktop:window:close'
})

function on(channel, listener) {
  const wrapped = (_event, payload) => listener(payload)
  ipcRenderer.on(channel, wrapped)
  return () => ipcRenderer.removeListener(channel, wrapped)
}

contextBridge.exposeInMainWorld('miniAgent', {
  pty: {
    spawn: payload => ipcRenderer.invoke(CHANNELS.ptySpawn, payload),
    write: (id, data) => ipcRenderer.invoke(CHANNELS.ptyWrite, { id, data }),
    resize: (id, cols, rows) => ipcRenderer.invoke(CHANNELS.ptyResize, { id, cols, rows }),
    kill: id => ipcRenderer.invoke(CHANNELS.ptyKill, { id }),
    onData: listener => on(CHANNELS.ptyData, listener),
    onExit: listener => on(CHANNELS.ptyExit, listener)
  },
  agent: {
    start: payload => ipcRenderer.invoke(CHANNELS.agentStart, payload),
    prompt: (message, session, images = []) => ipcRenderer.invoke(CHANNELS.agentPrompt, { message, session, images }),
    cancel: session => ipcRenderer.invoke(CHANNELS.agentCancel, { session }),
    respond: (requestId, allow, feedback = '', session) => ipcRenderer.invoke(CHANNELS.agentRespond, { requestId, allow, feedback, session }),
    compact: (focus, session) => ipcRenderer.invoke(CHANNELS.agentCompact, { focus, session }),
    goal: (command, session) => ipcRenderer.invoke(CHANNELS.agentGoal, { command, session }),
    setPermission: (mode, session) => ipcRenderer.invoke(CHANNELS.agentPermissionSet, { mode, session }),
    setModel: (value, session) => ipcRenderer.invoke(CHANNELS.agentModelSet, { value, session }),
    newSession: permission => ipcRenderer.invoke(CHANNELS.agentSessionNew, { permission }),
    loadSession: (session, permission) => ipcRenderer.invoke(CHANNELS.agentSessionLoad, { session, permission }),
    deleteSession: session => ipcRenderer.invoke(CHANNELS.agentSessionDelete, { session }),
    renameSession: (session, title) => ipcRenderer.invoke(CHANNELS.agentSessionRename, { session, title }),
    trace: session => ipcRenderer.invoke(CHANNELS.agentTrace, { session }),
    subagents: session => ipcRenderer.invoke(CHANNELS.agentSubagents, { session }),
    interruptSubagent: (session, id) => ipcRenderer.invoke(CHANNELS.agentSubagentInterrupt, { session, id }),
    onEvent: listener => on(CHANNELS.agentEvent, listener)
  },
  cli: {
    run: (command, args = []) => ipcRenderer.invoke(CHANNELS.cliRun, { command, args }),
    login: (provider, key) => ipcRenderer.invoke(CHANNELS.cliLogin, { provider, key })
  },
  app: {
    state: () => ipcRenderer.invoke(CHANNELS.appState),
    /** 更新检查只回展示状态；URL 由主进程持有，renderer 不能指定。 */
    update: force => ipcRenderer.invoke(CHANNELS.appUpdate, { force: force === true }),
    openUpdate: () => ipcRenderer.invoke(CHANNELS.appUpdateOpen),
    settings: () => ipcRenderer.invoke(CHANNELS.appSettings),
    setSettings: patch => ipcRenderer.invoke(CHANNELS.appSettingsSet, patch),
    sessions: () => ipcRenderer.invoke(CHANNELS.appSessions),
    balance: () => ipcRenderer.invoke(CHANNELS.appBalance),
    workspace: () => ipcRenderer.invoke(CHANNELS.appWorkspace),
    setModel: value => ipcRenderer.invoke(CHANNELS.appSetModel, { value }),
    trace: session => ipcRenderer.invoke(CHANNELS.appTrace, { session }),
    /** 真正退出应用；窗口 × 只收起，跑的是 `window.close`。 */
    quit: () => ipcRenderer.invoke(CHANNELS.appQuit),
    onTheme: listener => on(CHANNELS.appTheme, listener)
  },
  speech: {
    /** 插件状态只含模型目录/状态/进度；下载与加载都在主进程。 */
    state: () => ipcRenderer.invoke(CHANNELS.speechState),
    setEnabled: enabled => ipcRenderer.invoke(CHANNELS.speechSetEnabled, { enabled: enabled === true }),
    download: () => ipcRenderer.invoke(CHANNELS.speechDownload),
    reload: () => ipcRenderer.invoke(CHANNELS.speechReload),
    chooseDir: () => ipcRenderer.invoke(CHANNELS.speechChooseDir),
    onState: listener => on(CHANNELS.speechEvent, listener)
  },
  voice: {
    /** 只传 WAV base64；模型、临时文件与 PowerShell 都留在主进程。 */
    transcribe: audio => ipcRenderer.invoke(CHANNELS.voiceTranscribe, { audio })
  },
  workspace: {
    list: () => ipcRenderer.invoke(CHANNELS.appWorkspaceList),
    add: () => ipcRenderer.invoke(CHANNELS.appWorkspaceAdd),
    rename: (id, title) => ipcRenderer.invoke(CHANNELS.appWorkspaceRename, { id, title }),
    remove: id => ipcRenderer.invoke(CHANNELS.appWorkspaceRemove, { id }),
    activate: payload => ipcRenderer.invoke(CHANNELS.appWorkspaceActivate, payload),
    reveal: id => ipcRenderer.invoke(CHANNELS.appWorkspaceReveal, { id })
  },
  fs: {
    complete: query => ipcRenderer.invoke(CHANNELS.fsComplete, { query })
  },
  /** Dropped files: the sandboxed frame cannot resolve a File to a path by itself. */
  attachments: {
    pathOf: file => {
      try {
        return webUtils.getPathForFile(file)
      } catch {
        return ''
      }
    },
    accept: paths => ipcRenderer.invoke(CHANNELS.attachmentsAccept, { paths }),
    read: path => ipcRenderer.invoke(CHANNELS.attachmentsRead, { path })
  },
  /** Resource viewers: text, restricted media URL, and file-level external open. */
  viewer: {
    read: path => ipcRenderer.invoke(CHANNELS.viewerRead, { path }),
    mediaUrl: path => ipcRenderer.invoke(CHANNELS.viewerMediaUrl, { path }),
    openExternal: path => ipcRenderer.invoke(CHANNELS.viewerOpenExternal, { path })
  },
  /** Transcript copy: the sandboxed frame has no clipboard permission of its own. */
  clipboard: {
    write: text => ipcRenderer.invoke(CHANNELS.clipboardWrite, { text })
  },
  window: {
    minimize: () => ipcRenderer.invoke(CHANNELS.windowMinimize),
    toggle: () => ipcRenderer.invoke(CHANNELS.windowToggle),
    close: () => ipcRenderer.invoke(CHANNELS.windowClose)
  }
})
