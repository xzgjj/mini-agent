/**
 * 提问能力（user-questions）单测，对齐 Harness 的 `dsh-user-questions` 语义：
 * 校验顺序、闭集合错误码、答案批次形状、推荐标签解析。
 */

import assert from 'node:assert/strict'
import { it } from 'node:test'

import {
  QuestionError, QuestionService, parseRecommendedLabel, renderAnswer, validateAnswerBatch,
  type AskUserQuestionAnswer, type AskUserQuestionItem,
} from '../../src/questions.ts'

/** 一题的常用夹具。 */
const one = (): AskUserQuestionItem[] => [{ id: 'pkg', question: 'Which package manager?', options: [{ label: 'pnpm' }, { label: 'npm' }] }]

it('asks the registered provider and returns its answer', async () => {
  const service = new QuestionService()
  service.registerProvider({ ask: async () => ({ answers: [{ id: 'pkg', selected: ['pnpm'] }] }) })
  const answer = await service.ask({ questions: one() })
  assert.deepEqual(answer, { answers: [{ id: 'pkg', selected: ['pnpm'] }] })
})

it('rejects an empty batch before looking for a provider', async () => {
  const service = new QuestionService()
  await assert.rejects(service.ask({ questions: [] }), (error: unknown) => {
    assert.ok(error instanceof QuestionError)
    assert.equal(error.code, 'EMPTY_QUESTIONS')
    return true
  })
})

it('rejects an already-aborted request with ASK_ABORTED', async () => {
  const service = new QuestionService()
  service.registerProvider({ ask: async () => ({ answers: [] }) })
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(service.ask({ questions: one(), signal: controller.signal }), (error: unknown) => {
    assert.ok(error instanceof QuestionError)
    assert.equal(error.code, 'ASK_ABORTED')
    return true
  })
})

it('refuses a second provider and allows re-registering after disposal', () => {
  const service = new QuestionService()
  const dispose = service.registerProvider({ ask: async () => ({ answers: [] }) })
  assert.throws(() => service.registerProvider({ ask: async () => ({ answers: [] }) }), (error: unknown) => {
    assert.ok(error instanceof QuestionError)
    assert.equal(error.code, 'DUPLICATE_PROVIDER')
    return true
  })
  dispose()
  assert.equal(service.hasProvider, false)
  service.registerProvider({ ask: async () => ({ answers: [] }) })
  assert.equal(service.hasProvider, true)
})

it('reports NO_PROVIDER instead of degrading', async () => {
  const service = new QuestionService()
  await assert.rejects(service.ask({ questions: one() }), (error: unknown) => {
    assert.ok(error instanceof QuestionError)
    assert.equal(error.code, 'NO_PROVIDER')
    return true
  })
})

it('rejects an intent whose approve label names no option', async () => {
  const service = new QuestionService()
  service.registerProvider({ ask: async () => ({ answers: [] }) })
  const questions: AskUserQuestionItem[] = [{
    id: 'plan',
    question: 'Approve the plan?',
    detail: '# plan',
    options: [{ label: 'Approve' }, { label: 'Refuse' }],
    intent: { kind: 'plan-review', approve: 'Go' },
  }]
  await assert.rejects(service.ask({ questions }), (error: unknown) => {
    assert.ok(error instanceof QuestionError)
    assert.equal(error.code, 'BAD_INTENT')
    return true
  })
})

it('rejects a plan-review intent without the plan detail', async () => {
  const service = new QuestionService()
  service.registerProvider({ ask: async () => ({ answers: [] }) })
  const questions: AskUserQuestionItem[] = [{
    id: 'plan',
    question: 'Approve the plan?',
    options: [{ label: 'Approve' }, { label: 'Refuse' }],
    intent: { kind: 'plan-review', approve: 'Approve' },
  }]
  await assert.rejects(service.ask({ questions }), (error: unknown) => {
    assert.ok(error instanceof QuestionError)
    assert.equal(error.code, 'BAD_INTENT')
    return true
  })
})

