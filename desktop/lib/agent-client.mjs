/**
 * Desktop ⇄ Agent bridge: one `dsh-min --mode rpc` child per workspace.
 *
 * The child owns runtime state (provider, tools, sessions); this class is a
 * dumb NDJSON pipe with request ids. Nothing about approval semantics lives
 * here — approvals arrive as `event` frames and are answered with a
 * `permission` request carrying the same requestId.
 */
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

import { describeExit, tailAppend } from './agent-diagnostics.mjs'

export class AgentClient {
  #child = null
  #reader = null
  #pending = new Map()
  #listeners = new Set()
  #exitListeners = new Set()
  #nextId = 1
  #closed = false
  #spawn
  #stderrTail = ''

  constructor({ nodePath, binPath, cwd, env, spawn: spawnImpl = spawn }) {
    this.nodePath = nodePath
    this.binPath = binPath
    this.cwd = cwd
    this.env = env
    this.#spawn = spawnImpl
  }

  get running() {
    return this.#child !== null && !this.#closed
  }

  /** Last stderr the child produced; empty until it says something. */
  get stderrTail() {
    return this.#stderrTail
  }

  onEvent(listener) {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  onExit(listener) {
    this.#exitListeners.add(listener)
    return () => this.#exitListeners.delete(listener)
  }

  /** Spawn and initialize; `newSession` allocates the first conversation. */
  async start({ session = null, permission = 'ask', newSession = false } = {}) {
    this.close()
    this.#closed = false
    this.#stderrTail = ''
    const child = this.#spawn(this.nodePath, [this.binPath, '--mode', 'rpc', '--cwd', this.cwd], {
      cwd: this.cwd,
      env: this.env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    })
    this.#child = child
    const reader = createInterface({ input: child.stdout, crlfDelay: Infinity })
    this.#reader = reader
    reader.on('line', line => this.#receive(line))
    child.stderr.on('data', chunk => {
      this.#stderrTail = tailAppend(this.#stderrTail, chunk)
      process.stderr.write(`[agent] ${String(chunk)}`)
    })
    child.on('exit', (code, signal) => this.#handleExit(code, signal, child))
    child.on('error', error => this.#failAll(error))
    return await this.request('initialize', {
      session,
      permission,
      newSession: session === null && newSession
    })
  }

  request(method, params = {}, timeoutMs = 0) {
    const child = this.#child
    if (child === null || this.#closed) return Promise.reject(new Error('agent is not running'))
    const id = this.#nextId++
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, timer: null }
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.#pending.delete(id)
          reject(new Error(`agent request timed out: ${method}`))
        }, timeoutMs)
      }
      this.#pending.set(id, entry)
      try {
        child.stdin.write(`${JSON.stringify({ id, method, params })}\n`)
      } catch (error) {
        this.#pending.delete(id)
        if (entry.timer !== null) clearTimeout(entry.timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  /** Approve or reject a tool/plan prompt; `feedback` only applies to plans. */
  respond(requestId, allow, feedback = '') {
    return this.request('permission', { requestId, allow, feedback })
  }

  close() {
    const child = this.#child
    this.#closed = true
    this.#child = null
    this.#reader?.close()
    this.#reader = null
    this.#failAll(new Error('agent closed'))
    if (child !== null) {
      try { child.stdin.end() } catch { /* already closed */ }
      const timer = setTimeout(() => { try { child.kill() } catch { /* gone */ } }, 1200)
      timer.unref?.()
    }
  }

  #receive(line) {
    if (line.trim() === '') return
    let frame
    try {
      frame = JSON.parse(line)
    } catch {
      process.stderr.write(`[agent] non-json stdout: ${line.slice(0, 120)}\n`)
      return
    }
    if (frame.method === 'event') {
      for (const listener of this.#listeners) {
        try { listener(frame.params) } catch (error) { process.stderr.write(`[agent] event listener failed: ${String(error)}\n`) }
      }
      return
    }
    const entry = this.#pending.get(frame.id)
    if (entry === undefined) return
    this.#pending.delete(frame.id)
    if (entry.timer !== null) clearTimeout(entry.timer)
    if (frame.error !== undefined) entry.reject(new AgentRpcError(frame.error))
    else entry.resolve(frame.result)
  }

  #handleExit(code, signal, child) {
    // A restarted client may already own a new child; late exits from the
    // replaced process must not tear down the new one or emit a stale event.
    if (this.#child !== child) return
    const intentional = this.#closed
    this.#closed = true
    this.#child = null
    // The GUI has no stderr, so the failing line travels inside the error: a
    // bare exit code sent users looking for the wrong cause.
    const failure = new Error(describeExit({ code, signal, stderr: this.#stderrTail }))
    failure.exitCode = code
    failure.stderr = this.#stderrTail
    this.#failAll(failure)
    if (intentional) return
    for (const listener of this.#exitListeners) {
      try { listener(code) } catch (error) { process.stderr.write(`[agent] exit listener failed: ${String(error)}\n`) }
    }
  }

  #failAll(error) {
    for (const entry of this.#pending.values()) {
      if (entry.timer !== null) clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.#pending.clear()
  }
}

class AgentRpcError extends Error {
  constructor(payload) {
    super(String(payload?.message ?? 'agent request failed'))
    this.name = 'AgentRpcError'
    this.code = String(payload?.code ?? 'INTERNAL')
  }
}
