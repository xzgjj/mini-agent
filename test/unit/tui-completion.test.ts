// @ 文件与 / 命令补全：token 边界、替换、目录排序与工作区边界。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  applyFileToken,
  applySlashToken,
  atToken,
  fileItems,
  slashItems,
  slashToken,
} from '../../src/tui/completion.ts'

test('@ token 只识别行首/空白后的 token，引号允许空格', () => {
  assert.deepEqual(atToken('read @src/ap', 12), { start: 5, end: 12, query: 'src/ap', quoted: false })
  assert.equal(atToken('mail@x', 7), null)
  assert.deepEqual(atToken('open @"my dir/fi', 16), { start: 5, end: 16, query: 'my dir/fi', quoted: true })
})

test('/ token 只在开头且无空格时出现', () => {
  assert.deepEqual(slashToken('/mo', 3), { start: 0, end: 3, query: 'mo', quoted: false })
  assert.equal(slashToken('/model ', 7), null)
  assert.equal(slashToken('text /mo', 8), null)
})

test('slashItems 前缀过滤并按顺序返回；参数命令补空格', () => {
  assert.deepEqual(slashItems('co').map(item => item.value), ['/config', '/context', '/compact'])
  assert.equal(applySlashToken({ label: '', value: '/model' }), '/model ')
  assert.equal(applySlashToken({ label: '', value: '/help' }), '/help')
})

test('fileItems 隐藏点文件、目录优先，且拒绝逃出 cwd', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-min-complete-'))
  try {
    await mkdir(join(cwd, 'alpha'))
    await writeFile(join(cwd, 'beta.ts'), '')
    await writeFile(join(cwd, '.env'), '')
    await mkdir(join(cwd, 'src'))
    await writeFile(join(cwd, 'src', 'app.ts'), '')
    await writeFile(join(cwd, 'src', 'b.ts'), '')

    const root = await fileItems(cwd, '')
    assert.deepEqual(root.map(item => item.value), ['alpha/', 'src/', 'beta.ts'])
    const nested = await fileItems(cwd, 'src/ap')
    assert.deepEqual(nested.map(item => item.value), ['src/app.ts'])
    assert.deepEqual(await fileItems(cwd, '../'), [])
    assert.deepEqual((await fileItems(cwd, '.')).map(item => item.value), ['.env'])
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('fileItems 不跟随逃出 cwd 的目录符号链接', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-min-complete-link-'))
  const outside = await mkdtemp(join(tmpdir(), 'dsh-min-complete-out-'))
  try {
    await writeFile(join(outside, 'secret.txt'), '')
    await symlink(outside, join(cwd, 'escape'), 'junction')
    assert.deepEqual(await fileItems(cwd, 'escape/'), [])
  } finally {
    await rm(cwd, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test('applyFileToken 对含空格路径加引号，对目录保持面板打开', () => {
  const token = { start: 0, end: 4, query: 'my d', quoted: false }
  assert.deepEqual(applyFileToken(token, { label: '', value: 'my dir/', directory: true }), { text: '@"my dir/"', cursor: 10, keepOpen: true })
  assert.deepEqual(applyFileToken(token, { label: '', value: 'a.ts' }), { text: '@a.ts', cursor: 5, keepOpen: false })
})
