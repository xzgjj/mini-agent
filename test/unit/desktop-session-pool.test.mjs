import test from 'node:test'
import assert from 'node:assert/strict'

import { SessionPool } from '../../desktop/lib/session-pool.mjs'

class FakeClient {
  static created = []

  constructor(cwd) {
    this.cwd = cwd
    this.running = false
    this.requested = []
    this.closed = false
    this.handlers = { event: [], exit: [] }
    this.current = null
    FakeClient.created.push(this)
  }

  onEvent(handler) {
    this.handlers.event.push(handler)
  }

  onExit(handler) {
    this.handlers.exit.push(handler)
  }

  async start({ session, permission, newSession }) {
    this.current = newSession ? `s${FakeClient.created.length}` : session
    this.running = true
    this.emit({ type: 'session', session: this.current })
    this.emit({ type: 'config', permission })
    return { session: this.current, messages: [{ role: 'user', content: 'hi' }] }
  }

  async request(method, params) {
    this.requested.push([method, params])
    return { method, params }
  }

  emit(event) {
    for (const handler of this.handlers.event) handler(event)
  }

  close() {
    this.closed = true
    this.running = false
  }
}

function makePool(factory = cwd => new FakeClient(cwd)) {
  const events = []
  const status = []
  const pool = new SessionPool({
    createClient: factory,
    onEvent: (sessionId, event) => events.push([sessionId, event]),
    onStatus: (sessionId, running) => status.push([sessionId, running])
  })
  return { pool, events, status }
}

test('open allocates a child and tags its frames with the session id', async () => {
  FakeClient.created = []
  const { pool, events } = makePool()
  const opened = await pool.open({ newSession: true, cwd: 'C:/a' })
  assert.equal(opened.session, 's1')
  assert.equal(FakeClient.created.length, 1)
  assert.deepEqual(events.map(([id, event]) => [id, event.type, event.sessionId]), [
    ['@blank', 'session', '@blank'],
    ['s1', 'config', 's1']
  ])
  pool.closeAll()
})

test('opening a live session reuses the original child', async () => {
  FakeClient.created = []
  const { pool } = makePool()
  const first = await pool.open({ newSession: true, cwd: 'C:/a' })
  const second = await pool.open({ session: first.session, cwd: 'C:/a' })
  assert.equal(second.session, first.session)
  assert.equal(FakeClient.created.length, 1)
  pool.closeAll()
})

test('a turn in one session keeps running while another session opens', async () => {
  FakeClient.created = []
  const { pool, events, status } = makePool()
  const a = await pool.open({ newSession: true, cwd: 'C:/a' })
  const clientA = FakeClient.created[0]
  clientA.emit({ type: 'turn-start' })
  assert.equal(pool.isRunning(a.session), true)
  const b = await pool.open({ newSession: true, cwd: 'C:/a' })
  assert.equal(FakeClient.created.length, 2)
  clientA.emit({ type: 'assistant-delta', text: 'back' })
  const tagged = events.filter(([, event]) => event.type === 'assistant-delta').at(-1)
  assert.equal(tagged[0], a.session)
  clientA.emit({ type: 'turn-end' })
  assert.equal(pool.isRunning(a.session), false)
  assert.deepEqual(status.at(-1), [a.session, false])
  assert.equal(pool.get(b.session).client.running, true)
  pool.closeAll()
})

test('restart refuses while the session is running and otherwise respawns', async () => {
  FakeClient.created = []
  const { pool } = makePool()
  const a = await pool.open({ newSession: true, cwd: 'C:/a' })
  FakeClient.created[0].emit({ type: 'turn-start' })
  await assert.rejects(() => pool.restart({ session: a.session, cwd: 'C:/a' }), /还在运行/)
  FakeClient.created[0].emit({ type: 'turn-end' })
  await pool.restart({ session: a.session, cwd: 'C:/a' })
  assert.equal(FakeClient.created.length, 2)
  assert.equal(FakeClient.created[0].closed, true)
  pool.closeAll()
})

