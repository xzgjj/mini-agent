import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { WorkspaceRegistry, nextTitle, normalizeRegistry } from '../../desktop/lib/workspaces.mjs'
import WorkspaceState from '../../desktop/renderer/workspace-state.cjs'

async function tempRegistry() {
  const root = await mkdtemp(join(tmpdir(), 'mini-agent-workspaces-'))
  const file = join(root, 'workspaces.json')
  return { root, file, registry: new WorkspaceRegistry(file) }
}

describe('WorkspaceRegistry', () => {
  it('幂等登记同一路径，并为同名目录生成不同标题', async () => {
    const { root, file, registry } = await tempRegistry()
    const alpha = join(root, 'alpha')
    const beta = join(root, 'other', 'alpha')
    await mkdir(alpha, { recursive: true })
    await mkdir(beta, { recursive: true })

    assert.equal((await registry.ensure(alpha)).title, 'alpha')
    assert.equal((await registry.ensure(alpha)).id, (await registry.list())[0].id)
    assert.equal((await registry.list()).length, 1)
    assert.equal((await registry.ensure(beta)).title, 'alpha (2)')
    assert.equal(nextTitle(await registry.list(), 'alpha'), 'alpha (3)')
    assert.deepEqual((await new WorkspaceRegistry(file).list()).map(item => item.title), ['alpha (2)', 'alpha'])
  })

  it('改名拒绝重名，移除只删登记', async () => {
    const { root, registry } = await tempRegistry()
    const a = join(root, 'a')
    const b = join(root, 'b')
    await mkdir(a, { recursive: true })
    await mkdir(b, { recursive: true })
    const first = await registry.ensure(a)
    const second = await registry.ensure(b)
    await assert.rejects(registry.rename(second.id, first.title), /already exists/)
    await assert.equal((await registry.rename(second.id, 'beta')).title, 'beta')
    assert.equal(await registry.remove(second.id), true)
    assert.equal((await registry.list()).length, 1)
    assert.equal(await registry.remove(second.id), false)
  })

  it('损坏文件回退为空列表，不阻断启动', async () => {
    const { file } = await tempRegistry()
    await writeFile(file, '{broken', 'utf8')
    assert.deepEqual(await new WorkspaceRegistry(file).list(), [])
    assert.deepEqual(normalizeRegistry({ workspaces: [{ id: 'bad', path: 'x' }] }).workspaces, [])
  })
})

describe('WorkspaceState', () => {
  it('按 cwd 分组，空工作区保留，未登记会话归入未分组', () => {
    const workspaces = [
      { id: 'a1b2c3d4', path: 'D:\\proj\\alpha', title: 'alpha', exists: true },
      { id: 'b1b2c3d4', path: 'D:\\proj\\empty', title: 'empty', exists: true }
    ]
    const sessions = [
      { id: 's1', cwd: 'D:\\proj\\alpha', createdAt: '2026-01-01T00:00:00Z', title: 'one' },
      { id: 's2', cwd: 'D:\\legacy', createdAt: '2026-02-01T00:00:00Z', title: 'old' }
    ]
    const groups = WorkspaceState.groupSessions(sessions, workspaces, 'D:\\proj\\alpha')
    assert.deepEqual(groups.map(group => group.title), ['alpha', 'empty', '未分组'])
    assert.equal(groups[0].current, true)
    assert.equal(groups[0].sessions.length, 1)
    assert.equal(groups[1].sessions.length, 0)
    assert.equal(groups[2].sessions[0].id, 's2')
  })

  it('当前目录未登记时也显示当前未分组组', () => {
    const groups = WorkspaceState.groupSessions([], [], 'D:\\scratch')
    assert.equal(groups.length, 1)
    assert.equal(groups[0].title, '当前工作区（未登记）')
    assert.equal(groups[0].current, true)
  })

  it('重名检查忽略自身 id', () => {
    const workspaces = [{ id: 'a', title: 'alpha' }, { id: 'b', title: 'beta' }]
    assert.equal(WorkspaceState.duplicateTitle(workspaces, 'beta'), true)
    assert.equal(WorkspaceState.duplicateTitle(workspaces, 'beta', 'b'), false)
    assert.equal(WorkspaceState.duplicateTitle(workspaces, 'Alpha'), true)
  })
})
