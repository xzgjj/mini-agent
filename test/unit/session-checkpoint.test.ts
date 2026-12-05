// 会话恢复视图：检查点把摘要插回转录，客户端拿到同样的 messages 形状。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resumeFromCheckpoint } from '../../src/runtime/checkpoint.ts'
import { SessionStore } from '../../src/runtime/store.ts'
import { startMessages, type CliContext } from '../../src/cli/context.ts'
import type { ChatMessage } from '../../src/runtime/types.ts'
import { textOf } from '../../src/runtime/types.ts'

const system: ChatMessage = { role: 'system', content: 'current prompt' }

let root = ''
after(async () => {
  if (root !== '') await rm(root, { recursive: true, force: true })
})

test('无检查点：当前系统提示 + 全量转录（旧 system 丢弃）', () => {
  const stored: ChatMessage[] = [
    { role: 'system', content: 'old' },
    { role: 'user', content: 'a' },
    { role: 'assistant', content: 'b' },
  ]
  assert.deepEqual(resumeFromCheckpoint(system, stored, null), [
    system,
    { role: 'user', content: 'a' },
    { role: 'assistant', content: 'b' },
  ])
})

test('有检查点：摘要 + upto 之后的新回合', () => {
  const stored: ChatMessage[] = [
    { role: 'user', content: '要压缩的' },
    { role: 'assistant', content: '旧回答' },
    { role: 'user', content: '新问题' },
  ]
  const history = resumeFromCheckpoint(system, stored, {
    summary: '旧目标：收敛 CI',
    focus: '',
    upto: 2,
    at: '2026-12-03T00:00:00.000Z',
  })
  assert.equal(history.length, 3)
  assert.equal(history[0], system)
  assert.equal(history[1]?.role, 'user')
  assert.match(textOf(history[1]?.content), /会话摘要/)
  assert.match(textOf(history[1]?.content), /收敛 CI/)
  assert.equal(history[2]?.content, '新问题')
})

test('有 retained 尾部：摘要 + 保留尾部 + 检查点之后的新回合，旧 system 丢弃', () => {
  const stored: ChatMessage[] = [
    { role: 'user', content: '更早' },
    { role: 'assistant', content: '保留的回答' },
    { role: 'system', content: 'old' },
    { role: 'user', content: '压缩后的新回合' },
  ]
  const history = resumeFromCheckpoint(system, stored, {
    summary: 'S',
    focus: 'f',
    upto: 3,
    at: '2026-12-03T00:00:00.000Z',
    retained: [
      { role: 'assistant', content: '保留的回答' },
      { role: 'system', content: 'old' },
    ],
  })
  assert.equal(history.length, 4)
  assert.equal(history[0], system)
  assert.match(textOf(history[1]?.content), /会话摘要/u)
  assert.equal(history[2]?.content, '保留的回答')
  assert.equal(history[3]?.content, '压缩后的新回合')
})

test('upto 超出转录长度时按长度截断，不丢当前尾巴', () => {
  const stored: ChatMessage[] = [{ role: 'user', content: 'x' }]
  const history = resumeFromCheckpoint(system, stored, {
    summary: 's',
    focus: '',
    upto: 99,
    at: '2026-12-03T00:00:00.000Z',
  })
  assert.equal(history.length, 2)
  assert.match(textOf(history[1]?.content), /会话摘要/)
})

test('startMessages（print/repl/rpc 共用）自动应用检查点', async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh-min-checkpoint-'))
  const store = new SessionStore(root)
  const meta = await store.create({ cwd: root, model: 'deepseek-chat' })
  await store.append(meta.id, [
    { role: 'user', content: '旧的一轮' },
    { role: 'assistant', content: '旧回答' },
  ])
  await store.appendCompaction(meta.id, { summary: '摘要：旧的一轮' })
  await store.append(meta.id, [{ role: 'user', content: '新的一轮' }])

  const context = { system, store } as unknown as CliContext
  const started = await startMessages(context, meta.id)
  assert.equal(started.messages.length, 3)
  assert.equal(started.messages[0]?.content, 'current prompt')
  assert.match(textOf(started.messages[1]?.content), /摘要：旧的一轮/)
  assert.equal(started.messages[2]?.content, '新的一轮')
})
