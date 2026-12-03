import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import test from 'node:test'
import { completeFiles } from '../../desktop/lib/file-complete.mjs'

const require = createRequire(import.meta.url)
const Completion = require('../../desktop/renderer/completion.cjs')

test('@ token starts at a word boundary and supports quoted paths', () => {
  assert.deepEqual(Completion.atToken('看 @src/a', 8), { start: 2, end: 8, query: 'src/a', quoted: false })
  assert.deepEqual(Completion.atToken(' @"a b c', 8), { start: 1, end: 8, query: 'a b c', quoted: true })
  assert.equal(Completion.atToken('mail a@b', 7), null)
  assert.equal(Completion.atToken('@', 1)?.query, '')
})

test('slash token only matches a command at the start without spaces', () => {
  assert.equal(Completion.slashToken('/mo', 3)?.query, '/mo')
  assert.equal(Completion.slashToken('/model x', 8), null)
  assert.equal(Completion.slashToken('x /mo', 5), null)
  assert.deepEqual(Completion.slashItems('/mo').map(item => item.name), ['/model'])
})

test('file token application quotes spaces and keeps directories open', () => {
  const token = Completion.atToken('@src', 4)
  assert.deepEqual(Completion.applyFileToken(token, { path: 'src/a b.ts' }), {
    text: '@"src/a b.ts"',
    cursor: 13,
    keepOpen: false,
  })
  assert.deepEqual(Completion.applyFileToken(token, { path: 'src/', directory: true }), {
    text: '@src/',
    cursor: 5,
    keepOpen: true,
  })
  assert.deepEqual(Completion.applyFileToken(token, { path: 'my dir/', directory: true }), {
    text: '@"my dir/"',
    cursor: 10,
    keepOpen: true,
  })
})

test('workspace file completion lists direct children only and honors boundary', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mini-complete-'))
  try {
    await mkdir(join(root, 'src'))
    await mkdir(join(root, 'node_modules'))
    await writeFile(join(root, 'src', 'a.ts'), '')
    await writeFile(join(root, '.env'), '')
    await writeFile(join(root, 'README.md'), '')
    const all = await completeFiles(root, '')
    assert.deepEqual(all.items.map(item => item.path), ['node_modules/', 'src/', 'README.md'])
    const src = await completeFiles(root, 'src/')
    assert.deepEqual(src.items.map(item => item.path), ['src/a.ts'])
    const hidden = await completeFiles(root, '.')
    assert.deepEqual(hidden.items.map(item => item.path), ['.env'])
    assert.deepEqual((await completeFiles(root, '../')).items, [])
    assert.deepEqual((await completeFiles(root, 'C:/Windows/')).items, [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('workspace file completion refuses a symlink that escapes the root', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mini-complete-link-'))
  const outside = await mkdtemp(join(tmpdir(), 'mini-complete-out-'))
  try {
    await writeFile(join(outside, 'secret.txt'), '')
    await symlink(outside, join(root, 'escape'), 'junction')
    assert.deepEqual((await completeFiles(root, 'escape/')).items, [])
    const linkRoot = join(outside, 'linked-root')
    await symlink(root, linkRoot, 'junction')
    assert.deepEqual((await completeFiles(linkRoot, '')).items.map(item => item.path), ['escape'])
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})
