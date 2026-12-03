/**
 * 问题中转（question broker）单测：帧契约、先删表再结算、答案校验、中止与释放。
 */

import assert from 'node:assert/strict'
import { it } from 'node:test'

import { QuestionBroker, type QuestionFrame } from '../../src/question-broker.ts'
import { QuestionError, type AskUserQuestionItem } from '../../src/questions.ts'

/** 收集所有帧，并给出递增 rpcId。 */
function harness(): { broker: QuestionBroker; frames: QuestionFrame[] } {
  const frames: QuestionFrame[] = []
  let seq = 0
  const broker = new QuestionBroker({
    sessionId: 's1',
    emit: (frame) => { frames.push(frame) },
    newId: () => { seq += 1; return `rpc-${String(seq)}` },
  })
  return { broker, frames }
}

const QUESTIONS: AskUserQuestionItem[] = [{
  id: 'pkg',
  question: 'Which package manager?',
  options: [{ label: 'pnpm' }, { label: 'npm' }],
}]

it('broadcasts a requested frame with a stable rpcId and session', async () => {
  const { broker, frames } = harness()
  const pending = broker.ask({ questions: QUESTIONS })
  assert.deepEqual(frames[0], {
    type: 'question/requested', sessionId: 's1', rpcId: 'rpc-1', questions: QUESTIONS,
  })
  assert.equal(broker.pendingCount, 1)
  const receipt = broker.respond('rpc-1', { ok: true, sessionId: 's1', answer: { answers: [{ id: 'pkg', selected: ['pnpm'] }] } })
  assert.deepEqual(receipt, { accepted: true })
  assert.deepEqual(await pending, { answers: [{ id: 'pkg', selected: ['pnpm'] }] })
  assert.deepEqual(frames[1], { type: 'question/resolved', sessionId: 's1', rpcId: 'rpc-1', outcome: 'answered' })
  assert.equal(broker.pendingCount, 0)
})

it('keeps the request pending when the answer batch does not match', () => {
  const { broker, frames } = harness()
  const pending = broker.ask({ questions: QUESTIONS })
  pending.catch(() => { /* settles in cleanup below */ })

  const wrongId = broker.respond('rpc-1', { ok: true, sessionId: 's1', answer: { answers: [{ id: 'other', selected: [] }] } })
  assert.deepEqual(wrongId, { accepted: false, reason: 'bad-response' })
  const wrongSession = broker.respond('rpc-1', { ok: true, sessionId: 's2', answer: { answers: [{ id: 'pkg', selected: [] }] } })
  assert.deepEqual(wrongSession, { accepted: false, reason: 'bad-response' })
  const badShape = broker.respond('rpc-1', { ok: true, sessionId: 's1', answer: { answers: 'nope' } as never })
  assert.deepEqual(badShape, { accepted: false, reason: 'bad-response' })
  assert.equal(broker.pendingCount, 1)
  assert.equal(frames.length, 1)

  // 有效答案仍可结算同一个挂起请求。
  assert.deepEqual(broker.respond('rpc-1', { ok: true, sessionId: 's1', answer: { answers: [{ id: 'pkg', selected: ['npm'] }] } }), { accepted: true })
  assert.equal(broker.pendingCount, 0)
})

it('reports not-pending for a settled or unknown rpcId', async () => {
  const { broker } = harness()
  const pending = broker.ask({ questions: QUESTIONS })
  broker.respond('rpc-1', { ok: true, sessionId: 's1', answer: { answers: [{ id: 'pkg', selected: ['pnpm'] }] } })
  await pending
  assert.deepEqual(broker.respond('rpc-1', { ok: true, sessionId: 's1', answer: { answers: [{ id: 'pkg', selected: ['pnpm'] }] } }),
    { accepted: false, reason: 'not-pending' })
  assert.deepEqual(broker.respond('rpc-9', { ok: true, sessionId: 's1', answer: { answers: [] } }),
    { accepted: false, reason: 'not-pending' })
})

