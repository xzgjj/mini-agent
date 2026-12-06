// ui.subagent 七项：默认值、边界、越界 CONFIG、未知键不进入结果。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { RuntimeError } from '../../src/runtime/errors.ts'
import { DEFAULT_SUBAGENT_SETTINGS, resolveSubagentSettings } from '../../src/settings/subagent.ts'

test('缺省时给出一组可用的保守默认值', () => {
  const settings = resolveSubagentSettings(undefined)
  assert.deepEqual(settings, {
    concurrency: 2,
    model: '',
    permission: 'ask',
    toolFilter: [],
    maxBackground: 4,
    retentionDays: 7,
  })
  assert.equal(Object.isFrozen(DEFAULT_SUBAGENT_SETTINGS), true)
})

test('合法覆盖逐项生效，工具白名单复制而不是共享引用', () => {
  const filter = ['read', 'grep']
  const settings = resolveSubagentSettings({
    concurrency: 3,
    model: ' deepseek-chat ',
    permission: 'plan',
    toolFilter: filter,
    maxBackground: 2,
    retentionDays: 30,
  })
  assert.equal(settings.concurrency, 3)
  assert.equal(settings.model, 'deepseek-chat')
  assert.equal(settings.permission, 'plan')
  assert.deepEqual(settings.toolFilter, filter)
  assert.notEqual(settings.toolFilter, filter)
})

test('越界并发 / 保留天数以 CONFIG 失败，不静默夹取', () => {
  for (const patch of [{ concurrency: 0 }, { concurrency: 9 }, { retentionDays: 0 }, { maxBackground: -1 }]) {
    assert.throws(() => resolveSubagentSettings(patch), (error: unknown) => error instanceof RuntimeError && error.code === 'CONFIG')
  }
})

test('权限与白名单形状错误被拒绝；未知键忽略', () => {
  assert.throws(() => resolveSubagentSettings({ permission: 'allow' }), /permission must be/u)
  assert.throws(() => resolveSubagentSettings({ toolFilter: 'read' }), /must be a string\[\]/u)
  assert.throws(() => resolveSubagentSettings({ toolFilter: [''] }), /must be a string\[\]/u)
  assert.throws(() => resolveSubagentSettings([]), /must be an object/u)
  const settings = resolveSubagentSettings({ unknown: true, concurrency: 2, maxSteps: 1 })
  assert.equal('unknown' in settings, false)
  // 旧配置里的 maxSteps 已废弃：忽略而不是报错，避免升级后启动失败。
  assert.equal('maxSteps' in settings, false)
})
