/**
 * Sandboxed preload: expose one tiny, typed surface. No Node, no fs, no spawn.
 * Every channel name is copied from lib/contracts.mjs (kept in sync by tests).
 */
const { contextBridge, ipcRenderer } = require('electron')

const CHANNELS = Object.freeze({
  ptySpawn: 'desktop:pty:spawn',
  ptyWrite: 'desktop:pty:write',
  ptyResize: 'desktop:pty:resize',
  ptyKill: 'desktop:pty:kill',
  ptyData: 'desktop:pty:data',
  ptyExit: 'desktop:pty:exit',
  cliRun: 'desktop:cli:run',
  cliLogin: 'desktop:cli:login',
  appState: 'desktop:app:state',
  appWorkspace: 'desktop:app:workspace',
  appSettings: 'desktop:app:settings',
  appSessions: 'desktop:app:sessions',
  appSetModel: 'desktop:app:model',
  appTheme: 'desktop:app:theme',
  appTrace: 'desktop:app:trace',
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
  cli: {
    run: (command, args = []) => ipcRenderer.invoke(CHANNELS.cliRun, { command, args }),
    login: (provider, key) => ipcRenderer.invoke(CHANNELS.cliLogin, { provider, key })
  },
  app: {
    state: () => ipcRenderer.invoke(CHANNELS.appState),
    settings: () => ipcRenderer.invoke(CHANNELS.appSettings),
    sessions: () => ipcRenderer.invoke(CHANNELS.appSessions),
    workspace: () => ipcRenderer.invoke(CHANNELS.appWorkspace),
    setModel: value => ipcRenderer.invoke(CHANNELS.appSetModel, { value }),
    trace: session => ipcRenderer.invoke(CHANNELS.appTrace, { session }),
    onTheme: listener => on(CHANNELS.appTheme, listener)
  },
  window: {
    minimize: () => ipcRenderer.invoke(CHANNELS.windowMinimize),
    toggle: () => ipcRenderer.invoke(CHANNELS.windowToggle),
    close: () => ipcRenderer.invoke(CHANNELS.windowClose)
  }
})