it('rejects with ASK_ABORTED and broadcasts cancelled when the turn aborts', async () => {
  const { broker, frames } = harness()
  const controller = new AbortController()
  const pending = broker.ask({ questions: QUESTIONS, signal: controller.signal })
  controller.abort()
  await assert.rejects(pending, (error: unknown) => {
    assert.ok(error instanceof QuestionError)
    assert.equal(error.code, 'ASK_ABORTED')
    return true
  })
  assert.deepEqual(frames[1], { type: 'question/resolved', sessionId: 's1', rpcId: 'rpc-1', outcome: 'cancelled' })
  assert.equal(broker.pendingCount, 0)
})

it('treats the close button as ASK_CANCELLED', async () => {
  const { broker, frames } = harness()
  const pending = broker.ask({ questions: QUESTIONS })
  assert.deepEqual(broker.respond('rpc-1', { ok: false, code: 'cancelled' }), { accepted: true })
  await assert.rejects(pending, (error: unknown) => {
    assert.ok(error instanceof QuestionError)
    assert.equal(error.code, 'ASK_CANCELLED')
    return true
  })
  assert.deepEqual(frames[1], { type: 'question/resolved', sessionId: 's1', rpcId: 'rpc-1', outcome: 'cancelled' })
})

it('cancels everything on dispose so no promise dangles', async () => {
  const { broker, frames } = harness()
  const first = broker.ask({ questions: QUESTIONS })
  const second = broker.ask({ questions: [{ id: 'b', question: 'again?' }] })
  broker.cancelAll()
  assert.equal(broker.pendingCount, 0)
  for (const pending of [first, second]) {
    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof QuestionError)
      assert.equal(error.code, 'ASK_ABORTED')
      return true
    })
  }
  assert.deepEqual(frames.filter(frame => frame.type === 'question/resolved').map(frame => frame.outcome),
    ['cancelled', 'cancelled'])
})

it('rejects an already-aborted signal instead of waiting for an event that never fires', async () => {
  const { broker, frames } = harness()
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(broker.ask({ questions: QUESTIONS, signal: controller.signal }), (error: unknown) => {
    assert.ok(error instanceof QuestionError)
    assert.equal(error.code, 'ASK_ABORTED')
    return true
  })
  assert.equal(broker.pendingCount, 0)
  assert.equal(frames.length, 0, 'nothing was broadcast, so nothing needs to be withdrawn')
})

it('keeps the table coherent when the host emit callback throws', async () => {
  let throwOnce = true
  const broker = new QuestionBroker({
    sessionId: 's1',
    emit: () => {
      if (throwOnce) {
        throwOnce = false
        throw new Error('sse pipe closed')
      }
    },
    newId: () => 'rpc-1',
  })
  const pending = broker.ask({ questions: QUESTIONS })
  assert.equal(broker.pendingCount, 1, 'a broken transport must not lose the pending entry')
  assert.deepEqual(broker.respond('rpc-1', { ok: true, sessionId: 's1', answer: { answers: [{ id: 'pkg', selected: ['pnpm'] }] } }),
    { accepted: true })
  assert.deepEqual(await pending, { answers: [{ id: 'pkg', selected: ['pnpm'] }] })
  assert.equal(broker.pendingCount, 0, 'the throwing resolved frame must not leave the entry behind')
})

it('never overwrites a pending entry when the injected id generator collides', async () => {
  const frames: QuestionFrame[] = []
  const broker = new QuestionBroker({ sessionId: 's1', emit: frame => frames.push(frame), newId: () => 'same' })
  const first = broker.ask({ questions: QUESTIONS })
  const second = broker.ask({ questions: [{ id: 'b', question: 'again?' }] })
  assert.equal(broker.pendingCount, 2)
  const secondId = frames.filter(frame => frame.type === 'question/requested')[1]?.rpcId
  assert.equal(secondId, 'same-2')
  assert.deepEqual(broker.respond('same', { ok: true, sessionId: 's1', answer: { answers: [{ id: 'pkg', selected: ['pnpm'] }] } }),
    { accepted: true })
  assert.deepEqual(broker.respond('same-2', { ok: true, sessionId: 's1', answer: { answers: [{ id: 'b', selected: [] }] } }),
    { accepted: true })
  await Promise.all([first, second])
})
