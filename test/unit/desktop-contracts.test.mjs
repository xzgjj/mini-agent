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
  assertPrompt,
  assertSize,
  assertWriteData
} from '../../desktop/lib/contracts.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const preload = readFileSync(resolve(ROOT, 'desktop', 'preload.cjs'), 'utf8')

describe('桌面 IPC 契约', () => {
  it('通道名唯一且 preload 与主进程一致', () => {
    const values = Object.values(CHANNELS)
    assert.equal(new Set(values).size, values.length)
    // preload 复制了一份 CHANNELS（沙箱里不能 import），键和值都得对上。
    const used = new Set([...preload.matchAll(/CHANNELS\.([A-Za-z0-9_]+)/gu)].map(match => match[1]))
    const keys = Object.keys(CHANNELS)
    for (const key of used) assert.ok(key in CHANNELS, `preload 用了未定义的通道键 ${key}`)
    for (const key of keys) {
      assert.ok(used.has(key), `preload 缺通道 ${CHANNELS[key]}`)
      assert.ok(preload.includes(`'${CHANNELS[key]}'`), `preload 的 ${key} 与主进程不同值`)
    }
  })

  it('只允许文档化的 CLI 动词', () => {
    assertCliRun('sessions', ['list', '--json'])
    assertCliRun('sessions', ['show', 'a1b2c3d4'])
    assertCliRun('model', ['list'])
    assertCliRun('model', ['list', '--json'])
    assertCliRun('doctor', ['--json'])
    assertCliRun('balance', ['--json'])
    assert.throws(() => assertCliRun('balance', ['--json', '--provider', 'deepseek']), /not allowed/)
    assertCliRun('tools', [])
    assertCliRun('update', ['--check'])
    assert.throws(() => assertCliRun('bash', ['-c', 'whoami']), /not allowed/)
    assert.throws(() => assertCliRun('sessions', ['rm', '../../etc']), /not allowed/)
    assert.throws(() => assertCliRun('model', ['set', 'x/y; rm']), /not allowed/)
  })

  it('退出登录只删指定厂商的凭据', () => {
    assertCliRun('logout', [])
    assertCliRun('logout', ['--provider', 'deepseek'])
    assert.throws(() => assertCliRun('logout', ['--provider', 'DeepSeek']), /not allowed/)
    assert.throws(() => assertCliRun('logout', ['--provider', 'deepseek', '--key', 'sk-x']), /secrets|not allowed/)
  })

  it('模型提供商命令只接受白名单参数且校验 URL/模型', () => {
    assertCliRun('model', ['provider', 'set', '--id', 'moonshot', '--base-url', 'https://api.moonshot.cn/v1', '--model', 'kimi-k2'])
    assertCliRun('model', ['provider', 'set', '--id', 'moonshot', '--base-url', 'http://127.0.0.1:8080/v1', '--model', 'kimi-k2,kimi-k2-turbo'])
    assertCliRun('model', ['provider', 'rm', '--id', 'moonshot'])
    assert.throws(() => assertCliRun('model', ['provider', 'set', '--id', 'x', '--base-url', 'https://a.test', '--model', 'm']), /provider/)
    assert.throws(() => assertCliRun('model', ['provider', 'set', '--id', 'moonshot', '--base-url', 'ftp://a.test', '--model', 'm']), /http/)
    assert.throws(() => assertCliRun('model', ['provider', 'set', '--id', 'moonshot', '--base-url', 'https://a.test', '--model', 'a b']), /model/)
    assert.throws(() => assertCliRun('model', ['provider', 'set', '--id', 'moonshot', '--base-url', 'https://a.test', '--model', 'm', '--key', 'sk-x']), /secrets/)
    assert.throws(() => assertCliRun('model', ['provider', 'add']), /not allowed/)
  })

  it('联网命令只允许状态读取与受限写入', () => {
    assertCliRun('web', ['status', '--json'])
    assertCliRun('web', ['set', '--search-provider', 'deepseek-search-api', '--fetch-provider', 'http', '--search-max-results', '8'])
    assertCliRun('web', ['set', '--count', '10', '--base-url', 'https://api.deepseek.com/v1/tools'])
    assert.throws(() => assertCliRun('web', ['search', '--query', 'x']), /not allowed/)
    assert.throws(() => assertCliRun('web', ['set', '--search-provider', 'A;B']), /provider/)
    assert.throws(() => assertCliRun('web', ['set', '--base-url', 'javascript:alert(1)']), /http/)
    assert.throws(() => assertCliRun('web', ['set', '--search-max-results', '99999']), /integer/)
    assert.throws(() => assertCliRun('web', ['set', '--key', 'sk-x']), /secrets/)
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

  it('长附件文本能进 prompt：52k 的笔记不再被判超长', () => {
    const note = 'x'.repeat(52_098)
    assert.equal(assertPrompt(note).length, 52_098)
    assert.throws(() => assertPrompt('x'.repeat(1_000_001)), /prompt too long \(max 1000000 chars\)/)
    assert.throws(() => assertPrompt('   '), /non-empty/)
    assert.throws(() => assertPrompt(42), /string/)
  })
})
