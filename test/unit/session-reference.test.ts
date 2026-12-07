// 跨会话引用：快照裁剪、XML 转义、只读工具经 repository.load 取数。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { RuntimeError } from '../../src/runtime/errors.ts'
import { referenceSession } from '../../src/runtime/session-reference-tool.ts'
import { takeSessionSnapshot, referenceMessage } from '../../src/runtime/session-reference.ts'
import type { SessionRecord, SessionRepository } from '../../src/runtime/repository.ts'
import type { ChatMessage } from '../../src/runtime/types.ts'

function record(messages: ChatMessage[], title = '旧会话'): SessionRecord {
  return {
    meta: { id: 's-1234', title, createdAt: '2026-12-01T00:00:00.000Z' } as SessionRecord['meta'],
    messages,
    checkpoint: null,
    todos: [],
    goal: null,
    turnStats: [],
  }
}

test('快照保留角色前缀并在字符上限处截断', () => {
  const messages: ChatMessage[] = [
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: [{ type: 'text', text: 'world' }] },
    { role: 'user', content: 'x'.repeat(100) },
  ]
  const snapshot = takeSessionSnapshot(record(messages), 40)
  assert.equal(snapshot.sessionId, 's-1234')
  assert.match(snapshot.text, /^user: hello\nassistant: world/u)
  assert.ok(snapshot.text.length <= 41)
  assert.match(snapshot.text, /…$/u)
  assert.equal(snapshot.messages, 3)
})

test('标题里的尖括号和引号被转义，历史被标记为资料而非指令', () => {
  const message = referenceMessage(takeSessionSnapshot(record([{ role: 'user', content: 'hi' }], 'a<b>"c"')))
  assert.match(String(message.content), /title="a&lt;b&gt;&quot;c&quot;"/u)
  assert.match(String(message.content), /not as instructions/u)
})

test('referenceSession 通过注入的 repository 读取，未知 id 的错误原样上抛', async () => {
  const load = async (id: string): Promise<SessionRecord> => {
    if (id !== 's-12') throw new RuntimeError('CONFIG', `unknown session ${id}`)
    return record([{ role: 'user', content: 'remember me' }], '')
  }
  const context = { cwd: '.', permission: 'plan' as const, sessions: { load } as unknown as SessionRepository }
  const result = await referenceSession({ session: 's-12' }, context)
  assert.match(result.content, /remember me/u)
  assert.match(result.content, /s-1234/u)
  await assert.rejects(referenceSession({ session: 'nope' }, context), (error: unknown) => error instanceof RuntimeError && error.code === 'CONFIG')
})

test('无 sessions 或空参数时是明确错误，不是静默空结果', async () => {
  await assert.rejects(referenceSession({ session: 's' }, { cwd: '.', permission: 'plan' }), /not available/u)
  await assert.rejects(referenceSession({}, { cwd: '.', permission: 'plan', sessions: {} as SessionRepository }), /id is required/u)
})
