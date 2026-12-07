// 会话存储：新建/追加/按前缀读取/歧义拒绝/标题派生。
import { test, after, before } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SessionStore, deriveTitle } from '../../src/runtime/store.ts'
import { createGoal } from '../../src/runtime/goal.ts'
import { sessionDirectory } from '../../src/runtime/spill-local.ts'
import { RuntimeError } from '../../src/runtime/errors.ts'

let root = ''
before(async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh-min-store-'))
})
after(async () => {
  if (root !== '') await rm(root, { recursive: true, force: true })
})

test('create → append → load 往返', async () => {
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

test('turn-error 行：失败回合留痕，重放仍只返回 message', async () => {
  const store = new SessionStore(root)
  const meta = await store.create({ cwd: root, model: 'deepseek-chat' })
  await store.append(meta.id, [
    { role: 'user', content: '成都今天的天气' },
    { role: 'assistant', content: null, toolCalls: [{ id: 'c1', name: 'web_search', arguments: '{}' }] },
    { role: 'tool', content: 'ERROR INTERNAL: boom', toolCallId: 'c1' },
  ])
  await store.appendError(meta.id, { turnId: 'turn-1', code: 'INTERNAL', message: 'boom' })
  const session = await store.load(meta.id)
  assert.equal(session.messages.length, 3)
  assert.equal(session.messages[1]?.toolCalls?.[0]?.id, 'c1')
})

test('compact 行：转录仍完整保留，检查点记录摘要边界', async () => {
  const store = new SessionStore(root)
  const meta = await store.create({ cwd: root, model: 'deepseek-chat' })
  await store.append(meta.id, [
    { role: 'user', content: '第一轮' },
    { role: 'assistant', content: '回答' },
  ])
  const checkpoint = await store.appendCompaction(meta.id, { summary: '  收敛 CI  ', focus: '端口' })
  assert.equal(checkpoint.upto, 2)
  assert.equal(checkpoint.summary, '收敛 CI')
  assert.equal(checkpoint.focus, '端口')
  await store.append(meta.id, [{ role: 'user', content: '检查点之后' }])

  const session = await store.load(meta.id)
  assert.equal(session.messages.length, 3)
  assert.equal(session.messages[2]?.content, '检查点之后')
  assert.deepEqual(session.checkpoint, checkpoint)
})

test('compact 边界按 message 行计数，多次压缩取最后一次', async () => {
  const store = new SessionStore(root)
  const meta = await store.create({ cwd: root, model: 'deepseek-chat' })
  await store.append(meta.id, [{ role: 'user', content: 'a' }])
  await store.appendCompaction(meta.id, { summary: '第一次' })
  await store.append(meta.id, [{ role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }])
  const second = await store.appendCompaction(meta.id, { summary: '第二次' })
  assert.equal(second.upto, 3)
  const session = await store.load(meta.id)
  assert.equal(session.checkpoint?.summary, '第二次')
  assert.equal(session.messages.length, 3)
})

test('空摘要拒绝写检查点', async () => {
  const store = new SessionStore(root)
  const meta = await store.create({ cwd: root, model: 'deepseek-chat' })
  await assert.rejects(
    store.appendCompaction(meta.id, { summary: '   ' }),
    (error: unknown) => error instanceof RuntimeError && error.code === 'CONFIG',
  )
})

test('未压缩的会话 checkpoint 为 null', async () => {
  const store = new SessionStore(root)
  const meta = await store.create({ cwd: root, model: 'deepseek-chat' })
  const session = await store.load(meta.id)
  assert.equal(session.checkpoint, null)
})

test('list 返回新建会话', async () => {
  const store = new SessionStore(root)
  const metas = await store.list()
  assert.ok(metas.length >= 1)
})

test('list 从首条用户消息推导标题', async () => {
  const store = new SessionStore(root)
  const meta = await store.create({ cwd: root, model: 'deepseek-chat' })
  await store.append(meta.id, [{ role: 'user', content: '  写 一个 计划 ' }, { role: 'assistant', content: '好' }])
  const rows = await store.list()
  assert.equal(rows.find(row => row.id === meta.id)?.title, '写 一个 计划')
})

test('非法 id 与未知前缀都是 CONFIG 错误', async () => {
  const store = new SessionStore(root)
  await assert.rejects(store.load('../etc/passwd'), (error: unknown) => error instanceof RuntimeError && error.code === 'CONFIG')
  await assert.rejects(store.retitle('../etc/passwd', 'x'), (error: unknown) => error instanceof RuntimeError && error.code === 'CONFIG')
  await assert.rejects(store.load('deadbeef'), (error: unknown) => error instanceof RuntimeError && error.code === 'CONFIG')
})

test('deriveTitle 取第一条用户消息并压缩空白', () => {
  assert.equal(deriveTitle([{ role: 'system', content: 's' }, { role: 'user', content: '  a\n b  ' }]), 'a b')
  assert.equal(deriveTitle([{ role: 'assistant', content: 'x' }]), '')
})

test('todo 行：最后一张表覆盖旧表，load 与 loadTodos 一致', async () => {
  const store = new SessionStore(root)
  const meta = await store.create({ cwd: root, model: 'deepseek-chat' })
  await store.appendTodos(meta.id, [{ content: '旧任务', status: 'pending' }])
  await store.appendTodos(meta.id, [
    { content: '写测试', status: 'completed' },
    { content: '跑 CI', status: 'in_progress' },
  ])
  const session = await store.load(meta.id)
  assert.deepEqual(session.todos, [
    { content: '写测试', status: 'completed' },
    { content: '跑 CI', status: 'in_progress' },
  ])
  assert.deepEqual(await store.loadTodos(meta.id), session.todos)
  assert.deepEqual((await store.load(meta.id.slice(0, 5))).todos, session.todos)
})

test('goal 行：最后快照覆盖，clear 墓碑回到 null', async () => {
  const store = new SessionStore(root)
  const meta = await store.create({ cwd: root, model: 'deepseek-chat' })
  const first = createGoal({ objective: 'S1', now: 1, id: 'goal-aaaaaaaa' })
  await store.appendGoal(meta.id, first)
  assert.equal((await store.load(meta.id)).goal?.objective, 'S1')
  assert.equal((await store.loadGoal(meta.id))?.objective, 'S1')

  const second = { ...first, objective: 'S2', revision: 2, updatedAt: 2 }
  await store.appendGoal(meta.id, second)
  assert.equal((await store.load(meta.id)).goal?.objective, 'S2')

  await store.appendGoal(meta.id, null)
  assert.equal((await store.load(meta.id)).goal, null)
  assert.equal(await store.loadGoal(meta.id), null)
})

test('retained 尾部随 compact 行往返', async () => {  const store = new SessionStore(root)
  const meta = await store.create({ cwd: root, model: 'deepseek-chat' })
  await store.append(meta.id, [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }])
  const retained = [{ role: 'assistant' as const, content: 'b' }]
  const checkpoint = await store.appendCompaction(meta.id, { summary: 'S', retained })
  assert.deepEqual(checkpoint.retained, retained)
  assert.deepEqual((await store.load(meta.id)).checkpoint?.retained, retained)
})

test('remove 删除会话日志与会话 spill 目录', async () => {
  const store = new SessionStore(root)
  const meta = await store.create({ cwd: root, model: 'deepseek-chat' })
  const spillDirectory = join(root, '..', 'spill', sessionDirectory(meta.id))
  await mkdir(spillDirectory, { recursive: true })
  await writeFile(join(spillDirectory, 'out.txt'), 'x')
  await store.remove(meta.id)
  await assert.rejects(store.load(meta.id), (error: unknown) => error instanceof RuntimeError && error.code === 'CONFIG')
  await assert.rejects(readFile(join(spillDirectory, 'out.txt'), 'utf8'), /ENOENT/u)
})

test('头里的 id 被改写不会改变会话身份，写入仍落在原文件', async () => {
  const store = new SessionStore(root)
  const meta = await store.create({ cwd: root, model: 'deepseek-chat' })
  await store.append(meta.id, [{ role: 'user', content: '改写前' }])
  const file = join(root, `${meta.id}.jsonl`)
  const raw = await readFile(file, 'utf8')
  await writeFile(file, raw.replace(`"id":"${meta.id}"`, '"id":"../../escape"'), 'utf8')

  const session = await store.load(meta.id)
  assert.equal(session.meta.id, meta.id)
  await store.append(session.meta.id, [{ role: 'assistant', content: '改写后' }])

  const rows = await readFile(file, 'utf8')
  assert.match(rows, /改写后/u)
  // 旧实现的 join(root, '../../escape.jsonl') 会在这里落地；现在必须两个候选位置都没有文件。
  for (const candidate of ['escape.jsonl', join('..', '..', 'escape.jsonl')]) {
    await assert.rejects(readFile(join(root, candidate), 'utf8'), /ENOENT/u)
  }
})

test('append 只接受 8 位十六进制 id，别的直接 CONFIG', async () => {
  const store = new SessionStore(root)
  for (const id of ['../../etc/passwd', 'abcdef', `${'a'.repeat(9)}`, 'ZZZZZZZZ']) {
    await assert.rejects(store.append(id, [{ role: 'user', content: 'x' }]), (error: unknown) => error instanceof RuntimeError && error.code === 'CONFIG')
  }
})

test('list 的元数据缓存随追加与改名失效', async () => {
  const store = new SessionStore(root)
  const meta = await store.create({ cwd: root, model: 'deepseek-chat' })
  await store.append(meta.id, [{ role: 'user', content: '旧标题' }])
  assert.equal((await store.list()).find(row => row.id === meta.id)?.title, '旧标题')
  await store.retitle(meta.id, '新标题')
  assert.equal((await store.list()).find(row => row.id === meta.id)?.title, '新标题')
  await store.append(meta.id, [{ role: 'assistant', content: '追加' }])
  assert.equal((await store.list()).find(row => row.id === meta.id)?.title, '新标题')
})

test('list 的 id 取文件名，头里的 id 不参与', async () => {
  const store = new SessionStore(root)
  const meta = await store.create({ cwd: root, model: 'deepseek-chat' })
  const file = join(root, `${meta.id}.jsonl`)
  const raw = await readFile(file, 'utf8')
  await writeFile(file, raw.replace(`"id":"${meta.id}"`, '"id":"deadbeef"'), 'utf8')
  const rows = await store.list()
  assert.equal(rows.filter(row => row.id === meta.id).length, 1)
  assert.equal(rows.some(row => row.id === 'deadbeef'), false)
})

test('坏 message 行被丢弃，好行照常加载，非法 JSON 与非对象不抛', async () => {
  const store = new SessionStore(root)
  const meta = await store.create({ cwd: root, model: 'deepseek-chat' })
  await store.append(meta.id, [{ role: 'user', content: '正常一行' }])
  const file = join(root, `${meta.id}.jsonl`)
  const broken = [
    '{"type":"message","message":{"role":"wizard","content":"x"}}',
    '{"type":"message","message":"not an object"}',
    '{"type":"message","message":{"role":"assistant","content":{"nested":true}}}',
    'null',
    '{"type":"title","title":42}',
    '{"type":"message","message":{"role":"tool","content":"ok","toolCallId":"c1"}}',
  ].join('\n')
  await writeFile(file, `${await readFile(file, 'utf8')}${broken}\n`, 'utf8')

  const session = await store.load(meta.id)
  assert.deepEqual(session.messages.map(message => message.role), ['user', 'tool'])
  assert.equal(session.messages[1]?.toolCallId, 'c1')
  assert.equal(session.meta.title, '正常一行')
})