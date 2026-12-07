/**
 * One live `dsh-min --mode rpc` child per open Session.
 *
 * The runtime owns exactly one Session per process and refuses `session.load`
 * while a prompt is running, so switching conversations cannot reuse a single
 * child without killing the turn. DSH gives every Session its own live Agent;
 * this pool is the desktop's equivalent: opening a Session lazily spawns its
 * own child, switching only changes which one the renderer renders, and turns
 * in other children keep running.
 *
 * Every forwarded frame is tagged with `sessionId` so the renderer can fold it
 * into that Session's cached view instead of dropping background progress.
 */
export class SessionPool {
  #createClient
  #onEvent
  #onStatus
  #entries = new Map()
  #opening = new Map()
  #blank = null
  #maxLive

  /**
   * @param {{
   *   createClient: (cwd: string) => import('./agent-client.mjs').AgentClient,
   *   onEvent: (sessionId: string | null, event: Record<string, unknown>) => void,
   *   onStatus?: (sessionId: string, running: boolean) => void,
   *   maxLive?: number
   * }} options
   */
  constructor(options) {
    this.#createClient = options.createClient
    this.#onEvent = options.onEvent
    this.#onStatus = options.onStatus ?? (() => {})
    this.#maxLive = Math.max(1, options.maxLive ?? 8)
  }

  /**
   * Open an existing Session, or allocate a new one when `newSession` is set.
   * Re-opening a live Session returns its original initialization snapshot.
   * @param {{session?: string | null, permission?: string, newSession?: boolean, cwd: string}} request
   * @returns {Promise<{session: string | null, messages: unknown[]}>}
   */
  async open(request) {
    const session = request.session ?? null
    if (session === null) return await this.#openBlank(request)
    return await this.#openExisting(session, request)
  }

  async #openBlank(request) {
    if (this.#blank !== null && this.#blank.client.running && this.#blank.cwd === request.cwd) {
      return snapshotOf(this.#blank)
    }
    if (this.#blank !== null && this.#blank.cwd !== request.cwd && !this.#blank.running) {
      this.#blank.client.close()
      this.#blank = null
    }
    const opening = this.#opening.get('@blank')
    if (opening !== undefined) return await opening
    const pending = this.#spawn({ ...request, session: null })
    this.#opening.set('@blank', pending)
    try {
      return await pending
    } finally {
      this.#opening.delete('@blank')
    }
  }

