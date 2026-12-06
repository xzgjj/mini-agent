// 回合转录的持久化边界：mark 只对同一代有效，压缩后必须失败即闭合。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { LiveTranscript } from '../../src/runtime/live-transcript.ts'
import type { ChatMessage } from '../../src/runtime/types.ts'

function user(text: string): ChatMessage {
  return { role: 'user', content: text }
}

test('mark → sliceSince 只取标记之后追加的消息', () => {
  const messages: ChatMessage[] = [{ role: 'system', content: 'sys' }]
  const transcript = new LiveTranscript(messages)
  const mark = transcript.mark()
  messages.push(user('hi'), { role: 'assistant', content: 'ok' })
  assert.deepEqual(transcript.sliceSince(mark).map(message => message.role), ['user', 'assistant'])
  assert.deepEqual(transcript.sliceSince(transcript.mark()), [])
})

test('replaceAll 原地替换：调用方持有的数组引用仍是同一份真相', () => {
  const messages: ChatMessage[] = [{ role: 'system', content: 'sys' }, user('old')]
  const transcript = new LiveTranscript(messages)
  const next: ChatMessage[] = [{ role: 'system', content: 'summary' }]
  transcript.replaceAll(next)
  assert.equal(transcript.messages, messages)
  assert.equal(messages.length, 1)
  assert.equal(messages[0]?.content, 'summary')
  assert.equal(transcript.generation, 1)
})

test('压缩后旧 mark 失效：返回空切片，不重复追加已在检查点里的内容', () => {
  const messages: ChatMessage[] = [{ role: 'system', content: 'sys' }, user('old')]
  const transcript = new LiveTranscript(messages)
  const stale = transcript.mark()
  transcript.replaceAll([{ role: 'system', content: 'summary' }])
  assert.deepEqual(transcript.sliceSince(stale), [])

  // 重新取标记后，追加仍照常可见。
  const fresh = transcript.mark()
  messages.push(user('new'))
  assert.deepEqual(transcript.sliceSince(fresh).map(message => message.content), ['new'])
})

test('空标记与空追加都是空切片，不是 undefined', () => {
  const transcript = new LiveTranscript([])
  const mark = transcript.mark()
  assert.deepEqual(transcript.sliceSince(mark), [])
  assert.deepEqual(transcript.sliceSince({ generation: transcript.generation, index: 0 }), [])
})
