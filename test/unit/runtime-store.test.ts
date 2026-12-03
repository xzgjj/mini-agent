// 会话存储：新建/追加/按前缀读取/歧义拒绝/标题派生。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SessionStore, deriveTitle } from '../../src/runtime/store.ts'
import { RuntimeError } from '../../src/runtime/errors.ts'

let root = ''
after(async () => {
  if (root !== '') await rm(root, { recursive: true, force: true })
})

test('create → append → load 往返', async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh-min-store-'))
  const store = new SessionStore(root)
  const meta = await store.create({ cwd: root, model: 'deepseek-chat' })
  await store.append(meta.id, [
    { role: 'user', content: '第一行\n第二行' },
    { role: 'assistant', content: 'ok' },
  ])
  await store.retitle(meta.id, '标题')
  const session = await store.load(meta.id.slice(0, 5))
  assert.equal(session.meta.id, meta.id)
  assert.equal(session.meta.title, '标题')
  assert.equal(session.messages.length, 2)
  assert.equal(session.messages[0]?.content, '第一行\n第二行')
})

test('list 返回新建会话', async () => {
  const store = new SessionStore(root)
  const metas = await store.list()
  assert.ok(metas.length >= 1)
})

test('非法 id 与未知前缀都是 CONFIG 错误', async () => {
  const store = new SessionStore(root)
  await assert.rejects(store.load('../etc/passwd'), (error: unknown) => error instanceof RuntimeError && error.code === 'CONFIG')
  await assert.rejects(store.load('deadbeef'), (error: unknown) => error instanceof RuntimeError && error.code === 'CONFIG')
})

test('deriveTitle 取第一条用户消息并压缩空白', () => {
  assert.equal(deriveTitle([{ role: 'system', content: 's' }, { role: 'user', content: '  a\n b  ' }]), 'a b')
  assert.equal(deriveTitle([{ role: 'assistant', content: 'x' }]), '')
})