test('a blank conversation is addressable until its first prompt assigns an id', async () => {
  FakeClient.created = []
  class BlankClient extends FakeClient {
    async start() {
      this.current = null
      this.running = true
      return { session: null, messages: [] }
    }
  }
  const { pool, events } = makePool(cwd => new BlankClient(cwd))
  const opened = await pool.open({ newSession: true, cwd: 'C:/a' })
  assert.equal(opened.session, null)
  assert.equal(opened.handle, '@blank')
  assert.equal(pool.get(null)?.client, FakeClient.created[0])
  const client = FakeClient.created[0]
  await pool.request(null, 'prompt', { message: 'hi' })
  assert.deepEqual(client.requested.at(-1), ['prompt', { message: 'hi' }])
  client.emit({ type: 'session', session: 's9' })
  const frame = events.find(([, event]) => event.type === 'session' && event.session === 's9')
  assert.equal(frame[0], '@blank')
  assert.equal(pool.get('s9')?.client, client)
  assert.equal(pool.get(null), undefined)
  pool.closeAll()
})

test('restart replaces an untouched blank conversation', async () => {
  FakeClient.created = []
  class BlankClient extends FakeClient {
    async start() {
      this.running = true
      return { session: null, messages: [] }
    }
  }
  const { pool } = makePool(cwd => new BlankClient(cwd))
  await pool.open({ newSession: true, cwd: 'C:/a' })
  const again = await pool.restart({ session: null, cwd: 'C:/a' })
  assert.equal(again.handle, '@blank')
  assert.equal(FakeClient.created.length, 2)
  assert.equal(FakeClient.created[0].closed, true)
  pool.closeAll()
})

test('requestAny uses a live child and close removes only its session', async () => {
  FakeClient.created = []
  const { pool } = makePool()
  const a = await pool.open({ newSession: true, cwd: 'C:/a' })
  const b = await pool.open({ newSession: true, cwd: 'C:/b' })
  await pool.requestAny('session.rename', { session: a.session, title: 'x' })
  assert.deepEqual(FakeClient.created[0].requested.at(-1), ['session.rename', { session: a.session, title: 'x' }])
  pool.close(a.session)
  assert.equal(pool.get(a.session), undefined)
  assert.equal(pool.get(b.session).client.closed, false)
  pool.closeAll()
})

test('open replays the whole initialize snapshot, not just messages', async () => {
  FakeClient.created = []
  class RichClient extends FakeClient {
    async start(input) {
      const base = await super.start(input)
      return { ...base, contextWindow: 8000, model: { provider: 'deepseek', model: 'm' }, turns: [{ turnId: 't', turnIndex: 1, steps: [] }] }
    }
  }
  const { pool } = makePool(cwd => new RichClient(cwd))
  const opened = await pool.open({ newSession: true, cwd: 'C:/a' })
  assert.equal(opened.contextWindow, 8000)
  assert.equal(opened.turns.length, 1)
  assert.equal(opened.model.model, 'm')
  const again = await pool.open({ session: opened.session, cwd: 'C:/a' })
  assert.equal(again.contextWindow, 8000, 'reopening a live session keeps the window')
  assert.deepEqual(again.turns, opened.turns)
  pool.closeAll()
})

test('requestOwned asks the session that owns the data, null when it is not open', async () => {
  FakeClient.created = []
  const { pool } = makePool()
  const a = await pool.open({ newSession: true, cwd: 'C:/a' })
  const b = await pool.open({ newSession: true, cwd: 'C:/b' })
  await pool.requestOwned(a.session, 'subagent.list', {})
  assert.deepEqual(FakeClient.created[0].requested.at(-1), ['subagent.list', {}])
  assert.equal(FakeClient.created[1].requested.length, 0, 'b 不该收到 a 的查询')
  assert.equal(pool.requestOwned('s-missing', 'subagent.list'), null)
  pool.close(a.session)
  assert.equal(pool.requestOwned(a.session, 'subagent.list'), null)
  pool.closeAll()
  assert.equal(pool.requestOwned(b.session, 'subagent.list'), null, '关闭后不再有可达子进程')
})

test('live children stay bounded: idle LRU is evicted, a running turn is kept', async () => {
  FakeClient.created = []
  const { pool } = makePool()
  pool.closeAll()
  const bounded = new SessionPool({
    createClient: cwd => new FakeClient(cwd),
    onEvent: () => {},
    maxLive: 2
  })
  const first = await bounded.open({ newSession: true, cwd: 'C:/a' })
  const second = await bounded.open({ newSession: true, cwd: 'C:/b' })
  FakeClient.created[1].emit({ type: 'turn-start' })
  const third = await bounded.open({ newSession: true, cwd: 'C:/c' })
  // 第一个空闲会话被淘汰，正在出字的第二个保留。
  assert.equal(bounded.get(first.session), undefined)
  assert.equal(bounded.get(second.session).client.running, true)
  assert.equal(bounded.get(third.session).client.running, true)
  assert.equal(bounded.ids().length, 2)
  bounded.closeAll()
})
