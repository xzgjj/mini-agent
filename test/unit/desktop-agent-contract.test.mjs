// 桌面 Agent 通道参数校验单测：审批、会话、权限、模型、标题。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  CHANNELS,
  assertApproval,
  assertModelValue,
  assertPermissionMode,
  assertPrompt,
  assertSessionId,
  assertTitle,
  assertWorkspaceId
} from '../../desktop/lib/contracts.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

describe('Agent IPC 参数边界', () => {
  it('审批帧只接受短 requestId 与布尔 allow', () => {
    assert.deepEqual(assertApproval({ requestId: 'r1', allow: true }), { requestId: 'r1', allow: true, feedback: '' })
    assert.deepEqual(assertApproval({ requestId: 'r1', allow: 'yes' }), { requestId: 'r1', allow: false, feedback: '' })
    assert.throws(() => assertApproval({ requestId: '', allow: true }), /requestId/)
    assert.throws(() => assertApproval({ requestId: 'x'.repeat(81), allow: true }), /requestId/)
    assert.throws(() => assertApproval({}), /requestId/)
  })

  it('会话 id 拒绝路径与空串', () => {
    assert.equal(assertSessionId('a1b2c3d4'), 'a1b2c3d4')
    assert.throws(() => assertSessionId('../../etc'), /invalid session/)
    assert.throws(() => assertSessionId(''), /invalid session/)
  })

  it('权限模式白名单', () => {
    for (const mode of ['ask', 'acceptEdits', 'plan', 'allow']) assert.equal(assertPermissionMode(mode), mode)
    assert.throws(() => assertPermissionMode('bypass'), /invalid permission/)
    assert.throws(() => assertPermissionMode(undefined), /invalid permission/)
  })

  it('prompt 非空且有上限（1M 字符）', () => {
    assert.equal(assertPrompt('hi'), 'hi')
    assert.throws(() => assertPrompt('   '), /non-empty/)
    assert.throws(() => assertPrompt(42), /non-empty/)
    // 20 k 曾是错误上限，普通长提示词被拒；现在只拦真正超预算的输入。
    assert.equal(assertPrompt('x'.repeat(20_001)).length, 20_001)
    assert.throws(() => assertPrompt('x'.repeat(1_000_001)), /too long/)
  })

  it('模型必须是 provider/model', () => {
    assert.equal(assertModelValue('deepseek/deepseek-chat'), 'deepseek/deepseek-chat')
    assert.throws(() => assertModelValue('deepseek'), /provider\/model/)
    assert.throws(() => assertModelValue('deepseek/chat; rm'), /provider\/model/)
    assert.throws(() => assertModelValue(undefined), /provider\/model/)
  })

  it('标题裁剪且拒绝空串', () => {
    assert.equal(assertTitle('  会话  '), '会话')
    assert.throws(() => assertTitle('   '), /invalid title/)
    assert.throws(() => assertTitle('x'.repeat(81)), /invalid title/)
  })

  it('工作区 id 只接受 8 位十六进制', () => {
    assert.equal(assertWorkspaceId('a1b2c3d4'), 'a1b2c3d4')
    assert.throws(() => assertWorkspaceId('../etc'), /invalid workspace/)
    assert.throws(() => assertWorkspaceId('a1b2c3'), /invalid workspace/)
  })
})

describe('Agent 通道与 preload 同步', () => {
  it('main、preload、renderer 都声明 agent 通道', () => {
    const preload = readFileSync(resolve(ROOT, 'desktop', 'preload.cjs'), 'utf8')
    const main = readFileSync(resolve(ROOT, 'desktop', 'main.mjs'), 'utf8')
    const renderer = readFileSync(resolve(ROOT, 'desktop', 'renderer', 'app.js'), 'utf8')
    const agentChannels = Object.entries(CHANNELS).filter(([name]) => name.startsWith('agent'))
    for (const [name, channel] of agentChannels) {
      assert.ok(preload.includes(channel), `preload 缺 ${channel}`)
      assert.ok(main.includes(`CHANNELS.${name}`), `main 缺 CHANNELS.${name}`)
    }
    for (const method of ['start(', 'prompt(', 'cancel(', 'respond(', 'compact(', 'loadSession(', 'deleteSession(', 'renameSession(', 'trace(']) {
      assert.ok(renderer.includes(`agent.${method}`), `renderer 缺 agent.${method}`)
    }
  })

  it('main、preload、renderer 都声明工作区通道', () => {
    const preload = readFileSync(resolve(ROOT, 'desktop', 'preload.cjs'), 'utf8')
    const main = readFileSync(resolve(ROOT, 'desktop', 'main.mjs'), 'utf8')
    const renderer = readFileSync(resolve(ROOT, 'desktop', 'renderer', 'app.js'), 'utf8')
    const workspaceChannels = Object.entries(CHANNELS).filter(([name]) => name.startsWith('appWorkspace'))
    for (const [name, channel] of workspaceChannels) {
      assert.ok(preload.includes(channel), `preload 缺 ${channel}`)
      assert.ok(main.includes(`CHANNELS.${name}`), `main 缺 CHANNELS.${name}`)
    }
    for (const method of ['add(', 'rename(', 'remove(', 'activate(', 'reveal(', 'list(']) {
      assert.ok(renderer.includes(`workspace.${method}`), `renderer 缺 workspace.${method}`)
    }
  })
})
