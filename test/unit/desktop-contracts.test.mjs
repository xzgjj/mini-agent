import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  CHANNELS,
  SESSION_ID,
  assertCliRun,
  assertCompletionQuery,
  assertLoginStatus,
  assertSize,
  assertWriteData
} from '../../desktop/lib/contracts.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const preload = readFileSync(resolve(ROOT, 'desktop', 'preload.cjs'), 'utf8')

describe('桌面 IPC 契约', () => {
  it('通道名唯一且 preload 与主进程一致', () => {
    const values = Object.values(CHANNELS)
    assert.equal(new Set(values).size, values.length)
    for (const channel of values) assert.ok(preload.includes(`'${channel}'`), `preload 缺通道 ${channel}`)
  })

  it('只允许文档化的 CLI 动词', () => {
    assertCliRun('sessions', ['list', '--json'])
    assertCliRun('sessions', ['show', 'a1b2c3d4'])
    assertCliRun('model', ['list'])
    assertCliRun('doctor', ['--json'])
    assertCliRun('tools', [])
    assertCliRun('update', ['--check'])
    assert.throws(() => assertCliRun('bash', ['-c', 'whoami']), /not allowed/)
    assert.throws(() => assertCliRun('sessions', ['rm', '../../etc']), /not allowed/)
    assert.throws(() => assertCliRun('model', ['set', 'x/y; rm']), /not allowed/)
  })

  it('密钥不能走 argv', () => {
    assert.throws(() => assertCliRun('login', ['--key', 'sk-test']), /secrets/)
    assert.throws(() => assertCliRun('login', ['sk-test']), /secrets/)
  })

  it('登录状态只接受合法的 provider', () => {
    assert.deepEqual(assertLoginStatus('deepseek'), ['login', '--status', '--provider', 'deepseek'])
    assert.throws(() => assertLoginStatus('deepseek; rm'), /invalid provider/)
  })

  it('PTY 尺寸与写入有边界', () => {
    assertSize(80, 24)
    assert.throws(() => assertSize(0, 24), /range/)
    assert.throws(() => assertSize(80.5, 24), /integers/)
    assert.equal(assertWriteData('hello'), 'hello')
    assert.throws(() => assertWriteData(42), /string/)
    assert.throws(() => assertWriteData('x'.repeat(64_001)), /too large/)
  })

  it('补全查询拒绝控制字符与超长片段', () => {
    assert.equal(assertCompletionQuery('src/a'), 'src/a')
    assert.throws(() => assertCompletionQuery('a\u0000b'), /control/)
    assert.throws(() => assertCompletionQuery('x'.repeat(201)), /200/)
    assert.throws(() => assertCompletionQuery(42), /string/)
  })

  it('会话 id 只接受十六进制', () => {
    assert.ok(SESSION_ID.test('a1b2c3d4'))
    assert.ok(!SESSION_ID.test('../../x'))
  })
})
