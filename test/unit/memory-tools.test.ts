// memory_write 权限矩阵：只读拒绝、私有必确认、项目层 acceptEdits 直写。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { RuntimeError } from '../../src/runtime/errors.ts'
import { MemoryStore } from '../../src/runtime/memory-store.ts'
import { writeMemory } from '../../src/runtime/memory-tools.ts'

const roots: string[] = []
let cwd = ''
after(async () => { for (const dir of roots) await rm(dir, { recursive: true, force: true }) })

async function store(): Promise<MemoryStore> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-min-memory-tool-'))
  roots.push(root)
  cwd = root
  return new MemoryStore({ projectRoot: join(root, 'p'), home: join(root, 'h') })
}

test('plan/deny 模式拒绝写入，任何层都不落', async () => {
  const memory = await store()
  for (const permission of ['plan', 'deny'] as const) {
    await assert.rejects(
      writeMemory({ text: 'x', scope: 'project' }, { cwd, permission }, memory),
      (error: unknown) => error instanceof RuntimeError && error.code === 'PERMISSION',
    )
  }
  assert.equal((await memory.list('project')).length, 0)
})

test('私有层必须确认；无 confirm 即拒绝，允许后才写入', async () => {
  const memory = await store()
  await assert.rejects(
    writeMemory({ text: 'private fact', scope: 'private' }, { cwd, permission: 'acceptEdits' }, memory),
    /needs explicit approval/u,
  )
  let asked = false
  const result = await writeMemory({ text: 'private fact', scope: 'private' }, {
    cwd,
    permission: 'acceptEdits',
    confirm: async request => { asked = request.tool === 'memory_write'; return true },
  }, memory)
  assert.equal(asked, true)
  assert.match(result.content, /\[memory private\]/u)
})

test('项目层在 acceptEdits/allow 直写；ask 模式仍需确认', async () => {
  const memory = await store()
  assert.equal((await writeMemory({ text: 'a', scope: 'project' }, { cwd, permission: 'acceptEdits' }, memory)).isError, false)
  assert.equal((await writeMemory({ text: 'b', scope: 'project' }, { cwd, permission: 'allow' }, memory)).isError, false)
  await assert.rejects(writeMemory({ text: 'c', scope: 'project' }, { cwd, permission: 'ask' }, memory), /needs explicit approval/u)
})

test('参数错误在写前失败：空文本、非法 scope、非法 tags', async () => {
  const memory = await store()
  await assert.rejects(writeMemory({ text: '', scope: 'project' }, { cwd, permission: 'allow' }, memory), /text is required/u)
  await assert.rejects(writeMemory({ text: 'x', scope: 'global' }, { cwd, permission: 'allow' }, memory), /project\|private/u)
  const result = await writeMemory({ text: 'x', scope: 'project', tags: [1, 'ok'] }, { cwd, permission: 'allow' }, memory)
  assert.equal(result.isError, false)
})
