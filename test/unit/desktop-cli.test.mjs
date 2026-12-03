import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { describe, it } from 'node:test'

import { CliBridge, loginStatusArgs } from '../../desktop/lib/cli-bridge.mjs'

function fakeExec(calls) {
  return (file, args, options, callback) => {
    calls.push({ file, args, options })
    callback(null, '{"ok":true}\n', '')
  }
}

function fakeChild() {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.stdin = { end: value => { child.stdin.value = value } }
  return child
}

describe('CLI 桥', () => {
  it('用固定入口和 allowlist 参数运行，并捕获输出', async () => {
    const calls = []
    const bridge = new CliBridge({
      nodePath: 'C:\\node.exe',
      binPath: 'D:\\app\\bin\\dsh-min.mjs',
      cwd: 'D:\\project',
      execFile: fakeExec(calls)
    })
    const result = await bridge.run('sessions', ['list', '--json'])
    assert.equal(result.code, 0)
    assert.deepEqual(calls[0].args, ['D:\\app\\bin\\dsh-min.mjs', 'sessions', 'list', '--json'])
    assert.equal(calls[0].options.windowsHide, true)
  })

  it('拒绝任意命令', () => {
    const bridge = new CliBridge({ nodePath: 'node', binPath: 'bin.mjs', cwd: '.', execFile: () => {} })
    assert.throws(() => bridge.run('bash', ['-c', 'whoami']), /not allowed/)
  })

  it('登录把 key 从 stdin 送入，不进 argv', async () => {
    let captured = null
    const child = fakeChild()
    const bridge = new CliBridge({
      nodePath: 'C:\\node.exe',
      binPath: 'D:\\app\\bin\\dsh-min.mjs',
      cwd: 'D:\\project',
      spawn: (_file, args, options) => {
        captured = { args, options }
        queueMicrotask(() => {
          child.stdout.emit('data', '已写入凭据\n')
          child.emit('close', 0)
        })
        return child
      }
    })
    const result = await bridge.login('deepseek', 'sk-secret')
    assert.equal(result.code, 0)
    assert.deepEqual(captured.args, ['D:\\app\\bin\\dsh-min.mjs', 'login', '--provider', 'deepseek', '--key-stdin'])
    assert.equal(captured.args.includes('sk-secret'), false)
    assert.equal(child.stdin.value, 'sk-secret\n')
    assert.deepEqual(loginStatusArgs('deepseek'), ['login', '--status', '--provider', 'deepseek'])
  })

  it('provider 与空 key 在桥层就拒绝', () => {
    const bridge = new CliBridge({ nodePath: 'node', binPath: 'bin.mjs', cwd: '.' })
    assert.throws(() => bridge.login('bad; rm', 'x'), /invalid provider/)
    assert.throws(() => bridge.login('deepseek', '  '), /API key/)
  })
})