it('accepts the documented answer shapes, including a skipped question', () => {
  const questions: AskUserQuestionItem[] = [
    { id: 'a', question: 'pick', options: [{ label: 'x' }, { label: 'y' }] },
    { id: 'b', question: 'many', options: [{ label: 'x' }, { label: 'y' }], multiSelect: true },
    { id: 'c', question: 'free' },
  ]
  assert.equal(validateAnswerBatch(questions, [
    { id: 'a', selected: ['x'] },
    { id: 'b', selected: ['x', 'y'], custom: 'plus z' },
    { id: 'c', selected: [], custom: 'typed' },
  ]), true)
  assert.equal(validateAnswerBatch(questions, [
    { id: 'a', selected: [] },
    { id: 'b', selected: [] },
    { id: 'c', selected: [] },
  ]), true)
})

it('rejects mismatched or out-of-range answers', () => {
  const questions: AskUserQuestionItem[] = [
    { id: 'a', question: 'pick', options: [{ label: 'x' }, { label: 'y' }] },
    { id: 'b', question: 'many', multiSelect: true, options: [{ label: 'x' }] },
  ]
  const cases: Array<[string, AskUserQuestionAnswer['answers']]> = [
    ['count mismatch', [{ id: 'a', selected: ['x'] }]],
    ['id mismatch', [{ id: 'z', selected: ['x'] }, { id: 'b', selected: [] }]],
    ['unknown label', [{ id: 'a', selected: ['q'] }, { id: 'b', selected: [] }]],
    ['duplicate labels', [{ id: 'a', selected: ['x', 'x'] }, { id: 'b', selected: [] }]],
    ['single-select with two labels', [{ id: 'a', selected: ['x', 'y'] }, { id: 'b', selected: [] }]],
    ['single-select mixing custom and selected', [{ id: 'a', selected: ['x'], custom: ' y' }, { id: 'b', selected: [] }]],
    ['blank custom', [{ id: 'a', selected: [], custom: '  ' }, { id: 'b', selected: [] }]],
  ]
  for (const [label, answers] of cases) {
    assert.equal(validateAnswerBatch(questions, answers), false, label)
  }
})

it('parses the documented recommendation suffix without rewriting the label', () => {
  assert.deepEqual(parseRecommendedLabel('pnpm (Recommended)'), { label: 'pnpm', recommended: true })
  assert.deepEqual(parseRecommendedLabel('就用当前对话本身（推荐）'), { label: '就用当前对话本身', recommended: true })
  assert.deepEqual(parseRecommendedLabel('npm'), { label: 'npm', recommended: false })
  assert.deepEqual(parseRecommendedLabel('npm (recommended-ish)'), { label: 'npm (recommended-ish)', recommended: false })
  // 只有后缀没有正文时不渲染空标签，回退成原文。
  assert.deepEqual(parseRecommendedLabel('(Recommended)'), { label: '(Recommended)', recommended: true })
})

it('renders the compact JSON the model sees', () => {
  const text = renderAnswer({
    answers: [
      { id: 'targets', selected: ['tests', 'docs'], custom: 'release notes' },
      { id: 'labels-only', selected: ['tests'] },
      { id: 'notes', selected: [], custom: 'ship today' },
    ],
  })
  assert.equal(text,
    '{"answers":[{"id":"targets","selected":["tests","docs"],"custom":"release notes"},'
    + '{"id":"labels-only","selected":["tests"]},{"id":"notes","selected":[],"custom":"ship today"}]}')
})

it('runs the injected caller assertion before the provider', async () => {
  const seen: string[] = []
  const service = new QuestionService({
    assertCaller: (caller) => {
      seen.push(caller.id)
      throw new QuestionError('human interaction requires the exact live calling agent', 'CALLER_NOT_LIVE')
    },
  })
  service.registerProvider({ ask: async () => ({ answers: [] }) })
  await assert.rejects(service.ask({ questions: one(), caller: { id: 'child' } }), (error: unknown) => {
    assert.ok(error instanceof QuestionError)
    assert.equal(error.code, 'CALLER_NOT_LIVE')
    return true
  })
  assert.deepEqual(seen, ['child'])
})
