// 权限策略矩阵（纯函数）：四种模式对 read/write/edit/bash 的决策与 Shift+Tab 顺序。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  PERMISSION_CYCLE,
  aliasPermission,
  decidePermission,
  isReadOnly,
  nextPermission,
  permissionDeprecation,
  permissionLabel,
} from '../../src/runtime/permissions.ts'

test('manual（ask）：读放行，写入与命令都要审批', () => {
  assert.equal(decidePermission('ask', 'read'), 'allow')
  assert.equal(decidePermission('ask', 'write'), 'ask')
  assert.equal(decidePermission('ask', 'edit'), 'ask')
  assert.equal(decidePermission('ask', 'bash'), 'ask')
})

test('acceptEdits：写入放行，shell 仍要审批', () => {
  assert.equal(decidePermission('acceptEdits', 'write'), 'allow')
  assert.equal(decidePermission('acceptEdits', 'edit'), 'allow')
  assert.equal(decidePermission('acceptEdits', 'bash'), 'ask')
})

test('plan / deny：只读，变更工具一律阻断', () => {
  for (const mode of ['plan', 'deny'] as const) {
    assert.equal(decidePermission(mode, 'read'), 'allow')
    assert.equal(decidePermission(mode, 'write'), 'block')
    assert.equal(decidePermission(mode, 'edit'), 'block')
    assert.equal(decidePermission(mode, 'bash'), 'block')
    assert.equal(isReadOnly(mode), true)
  }
})

test('allow（bypass）：全部放行', () => {
  for (const action of ['read', 'write', 'edit', 'bash'] as const) {
    assert.equal(decidePermission('allow', action), 'allow')
  }
  assert.equal(isReadOnly('allow'), false)
})

test('Shift+Tab 循环：manual → accept edits → plan → manual', () => {
  assert.deepEqual(PERMISSION_CYCLE, ['ask', 'acceptEdits', 'plan'])
  assert.equal(nextPermission('ask'), 'acceptEdits')
  assert.equal(nextPermission('acceptEdits'), 'plan')
  assert.equal(nextPermission('plan'), 'ask')
  // 非循环模式（bypass/deny）回到 manual，避免把危险模式带进循环
  assert.equal(nextPermission('allow'), 'ask')
  assert.equal(nextPermission('deny'), 'ask')
})

test('别名归一：Claude Code 拼写与 0.4 旧值都可用', () => {
  assert.equal(aliasPermission('default'), 'ask')
  assert.equal(aliasPermission('manual'), 'ask')
  assert.equal(aliasPermission('acceptEdits'), 'acceptEdits')
  assert.equal(aliasPermission('bypassPermissions'), 'allow')
  assert.equal(aliasPermission('yolo'), 'allow')
  assert.equal(aliasPermission('dontAsk'), 'deny')
  assert.equal(aliasPermission('nope'), null)
})

test('状态栏标签短且稳定', () => {
  assert.equal(permissionLabel('ask'), 'manual')
  assert.equal(permissionLabel('acceptEdits'), 'accept edits')
  assert.equal(permissionLabel('plan'), 'plan')
  assert.equal(permissionLabel('allow'), 'bypass')
})

test('deny 有弃用提示，其余模式为 null', () => {
  assert.match(permissionDeprecation('deny') ?? '', /已弃用/u)
  for (const mode of ['ask', 'acceptEdits', 'plan', 'allow'] as const) assert.equal(permissionDeprecation(mode), null)
})

test('deny 与 plan 不是别名：拒绝面相同，只读面比 plan 窄', () => {
  assert.equal(decidePermission('deny', 'write'), decidePermission('plan', 'write'))
  assert.equal(isReadOnly('deny'), true)
  assert.equal(isReadOnly('plan'), true)
})