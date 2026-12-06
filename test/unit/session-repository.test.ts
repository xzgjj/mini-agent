// 会话仓储：接口可换实现；JSONL 实现的错误路径沿用 RuntimeError('CONFIG')。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { RuntimeError } from '../../src/runtime/errors.ts'
import type { ChatMessage, TodoItem } from '../../src/runtime/types.ts'
import { SessionStore } from '../../src/runtime/store.ts'
import type { CompactionCheckpoint, SessionMeta, SessionRecord, SessionRepository, TurnPersistence } from '../../src/runtime/repository.ts'
import type { TurnStats } from '../../src/runtime/turn-stats.ts'

/** A second implementation, kept deliberately trivial: if this compiles and works, callers only know the port. */
class MemoryRepository implements SessionRepository {
  private readonly records = new Map<string, SessionRecord>()

  async create(input: { cwd: string; model: string }): Promise<SessionMeta> {
    const id = `mem${String(this.records.size + 1)}`
    const meta: SessionMeta = { id, createdAt: new Date(0).toISOString(), cwd: input.cwd, model: input.model, title: '' }
    this.records.set(id, { meta, messages: [], checkpoint: null, todos: [], goal: null, turnStats: [] })
    return meta
  }

  async append(id: string, messages: readonly ChatMessage[]): Promise<void> {
    this.get(id).messages.push(...messages)
  }

  async appendTurnStats(id: string, stats: TurnStats): Promise<void> {
    this.get(id).turnStats.push(stats)
  }

  async appendError(id: string, input: { turnId: string; code: string; message: string }): Promise<void> {
    this.get(id).turnStats.push({ turnId: input.turnId, turnIndex: 0, model: '', startedAt: 0, endedAt: 0, final: true, usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, steps: [] })
  }

  async appendCompaction(id: string, input: { summary: string; focus?: string; retained?: readonly ChatMessage[] }): Promise<CompactionCheckpoint> {
    const checkpoint: CompactionCheckpoint = {
      summary: input.summary,
      focus: input.focus ?? '',
      upto: this.get(id).messages.length,
      at: 'at',
      ...(input.retained === undefined ? {} : { retained: [...input.retained] }),
    }
    this.get(id).checkpoint = checkpoint
    return checkpoint
  }

  async appendTodos(id: string, items: readonly TodoItem[]): Promise<void> {
    this.get(id).todos = [...items]
  }

  async loadTodos(id: string): Promise<TodoItem[]> {
    return [...this.get(id).todos]
  }

  async appendGoal(id: string, goal: import('../../src/runtime/goal.ts').GoalState | null): Promise<void> {
    this.get(id).goal = goal
  }

  async loadGoal(id: string): Promise<import('../../src/runtime/goal.ts').GoalState | null> {
    return this.get(id).goal
  }

  async retitle(id: string, title: string): Promise<void> {
    this.get(id).meta.title = title
  }

  async load(id: string): Promise<SessionRecord> {
    return this.get(id)
  }

  async list(): Promise<SessionMeta[]> {
    return [...this.records.values()].map(record => record.meta)
  }

  async remove(id: string): Promise<void> {
    this.records.delete(id)
  }

  private get(id: string): SessionRecord {
    const record = this.records.get(id)
    if (record === undefined) throw new RuntimeError('CONFIG', `no session ${id}`)
    return record
  }
}

/** A store and a repository written by two different implementations agree on the surface. */
function assertPortShape(repository: SessionRepository): void {
  const writes: TurnPersistence = repository
  assert.equal(typeof writes.append, 'function')
  assert.equal(typeof writes.appendTurnStats, 'function')
  assert.equal(typeof writes.appendError, 'function')
  assert.equal(typeof writes.appendTodos, 'function')
  assert.equal(typeof repository.appendCompaction, 'function')
}

test('两种实现都满足 SessionRepository，回合持久化只需要 TurnPersistence', async () => {
  const memory = new MemoryRepository()
  assertPortShape(memory)
  const meta = await memory.create({ cwd: '/tmp', model: 'm' })
  await memory.append(meta.id, [{ role: 'user', content: 'hi' }])
  const record = await memory.load(meta.id)
  assert.equal(record.messages.length, 1)
  assert.equal((await memory.list()).length, 1)
  await memory.remove(meta.id)
  assert.deepEqual(await memory.list(), [])

  const root = await mkdtemp(join(tmpdir(), 'dsh-min-repo-'))
  const store: SessionRepository = new SessionStore(root)
  try {
    assertPortShape(store)
    const created = await store.create({ cwd: root, model: 'm' })
    assert.match(created.id, /^[a-f0-9]{8}$/u)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('空摘要压缩被拒（错误路径统一走 RuntimeError CONFIG）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-min-repo-'))
  const store = new SessionStore(root)
  try {
    const meta = await store.create({ cwd: root, model: 'm' })
    await assert.rejects(
      () => store.appendCompaction(meta.id, { summary: '   ' }),
      (error: unknown) => error instanceof RuntimeError && error.code === 'CONFIG',
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('未知 id、非法 id 与无头文件都报 CONFIG，不泄漏底层异常', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-min-repo-'))
  const store = new SessionStore(root)
  try {
    await assert.rejects(() => store.load('deadbeef'), (error: unknown) => error instanceof RuntimeError && error.code === 'CONFIG')
    await assert.rejects(() => store.remove('../../etc'), (error: unknown) => error instanceof RuntimeError && error.code === 'CONFIG')
    await writeFile(join(root, 'aaaaaaaa.jsonl'), '{"type":"message","message":{"role":"user","content":"x"}}\n', 'utf8')
    await assert.rejects(() => store.load('aaaaaaaa'), (error: unknown) => error instanceof RuntimeError && error.code === 'CONFIG')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
