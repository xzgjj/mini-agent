// 桌面聊天视图模型单测：事件归约、历史配对、轨迹分组。
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'

const require = createRequire(import.meta.url)
const Chat = require('../../desktop/renderer/chat-state.cjs')

describe('chat-state 事件归约', () => {
  it('goal 帧投影到目标条，提醒进入时间线，clear 后清空', () => {
    const goal = { id: 'g1', phase: 'active', objective: '完成 P30', roundsStarted: 2, maxRounds: 200, tokensUsed: 10, maxTokens: 1000, armed: true }
    let state = Chat.applyEvent(Chat.emptyState(), { type: 'goal-start', goal })
    assert.equal(state.goal.objective, '完成 P30')
    state = Chat.applyEvent(state, { type: 'goal-warning', goal: { ...goal, phase: 'blocked' }, kind: 'stalled', message: '连续 3 轮无进展' })
    assert.equal(state.goal.phase, 'blocked')
    assert.equal(state.messages.at(-1).role, 'system')
    assert.match(state.messages.at(-1).text, /连续 3 轮无进展/u)
    state = Chat.applyEvent(state, { type: 'goal-state', goal: null })
    assert.equal(state.goal, null)
  })

  it('turn-start + text-delta 聚合成一条流式消息', () => {
    let state = Chat.emptyState()
    state = Chat.applyEvent(state, { type: 'turn-start', turnId: 't1' })
    assert.equal(state.busy, true)
    assert.equal(state.messages.length, 1)
    state = Chat.applyEvent(state, { type: 'text-delta', text: '你' })
    state = Chat.applyEvent(state, { type: 'text-delta', text: '好' })
    assert.equal(state.messages[0].text, '你好')
    assert.equal(state.messages[0].streaming, true)
  })

  it('没有 turn-start 的 text-delta 也能开一条消息', () => {
    let state = Chat.emptyState()
    state = Chat.applyEvent(state, { type: 'text-delta', text: 'hi' })
    assert.equal(state.messages.length, 1)
    assert.equal(state.messages[0].text, 'hi')
  })

  it('tool-start / tool-end 按 call id 配对', () => {
    let state = Chat.applyEvent(Chat.emptyState(), { type: 'tool-start', call: { id: 'c1', name: 'read', arguments: '{"path":"a.txt"}' } })
    assert.equal(state.messages[0].status, 'running')
    state = Chat.applyEvent(state, { type: 'tool-end', call: { id: 'c1', name: 'read' }, content: 'body' })
    assert.equal(state.messages[0].status, 'done')
    assert.equal(state.messages[0].output, 'body')
  })

  it('tool-end 失败标 error 并能容忍未知 id', () => {
    let state = Chat.applyEvent(Chat.emptyState(), { type: 'tool-start', call: { id: 'c1', name: 'write' } })
    state = Chat.applyEvent(state, { type: 'tool-end', call: { id: 'c1' }, content: 'ERROR EACCES', isError: true })
    assert.equal(state.messages[0].status, 'error')
    assert.equal(Chat.applyEvent(state, { type: 'tool-end', call: { id: 'nope' } }).messages.length, 1)
  })

  it('permission-request 进入 pending，turn-end 清空', () => {
    let state = Chat.applyEvent(Chat.emptyState(), { type: 'permission-request', requestId: 'r1', tool: 'write', summary: 'x', detail: 'y' })
    assert.equal(state.pending.kind, 'tool')
    assert.equal(state.pending.requestId, 'r1')
    state = Chat.applyEvent(state, { type: 'turn-end', text: '' })
    assert.equal(state.pending, null)
  })

  it('plan-request 使用计划卡片', () => {
    const state = Chat.applyEvent(Chat.emptyState(), { type: 'plan-request', requestId: 'r2', plan: '# plan' })
    assert.equal(state.pending.kind, 'plan')
    assert.equal(state.pending.body, '# plan')
  })

  it('permission-changed 在计划审批中保留 pending', () => {
    let state = Chat.applyEvent(Chat.emptyState(), { type: 'plan-request', requestId: 'r2', plan: 'p' })
    state = Chat.applyEvent(state, { type: 'permission-changed', permission: 'acceptEdits' })
    assert.equal(state.permission, 'acceptEdits')
    assert.equal(state.pending.kind, 'plan')
  })

  it('usage / config 更新状态栏字段', () => {
    let state = Chat.applyEvent(Chat.emptyState(), { type: 'usage', usage: { totalTokens: 1234 } })
    state = Chat.applyEvent(state, { type: 'config', model: { provider: 'deepseek', model: 'chat' }, contextWindow: 1_000_000, contextWindowLimit: 1_000_000 })
    assert.equal(state.tokens, 1234)
    assert.equal(state.model, 'deepseek/chat')
    assert.equal(state.contextWindow, 1_000_000)
    assert.equal(state.contextLimit, 1_000_000)
  })

  it('config 事件带上图片能力，未知就是 unknown', () => {
    let state = Chat.applyEvent(Chat.emptyState(), { type: 'config', imageCapability: 'no' })
    assert.equal(state.imageCapability, 'no')
    state = Chat.applyEvent(state, { type: 'config', imageCapability: 'yes' })
    assert.equal(state.imageCapability, 'yes')
    assert.equal(Chat.emptyState().imageCapability, 'unknown')
  })

  it('turn-error 落系统行并清除 busy', () => {
    const state = Chat.applyEvent(Chat.emptyState(), { type: 'turn-error', code: 'AUTH', message: 'bad key' })
    assert.equal(state.busy, false)
    assert.equal(state.lastError.code, 'AUTH')
    assert.match(state.messages.at(-1).text, /AUTH/)
  })

  it('CANCELED 不再落系统行，停止只由回合卡表达', () => {
    const state = Chat.applyEvent(Chat.emptyState(), { type: 'turn-error', code: 'CANCELED', message: 'canceled' })
    assert.equal(state.busy, false)
    assert.equal(state.lastError.code, 'CANCELED')
    assert.deepEqual(state.messages, [])
  })

  it('agent-exit 留下退出记录', () => {
    const state = Chat.applyEvent(Chat.emptyState(), { type: 'agent-exit', code: 1 })
    assert.equal(state.busy, false)
    assert.match(state.messages.at(-1).text, /code 1/)
  })

  it('turn-stats 按 turnId 覆盖并按轮排序，直播快照不产生重复项', () => {
    let state = Chat.emptyState()
    state = Chat.applyEvent(state, { type: 'turn-stats', stats: { turnId: 'turn-2', turnIndex: 2, steps: [] } })
    state = Chat.applyEvent(state, { type: 'turn-stats', stats: { turnId: 'turn-1', turnIndex: 1, steps: [] } })
    state = Chat.applyEvent(state, { type: 'turn-stats', stats: { turnId: 'turn-2', turnIndex: 2, steps: [{}], final: true } })
    assert.deepEqual(state.turns.map(turn => turn.turnId), ['turn-1', 'turn-2'])
    assert.equal(state.turns[1].final, true)
    assert.equal(state.turns[1].steps.length, 1)
  })
})