  async #openExisting(session, request) {
    const live = this.get(session)
    if (live !== undefined) return snapshotOf(live)
    const pending = this.#opening.get(session)
    if (pending !== undefined) return await pending
    const opening = this.#spawn({ ...request, session })
    this.#opening.set(session, opening)
    try {
      return await opening
    } finally {
      this.#opening.delete(session)
    }
  }

  /** Close and reopen one Session, applying a new permission/model baseline. */
  async restart(request) {
    const session = request.session ?? null
    if (session === null) {
      if (this.#blank !== null) {
        if (this.#blank.running) throw new Error('当前回合还在运行，先停止再应用设置')
        this.#blank.client.close()
        this.#blank = null
      }
      return await this.open(request)
    }
    const entry = this.#entries.get(session)
    if (entry !== undefined && entry.running) throw new Error('当前回合还在运行，先停止再应用设置')
    this.close(session)
    return await this.open(request)
  }

  get(session) {
    const entry = session === null ? this.#blank ?? undefined : this.#entries.get(session)
    if (entry === undefined || !entry.client.running) return undefined
    entry.lastUsed = Date.now()
    return entry
  }

  require(session) {
    const entry = this.get(session)
    if (entry === undefined) throw new Error(`session ${String(session)} is not open`)
    return entry
  }

  request(session, method, params = {}) {
    return this.require(session).client.request(method, params)
  }

  /**
   * Route a call to the child that actually owns `session`.
   *
   * Session-scoped data (subagent list, trace) belongs to one runtime; asking an
   * arbitrary live child answers for the wrong conversation. `null` means "no
   * live child", which callers render as an empty result instead of an error.
   */
  requestOwned(session, method, params = {}) {
    const entry = session === null ? this.#blank : this.#entries.get(session)
    if (entry === undefined || entry.id !== session || !entry.client.running) return null
    entry.lastUsed = Date.now()
    return entry.client.request(method, params)
  }

  /** Route a store-level call (rename/delete/trace) through any live child. */
  requestAny(method, params = {}) {
    for (const entry of this.#entries.values()) {
      if (entry.client.running) return entry.client.request(method, params)
    }
    throw new Error('no live agent; open a session first')
  }

  /** Store mutations require an idle child; pick one instead of blocking a turn. */
  requestIdle(method, params = {}) {
    for (const entry of this.#entries.values()) {
      if (entry.client.running && !entry.running) return entry.client.request(method, params)
    }
    if (this.#blank !== null && this.#blank.client.running && !this.#blank.running) {
      return this.#blank.client.request(method, params)
    }
    throw new Error('所有会话都在生成中，稍后再试')
  }

  isRunning(session) {
    if (session === null) return this.#blank?.running === true
    return this.#entries.get(session)?.running === true
  }

  ids() {
    return [...this.#entries.keys()]
  }

  close(session) {
    const entry = this.#entries.get(session)
    if (entry === undefined) return
    this.#entries.delete(session)
    entry.client.close()
  }

  closeAll() {
    for (const entry of this.#entries.values()) entry.client.close()
    this.#blank?.client.close()
    this.#blank = null
    this.#entries.clear()
    this.#opening.clear()
  }

  async #spawn(request) {
    const client = this.#createClient(request.cwd)
    const entry = {
      id: request.session ?? null,
      key: request.session ?? '@blank',
      client,
      cwd: request.cwd,
      messages: [],
      running: false,
      lastUsed: Date.now(),
      buffer: [],
      /** Full `initialize` payload; re-opening a live Session replays it. */
      init: null
    }
    client.onEvent(event => this.#event(entry, event))
    client.onExit(code => this.#exit(entry, code))
    try {
      const result = await client.start({
        session: request.session ?? null,
        permission: request.permission ?? 'ask',
        newSession: request.session === null && request.newSession === true
      })
      this.#adopt(entry, result)
      return snapshotOf(entry)
    } catch (error) {
      client.close()
      throw error
    }
  }

  #adopt(entry, result) {
    entry.init = result
    entry.messages = Array.isArray(result.messages) ? result.messages : []
    if (entry.id === null && typeof result.session === 'string') {
      entry.id = result.session
      entry.key = result.session
    }
    if (entry.id === null) {
      // A fresh conversation has no id until its first prompt; keep one blank
      // child that `prompt(null)` / `cancel(null)` can address.
      this.#blank = entry
      this.#flush(entry)
      return
    }
    this.#entries.set(entry.id, entry)
    this.#evict(entry.id)
    this.#flush(entry)
  }

  /**
   * Keep the number of live children bounded.
   *
   * Every open conversation owns a process, so a long session list would
   * otherwise hold dozens of runtimes. Idle children are closed oldest-first;
   * a running turn is never evicted, and neither is the session just opened.
   */
  #evict(keep) {
    if (this.#entries.size <= this.#maxLive) return
    const idle = [...this.#entries.values()]
      .filter(entry => entry.id !== keep && !entry.running && entry.client.running)
      .sort((left, right) => left.lastUsed - right.lastUsed)
    for (const entry of idle) {
      if (this.#entries.size <= this.#maxLive) break
      this.close(entry.id)
    }
  }

  #event(entry, event) {
    const before = entry.key
    if (event.type === 'session' && typeof event.session === 'string' && entry.id === null) {
      entry.id = event.session
      entry.key = event.session
      this.#entries.set(entry.id, entry)
      if (this.#blank === entry) this.#blank = null
    }
    if (entry.id === null) {
      entry.buffer.push(event)
      return
    }
    this.#track(entry, event)
    // The frame that reveals a new id must still reach the view that owns the
    // blank child; tagging it with the new id would look like a background session.
    this.#forward(entry, event, before)
  }

  #track(entry, event) {
    if (event.type === 'turn-start' || event.type === 'compacting') {
      entry.running = true
      this.#onStatus(entry.id, true)
    } else if (event.type === 'turn-end' || event.type === 'turn-error' || event.type === 'agent-exit') {
      entry.running = false
      this.#onStatus(entry.id, false)
    }
  }

  #forward(entry, event, taggedId = entry.key) {
    this.#onEvent(taggedId, { ...event, sessionId: taggedId })
  }

  #flush(entry) {
    const buffered = entry.buffer
    entry.buffer = []
    for (const event of buffered) {
      this.#track(entry, event)
      this.#forward(entry, event)
    }
  }

  #exit(entry, code) {
    entry.running = false
    this.#onStatus(entry.id, false)
    this.#forward(entry, { type: 'agent-exit', code })
    if (this.#blank === entry) this.#blank = null
    if (entry.id !== null && this.#entries.get(entry.id) === entry) this.#entries.delete(entry.id)
  }
}

/**
 * The whole `initialize` snapshot, not just messages: the renderer needs the
 * context window, model and persisted `turns` before the first turn arrives.
 * `session`/`handle` follow the live entry because a blank child gets its id
 * only after the first prompt.
 */
function snapshotOf(entry) {
  return {
    ...entry.init,
    session: entry.id,
    ...(entry.id === null ? { handle: entry.key } : {})
  }
}
