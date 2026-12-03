/**
 * `ask_user_question` 工具单测：schema 形状、答案投影、错误也进工具结果。
 *
 * 断言取值直接对齐 Harness `tool-ask-user.spec.ts`，因为这三项决定了模型看到什么。
 */

import assert from 'node:assert/strict'
import { it } from 'node:test'

import {
  ASK_USER_DESCRIPTION, ASK_USER_PARAMETERS, ASK_USER_TOOL_NAME, createAskUserTool, executeAskUser, parseAskUserArgs,
} from '../../src/ask-user.ts'
import { QuestionError, QuestionService, renderAnswer } from '../../src/questions.ts'

/** 常量夹具：一问两选项。 */
const QUESTIONS = [{ id: 'pkg', question: 'Which package manager?', options: [{ label: 'pnpm', description: 'Use pnpm workspaces.' }] }]

it('exposes the upstream tool name, description and parameter shape', () => {
  assert.equal(ASK_USER_TOOL_NAME, 'ask_user_question')
  assert.match(ASK_USER_DESCRIPTION, /Ask the user a concise question/)
  const parameters = ASK_USER_PARAMETERS as unknown as {
    type: string
    required: string[]
    properties: {
      questions: {
        type: string
        items: {
          properties: Record<string, unknown>
          required: string[]
        }
      }
    }
  }
  assert.equal(parameters.type, 'object')
  assert.deepEqual(parameters.required, ['questions'])
  assert.equal(parameters.properties.questions.type, 'array')
  assert.deepEqual(parameters.properties.questions.items.required, ['id', 'question'])
  const item = parameters.properties.questions.items.properties
  assert.deepEqual(Object.keys(item).sort(), ['detail', 'header', 'id', 'intent', 'multi_select', 'options', 'question'])
  // 协议里没有「推荐 / 预览 / 取值」字段：推荐只能靠标签后缀表达。
  for (const absent of ['value', 'recommended', 'preview']) {
    assert.equal(absent in item, false, absent)
  }
})

it('asks the provider and returns the compact JSON the model sees', async () => {
  const service = new QuestionService()
  service.registerProvider({ ask: async () => ({ answers: [{ id: 'pkg', selected: ['pnpm'] }] }) })
  const result = await executeAskUser({ questions: QUESTIONS }, { service })
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.deepEqual(result.content, [{ type: 'text', text: '{"answers":[{"id":"pkg","selected":["pnpm"]}]}' }])
  assert.deepEqual(result.value, { answers: [{ id: 'pkg', selected: ['pnpm'] }] })
})

it('projects custom answers and multi-select choices through the tool', async () => {
  const service = new QuestionService()
  service.registerProvider({
    ask: async () => ({
      answers: [
        { id: 'targets', selected: ['tests', 'docs'], custom: 'release notes' },
        { id: 'labels-only', selected: ['tests'] },
        { id: 'notes', selected: [], custom: 'ship today' },
      ],
    }),
  })
  const result = await executeAskUser({
    questions: [
      { id: 'targets', question: 'What to update?', options: [{ label: 'tests' }, { label: 'docs' }], multi_select: true },
      { id: 'labels-only', question: 'Which labels?', options: [{ label: 'tests' }, { label: 'docs' }], multi_select: true },
      { id: 'notes', question: 'Any note?' },
    ],
  }, { service })
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.deepEqual(result.value.answers, [
    { id: 'targets', selected: ['tests', 'docs'], custom: 'release notes' },
    { id: 'labels-only', selected: ['tests'] },
    { id: 'notes', selected: [], custom: 'ship today' },
  ])
})

it('returns NO_PROVIDER as a tool result instead of throwing at the boundary', async () => {
  const service = new QuestionService()
  const result = await executeAskUser({ questions: QUESTIONS }, { service })
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.equal(result.error.code, 'NO_PROVIDER')
  assert.deepEqual(result.content, [{ type: 'text', text: 'Error: no user-questions provider is registered' }])
})

it('maps an empty batch to EMPTY_QUESTIONS through the tool', async () => {
  const service = new QuestionService()
  service.registerProvider({ ask: async () => ({ answers: [] }) })
  const result = await executeAskUser({ questions: [] }, { service })
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.equal(result.error.code, 'EMPTY_QUESTIONS')
})

