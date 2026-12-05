// 工具结果落盘：超预算才落盘、read/错误豁免、保存失败保留原文；本地后端生命周期。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { applySpill, DEFAULT_MAX_INLINE_TOKENS, type SpillStore } from '../../src/runtime/spill.ts'
import { LocalSpillStore, safeName, sessionDirectory } from '../../src/runtime/spill-local.ts'

const cleanups: string[] = []
after(async () => {
  await Promise.all(cleanups.map(path => rm(path, { recursive: true, force: true })))
})

test('小结果、错误结果与 read 都不落盘', async () => {
  let saves = 0
  const store: SpillStore = {
    readRoots: [],
    async saveText() { saves += 1; return { locator: 'x', bytes: 0 } },
  }
  const small = { content: 'ok', isError: false }
  assert.equal(await applySpill(small, { store, toolName: 'bash' }), small)
  const failed = { content: 'x'.repeat(100_000), isError: true }
  assert.equal(await applySpill(failed, { store, toolName: 'bash' }), failed)
  const read = { content: 'x'.repeat(100_000), isError: false }
  assert.equal(await applySpill(read, { store, toolName: 'read' }), read)
  assert.equal(saves, 0)
})

test('超预算结果落盘：通知、locator、头尾预览，正文不再全量内联', async () => {
  let saved = ''
  const store: SpillStore = {
    readRoots: ['/spill'],
    async saveText(input) {
      saved = input.content
      return { locator: '/spill/session-a/abc-bash.txt', bytes: Buffer.byteLength(input.content) }
    },
  }
  const content = `HEAD${'x'.repeat(DEFAULT_MAX_INLINE_TOKENS * 4)}TAIL`
  const out = await applySpill({ content, isError: false }, { store, toolName: 'bash', sessionId: 'abcd1234' })
  assert.equal(saved, content)
  assert.match(out.content, /\[spilled: \d+ bytes omitted; full output: \/spill\/session-a\/abc-bash\.txt\]/u)
  assert.match(out.content, /HEAD/u)
  assert.match(out.content, /TAIL/u)
  assert.match(out.content, /middle omitted/u)
  assert.ok(out.content.length < content.length)
})

test('保存失败不改写成功结果，只发告警', async () => {
  const warnings: string[] = []
  const store: SpillStore = {
    readRoots: [],
    async saveText() { throw new Error('disk full') },
  }
  const content = 'x'.repeat(DEFAULT_MAX_INLINE_TOKENS * 8)
  const out = await applySpill(
    { content, isError: false },
    { store, toolName: 'bash', onWarn: message => warnings.push(message) },
  )
  assert.deepEqual(out, { content, isError: false })
  assert.equal(warnings.length, 1)
  assert.match(warnings[0] ?? '', /disk full/u)
})

test('本地后端：会话目录稳定、文件私有命名、可读取原文', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-min-spill-'))
  cleanups.push(root)
  const store = new LocalSpillStore({ root })
  const first = await store.saveText({ content: 'hello 世界', toolName: 'bash', sessionId: 's1' })
  const second = await store.saveText({ content: 'again', toolName: 'read', sessionId: 's1' })
  assert.match(first.locator, new RegExp(`${sessionDirectory('s1')}[/\\\\][a-z0-9]{8}-bash\\.txt$`, 'u'))
  assert.match(second.locator, /-read\.txt$/u)
  assert.equal(await readFile(first.locator, 'utf8'), 'hello 世界')
  assert.equal(first.bytes, Buffer.byteLength('hello 世界'))
  assert.deepEqual(store.readRoots, [root])
  assert.notEqual(sessionDirectory('s1'), sessionDirectory('s2'))
  assert.equal(safeName('../a b'), '_a_b')
  assert.equal(safeName('...'), 'tool')
})

test('删除会话只删自己的 spill 目录', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-min-spill-remove-'))
  cleanups.push(root)
  const store = new LocalSpillStore({ root })
  const one = await store.saveText({ content: 'one', toolName: 'bash', sessionId: 's1' })
  const two = await store.saveText({ content: 'two', toolName: 'bash', sessionId: 's2' })
  await store.removeSession('s1')
  await assert.rejects(stat(one.locator), /ENOENT/u)
  assert.equal(await readFile(two.locator, 'utf8'), 'two')
})

test('过期清理：旧文件删除，新文件与空目录保留规则正确', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-min-spill-clean-'))
  cleanups.push(root)
  const store = new LocalSpillStore({ root, cleanupDays: 30 })
  const old = await store.saveText({ content: 'old', toolName: 'bash', sessionId: 'old' })
  const fresh = await store.saveText({ content: 'fresh', toolName: 'bash', sessionId: 'fresh' })
  const past = new Date(Date.now() - 31 * 24 * 60 * 60 * 1_000)
  await utimes(old.locator, past, past)
  assert.equal(await store.cleanupExpired(), 1)
  await assert.rejects(stat(old.locator), /ENOENT/u)
  assert.equal(await readFile(fresh.locator, 'utf8'), 'fresh')
})

test('cleanupDays=0 关闭清理', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-min-spill-off-'))
  cleanups.push(root)
  await mkdir(join(root, 'session-deadbeef'))
  await writeFile(join(root, 'session-deadbeef', 'x.txt'), 'x')
  const store = new LocalSpillStore({ root, cleanupDays: 0 })
  assert.equal(await store.cleanupExpired(), 0)
})
