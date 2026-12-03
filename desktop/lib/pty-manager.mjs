/**
 * PTY lifecycle. This module never touches Electron or IPC; the main process
 * wires its callbacks to webContents. Tests inject a fake spawner.
 */
import { assertSize, assertWriteData, SESSION_ID } from './contracts.mjs'

const MAX_SESSIONS = 2

export class PtyManager {
  #spawn
  #binPath
  #nodePath
  #env
  #nextId = 1
  #sessions = new Map()
  #onData
  #onExit

  constructor(options) {
    this.#spawn = options.spawn
    this.#binPath = options.binPath
    this.#nodePath = options.nodePath
    this.#env = options.env ?? process.env
    this.#onData = options.onData ?? (() => undefined)
    this.#onExit = options.onExit ?? (() => undefined)
  }

  /** Spawn the documented CLI entry inside a PTY. */
  async spawn(options) {
    if (this.#sessions.size >= MAX_SESSIONS) throw new TypeError('too many terminal sessions')
    assertSize(options.cols, options.rows)
    if (options.session !== undefined && !SESSION_ID.test(options.session)) throw new TypeError('invalid session id')
    const id = `pty-${String(this.#nextId)}`
    this.#nextId += 1
    const proc = await this.#spawnProc(id, options)
    this.#sessions.set(id, proc)
    proc.onData(data => this.#onData({ id, data }))
    proc.onExit(event => {
      this.#sessions.delete(id)
      this.#onExit({ id, exitCode: event.exitCode, signal: event.signal })
    })
    return { id, pid: proc.pid }
  }

  async #spawnProc(id, options) {
    const spawner = await this.#resolveSpawner()
    const args = this.#args(options)
    try {
      return spawner(this.#nodePath, args, {
        name: 'xterm-256color',
        cols: options.cols,
        rows: options.rows,
        cwd: options.cwd,
        env: this.#env,
        // The published win32 prebuild ships both agents; winpty is the stable
        // fallback when a stripped-down Electron host cannot launch ConPTY.
        useConpty: process.platform === 'win32' ? false : undefined
      })
    } catch (error) {
      throw new TypeError(`cannot start terminal ${id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  #args(options) {
    const args = [this.#binPath, '--cwd', options.cwd]
    if (options.permission !== undefined && options.permission !== '') args.push('--permission', options.permission)
    if (options.session !== undefined) args.push('--session', options.session)
    return args
  }

  async #resolveSpawner() {
    if (typeof this.#spawn === 'function') return this.#spawn
    const module = await import('node-pty')
    return module.spawn
  }

  write(id, data) {
    assertWriteData(data)
    const proc = this.#require(id)
    proc.write(data)
    return { ok: true }
  }

  resize(id, cols, rows) {
    assertSize(cols, rows)
    this.#require(id).resize(cols, rows)
    return { ok: true }
  }

  kill(id) {
    const proc = this.#sessions.get(id)
    if (proc === undefined) return { ok: true }
    this.#sessions.delete(id)
    try {
      proc.kill()
    } catch {
      // Already gone: kill is idempotent by contract.
    }
    return { ok: true }
  }

  dispose() {
    for (const id of this.#sessions.keys()) this.kill(id)
  }

  #require(id) {
    const proc = this.#sessions.get(id)
    if (proc === undefined) throw new TypeError(`unknown terminal: ${id}`)
    return proc
  }
}

/** Fake spawner for tests and smoke runs; mirrors the node-pty surface. */
export function createFakePty() {
  const listeners = { data: [], exit: [] }
  return {
    pid: 1234,
    write() {},
    resize() {},
    kill() {},
    onData(listener) {
      listeners.data.push(listener)
      return { dispose() {} }
    },
    onExit(listener) {
      listeners.exit.push(listener)
      return { dispose() {} }
    },
    emitData(data) {
      for (const listener of listeners.data) listener(data)
    },
    emitExit(exitCode = 0) {
      for (const listener of listeners.exit) listener({ exitCode, signal: 0 })
    }
  }
}