describe('chat-state 历史与轨迹', () => {
  it('fromHistory 配对 toolCalls 与 tool 结果', () => {
    const rows = Chat.fromHistory([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'checking', toolCalls: [{ id: 'c1', name: 'read', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'c1', content: 'ERROR no file' }
    ])
    assert.equal(rows.length, 3)
    assert.equal(rows[0].role, 'user')
    assert.equal(rows[1].role, 'assistant')
    assert.equal(rows[2].status, 'error')
    assert.equal(rows[2].output, 'ERROR no file')
  })

  it('traceFromHistory 每轮分组并带检查点', () => {
    const trace = Chat.traceFromHistory(
      [
        { role: 'user', content: 'q1' },
        { role: 'assistant', content: 'a1', toolCalls: [{ id: 'c1', name: 'read', arguments: '{}' }] },
        { role: 'tool', toolCallId: 'c1', content: 'ok' },
        { role: 'user', content: 'q2' },
        { role: 'assistant', content: 'a2' }
      ],
      { summary: 's', upto: 2, at: 'now' }
    )
    assert.equal(trace.turns.length, 2)
    assert.equal(trace.turns[0].tools[0].output, 'ok')
    assert.equal(trace.turns[1].assistant[0], 'a2')
    assert.equal(trace.checkpoint.upto, 2)
  })

  it('formatTokens 与参数摘要', () => {
    assert.equal(Chat.formatTokens(1_200_000), '1.2M')
    assert.equal(Chat.formatTokens(12_000), '12K')
    assert.equal(Chat.formatTokens(0), '0')
    assert.equal(Chat.summarizeArguments('{"path":"a.txt"}'), 'a.txt')
    assert.equal(Chat.summarizeArguments('not json'), 'not json')
    assert.equal(Chat.pendingText(null), '')
  })
})