it('keeps a host-side crash distinguishable from a bad request', async () => {
  const service = new QuestionService()
  service.registerProvider({ ask: async () => { throw new TypeError('provider blew up') } })
  const result = await executeAskUser({ questions: QUESTIONS }, { service })
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.equal(result.error.name, 'TypeError', 'a host crash must not masquerade as QuestionError')
  assert.equal(result.error.code, 'INVALID_ARGUMENTS')
  assert.deepEqual(result.content, [{ type: 'text', text: 'Error: provider blew up' }])
})

it('passes the tool abort signal through as ASK_ABORTED', async () => {
  const service = new QuestionService()
  service.registerProvider({ ask: async () => ({ answers: [] }) })
  const controller = new AbortController()
  controller.abort()
  const result = await executeAskUser({ questions: QUESTIONS }, { service, signal: controller.signal })
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.equal(result.error.code, 'ASK_ABORTED')
  assert.match(result.content[0]?.text ?? '', /aborted before the user answered/)
})

it('keeps recommended labels verbatim instead of inventing a schema field', async () => {
  const service = new QuestionService()
  const seen: unknown[] = []
  service.registerProvider({
    ask: async (request) => {
      seen.push(request.questions)
      return { answers: [{ id: 'pkg', selected: ['pnpm (Recommended)'] }] }
    },
  })
  await executeAskUser({
    questions: [{
      id: 'pkg',
      question: 'Which package manager?',
      options: [{ label: 'pnpm (Recommended)' }, { label: 'npm' }],
    }],
  }, { service })
  assert.deepEqual(seen[0], [{
    id: 'pkg',
    question: 'Which package manager?',
    options: [{ label: 'pnpm (Recommended)' }, { label: 'npm' }],
  }])
})

it('rejects malformed arguments before reaching the provider', () => {
  const bad = [
    ['missing questions', {}],
    ['questions not array', { questions: 'x' }],
    ['missing id', { questions: [{ question: 'q' }] }],
    ['missing question', { questions: [{ id: 'a' }] }],
    ['blank option label', { questions: [{ id: 'a', question: 'q', options: [{ label: ' ' }] }] }],
    ['non-boolean multi_select', { questions: [{ id: 'a', question: 'q', multi_select: 'yes' }] }],
    ['unknown intent kind', { questions: [{ id: 'a', question: 'q', intent: { kind: 'vote', approve: 'x' } }] }],
  ] as const
  for (const [label, args] of bad) {
    assert.throws(() => parseAskUserArgs(args), (error: unknown) => {
      assert.ok(error instanceof QuestionError, label)
      assert.equal(error.code, 'INVALID_ARGUMENTS', label)
      return true
    })
  }
})

it('accepts a well-formed batch and drops empty options', () => {
  const parsed = parseAskUserArgs({
    questions: [{
      id: 'a',
      question: 'q',
      header: 'Confirm',
      options: [],
      multi_select: true,
      intent: { kind: 'plan-review', approve: 'Go' },
      detail: '# plan',
    }],
  })
  assert.deepEqual(parsed, [{
    id: 'a',
    question: 'q',
    header: 'Confirm',
    detail: '# plan',
    multiSelect: true,
    intent: { kind: 'plan-review', approve: 'Go' },
  }])
})

it('the definition renders answers and surfaces failures as QuestionError', async () => {
  const service = new QuestionService()
  service.registerProvider({ ask: async () => ({ answers: [{ id: 'pkg', selected: ['pnpm'] }] }) })
  const tool = createAskUserTool(service)
  assert.equal(tool.name, 'ask_user_question')
  assert.deepEqual(tool.output.render({}, { answers: [{ id: 'pkg', selected: ['pnpm'] }] }),
    [{ type: 'text', text: renderAnswer({ answers: [{ id: 'pkg', selected: ['pnpm'] }] }) }])
  const value = await tool.execute({ questions: QUESTIONS }, {})
  assert.deepEqual(value, { answers: [{ id: 'pkg', selected: ['pnpm'] }] })

  const withoutProvider = createAskUserTool(new QuestionService())
  await assert.rejects(withoutProvider.execute({ questions: QUESTIONS }, {}), (error: unknown) => {
    assert.ok(error instanceof QuestionError)
    assert.equal(error.code, 'NO_PROVIDER')
    assert.equal(error.message, 'no user-questions provider is registered')
    return true
  })
})
