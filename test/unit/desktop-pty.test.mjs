import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { PtyManager, createFakePty } from '../../desktop/lib/pty-manager.mjs'

function makeManager() {
  const calls = []
  const events = { data: [], exit: [] }
  const manager = new PtyManager({
    nodePath: 'C:\\node.exe',
    binPath: 'D:\\app\\bin\\dsh-min.mjs',
    spawn: (file, args, options) => {
      calls.push({ file, args, options })
      return createFakePty()
    },
    onData: payload => events.data.push(payload),
    onExit: payload => events.exit.push(payload)
  })
  return { manager, calls, events }
}

describe('PTY 管理器', () => {
  it('只 spawn 固定入口，并把会话与权限转成参数', async () => {
    const { manager, calls } = makeManager()
    const spawned = await manager.spawn({
      cwd: 'D:\\project',
      cols: 100,
      rows: 30,
      session: 'a1b2c3d4',
      permission: 'plan'
    })
    assert.match(spawned.id, /^pty-/)
    assert.equal(calls[0].file, 'C:\\node.exe')
    assert.deepEqual(calls[0].args, [
      'D:\\app\\bin\\dsh-min.mjs', '--cwd', 'D:\\project', '--permission', 'plan', '--session', 'a1b2c3d4'
    ])
    // winpty 只存在于 win32 预编译包；其它平台不该收到这个开关。
    assert.equal(calls[0].options.useConpty, process.platform === 'win32' ? false : undefined)
    assert.equal(calls[0].options.cwd, 'D:\\project')
  })

  it('没有显式权限时不覆盖 CLI 配置', async () => {
    const { manager, calls } = makeManager()
    await manager.spawn({ cwd: 'D:\\project', cols: 80, rows: 24 })
    assert.deepEqual(calls[0].args, ['D:\\app\\bin\\dsh-min.mjs', '--cwd', 'D:\\project'])
  })

  it('转发数据、退出、resize 与 kill', async () => {
    const { manager, events } = makeManager()
    const { id } = await manager.spawn({ cwd: 'D:\\project', cols: 80, rows: 24 })
    assert.deepEqual(manager.resize(id, 120, 40), { ok: true })
    assert.deepEqual(manager.write(id, 'ls\r'), { ok: true })
    assert.deepEqual(manager.kill(id), { ok: true })
    assert.deepEqual(manager.kill(id), { ok: true })
    assert.throws(() => manager.write(id, 'x'), /unknown terminal/)
    assert.equal(events.data.length, 0)
    assert.equal(events.exit.length, 0)
  })

  it('拒绝非法尺寸、会话 id 和超过上限的终端', async () => {
    const { manager } = makeManager()
    await assert.rejects(() => manager.spawn({ cwd: 'D:\\p', cols: 0, rows: 24 }), /range/)
    await assert.rejects(() => manager.spawn({ cwd: 'D:\\p', cols: 80, rows: 24, session: '../../x' }), /invalid session/)
    await manager.spawn({ cwd: 'D:\\p', cols: 80, rows: 24 })
    await manager.spawn({ cwd: 'D:\\p', cols: 80, rows: 24 })
    await assert.rejects(() => manager.spawn({ cwd: 'D:\\p', cols: 80, rows: 24 }), /too many/)
  })
})
