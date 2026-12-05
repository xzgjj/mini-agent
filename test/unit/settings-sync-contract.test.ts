// 同步契约：白名单、机器本地键拒绝、密钥剥离、updatedAt 冲突裁决。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { RuntimeError } from '../../src/runtime/errors.ts'
import {
  SYNCABLE_KEYS,
  assertSyncableConfig,
  resolveConflict,
  stripNonSyncableConfig,
} from '../../src/settings/sync-contract.ts'

test('白名单只含可复用字段，机器本地键被剥掉', () => {
  const stripped = stripNonSyncableConfig({
    model: { provider: 'deepseek', model: 'x' },
    mcpServers: { local: {} },
    cliTools: { thing: {} },
    apiKey: 'sk-leak',
    ui: { subagent: { concurrency: 2 } },
  })
  assert.deepEqual(Object.keys(stripped), ['model', 'ui'])
  assert.deepEqual(stripped['ui'], { subagent: { concurrency: 2 } })
  assert.deepEqual(SYNCABLE_KEYS.includes('mcpServers'), false)
})

test('嵌套密钥也被剥离，数组保持形状', () => {
  const stripped = stripNonSyncableConfig({
    providers: { custom: { baseURL: 'https://x', apiKey: 'sk', models: [{ id: 'm', token: 't' }] } },
  })
  assert.deepEqual(stripped['providers'], { custom: { baseURL: 'https://x', models: [{ id: 'm' }] } })
})

test('assert 拒绝机器本地键与密钥', () => {
  assert.throws(() => assertSyncableConfig({ mcpServers: {} }), (error: unknown) => error instanceof RuntimeError && error.code === 'CONFIG')
  assert.throws(() => assertSyncableConfig({ apiKey: 'x' }), /secret|machine-local/u)
  assert.doesNotThrow(() => assertSyncableConfig({ model: {}, ui: {} }))
  assert.throws(() => assertSyncableConfig([]), /must be an object/u)
})

test('冲突：较新的 ISO 时间获胜；相等保留本地', () => {
  const local = { updatedAt: '2026-12-01T00:00:00.000Z', theme: 'dsh', apiKey: 'local' }
  const remote = { updatedAt: '2026-12-02T00:00:00.000Z', theme: 'light', apiKey: 'remote' }
  assert.equal(resolveConflict(local, remote).direction, 'remote')
  assert.deepEqual(resolveConflict(local, remote).config, { theme: 'light' })
  assert.equal(resolveConflict(remote, local).direction, 'local')
  const same = { ...local, updatedAt: remote.updatedAt }
  assert.equal(resolveConflict(same, remote).direction, 'equal')
  assert.deepEqual(resolveConflict(same, remote).config, { theme: 'dsh' })
})

test('非法时间戳是 CONFIG，而不是随机选一边', () => {
  assert.throws(() => resolveConflict({ updatedAt: 'yesterday' }, { updatedAt: '2026-12-01T00:00:00Z' }), /ISO timestamp/u)
})
