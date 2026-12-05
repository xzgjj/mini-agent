// 长期记忆存储：双层路径、幂等去重、torn line 容错、5 条/4000 字预算。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { RuntimeError } from '../../src/runtime/errors.ts'
import { MemoryStore } from '../../src/runtime/memory-store.ts'

const roots: string[] = []
after(async () => { for (const dir of roots) await rm(dir, { recursive: true, force: true }) })

async function store(): Promise<MemoryStore> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-min-memory-'))
  roots.push(root)
  return new MemoryStore({ projectRoot: join(root, 'project'), home: join(root, 'home') })
}

test('项目层与私有层分文件，scope 随读取回填', async () => {
  const memory = await store()
  await memory.add('project', '项目只用 pnpm', ['项目'])
  await memory.add('private', '这台机器没有显卡')
  assert.match(memory.pathOf('project'), /\.dsh-min[\\/]memory[\\/]facts\.jsonl$/u)
  assert.match(memory.pathOf('private'), /home[\\/]memory[\\/]facts\.jsonl$/u)
  assert.deepEqual((await memory.list('project')).map(entry => entry.scope), ['project'])
  assert.equal((await memory.list('private'))[0]?.scope, 'private')
})

test('同层重复文本幂等：第二次返回同一条，不追加行', async () => {
  const memory = await store()
  const first = await memory.add('project', '  只在 main 开发  ')
  const second = await memory.add('project', '只在   main 开发')
  assert.equal(first.id, second.id)
  const raw = await readFile(memory.pathOf('project'), 'utf8')
  assert.equal(raw.trim().split('\n').length, 1)
})

test('私有层与项目层允许同文（不同 scope 不互相去重）', async () => {
  const memory = await store()
  await memory.add('project', 'same fact')
  await memory.add('private', 'same fact')
  assert.equal((await memory.list('project')).length, 1)
  assert.equal((await memory.list('private')).length, 1)
})

test('坏行跳过而不是整库失败；空文本与超长文本是 CONFIG', async () => {
  const memory = await store()
  await memory.add('project', 'good')
  await writeFile(memory.pathOf('project'), `${await readFile(memory.pathOf('project'), 'utf8')}{ broken\n`, 'utf8')
  assert.deepEqual((await memory.list('project')).map(entry => entry.text), ['good'])
  await assert.rejects(memory.add('project', '   '), (error: unknown) => error instanceof RuntimeError && error.code === 'CONFIG')
  await assert.rejects(memory.add('project', 'x'.repeat(501)), /1\.\.500/u)
})

test('promptEntries 最多 5 条且总字符不超 4000，新记忆优先', async () => {
  const memory = await store()
  for (let index = 0; index < 8; index += 1) await memory.add('project', `fact ${String(index)} ${'x'.repeat(60)}`)
  const picked = await memory.promptEntries()
  assert.ok(picked.length <= 5)
  assert.ok(picked.reduce((sum, entry) => sum + entry.text.length, 0) <= 4_000)
  assert.equal(picked[0]?.text.startsWith('fact 7'), true)
})
