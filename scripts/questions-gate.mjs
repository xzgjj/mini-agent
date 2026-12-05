/**
 * 提问能力的契约闸门：把「一问一答」对外的三处硬形状钉死，改坏了 CI 立刻红。
 *
 * 与 8 码 / 11 事件那套 v0.2 契约分开：问题能力有自己的一套码，互不污染。
 */

import assert from 'node:assert/strict'

import {
  ASK_USER_DESCRIPTION,
  ASK_USER_PARAMETERS,
  ASK_USER_TOOL_NAME,
  QUESTION_ERROR_CODES,
  parseRecommendedLabel,
} from '../src/legacy.ts'

assert.equal(ASK_USER_TOOL_NAME, 'ask_user_question')
assert.match(ASK_USER_DESCRIPTION, /Ask the user a concise question/)

assert.deepEqual([...QUESTION_ERROR_CODES].sort(), [
  'ASK_ABORTED', 'ASK_CANCELLED', 'BAD_INTENT', 'CALLER_NOT_LIVE', 'DUPLICATE_PROVIDER',
  'EMPTY_QUESTIONS', 'INVALID_ANSWER', 'INVALID_ARGUMENTS', 'NO_PROVIDER',
], 'question error vocabulary is a closed 9-code set')

const schema = ASK_USER_PARAMETERS
assert.equal(schema.type, 'object')
assert.deepEqual(schema.required, ['questions'])
const item = schema.properties.questions.items
assert.deepEqual(item.required, ['id', 'question'])
assert.deepEqual(Object.keys(item.properties).sort(),
  ['detail', 'header', 'id', 'intent', 'multi_select', 'options', 'question'])
for (const absent of ['value', 'recommended', 'preview']) {
  assert.equal(absent in item.properties, false, `schema must not grow a "${absent}" field`)
}

assert.deepEqual(parseRecommendedLabel('pnpm (Recommended)'), { label: 'pnpm', recommended: true })
assert.deepEqual(parseRecommendedLabel('pnpm（推荐）'), { label: 'pnpm', recommended: true })
assert.deepEqual(parseRecommendedLabel('recommended-ish'), { label: 'recommended-ish', recommended: false })

console.log('question contract: 9 error codes / ask_user_question schema pinned')
