import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { resumeMessages } from '../../src/tui/app.ts'
import type { ChatMessage } from '../../src/runtime/types.ts'

const system: ChatMessage = { role: 'system', content: 'current mode prompt' }

describe('TUI 会话恢复', () => {
  it('把存储的对话接在当前模式的系统提示之后', () => {
    const stored: ChatMessage[] = [
      { role: 'user', content: '读一下 README' },
      { role: 'assistant', content: '已读' },
      { role: 'tool', content: 'file body' },
    ]
    const history = resumeMessages(system, stored)
    assert.equal(history[0], system)
    assert.deepEqual(history.slice(1), stored)
  })

  it('旧系统提示被丢弃，不覆盖当前权限模式', () => {
    const stored: ChatMessage[] = [
      { role: 'system', content: 'old prompt' },
      { role: 'user', content: '继续' },
    ]
    const history = resumeMessages(system, stored)
    assert.equal(history.length, 2)
    assert.equal(history[0]?.content, 'current mode prompt')
    assert.equal(history[1]?.content, '继续')
  })

  it('空会话只保留系统提示', () => {
    assert.deepEqual(resumeMessages(system, []), [system])
  })
})
