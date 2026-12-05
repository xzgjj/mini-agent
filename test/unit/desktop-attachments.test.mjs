// 主进程附件服务：真实临时文件走一遍校验与读取。
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'

import { LIMITS, acceptFiles, extensionOf, inspectFile, kindOf, readAttachmentText } from '../../desktop/lib/attachments.mjs'

let root = ''

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'mini-agent-attach-'))
  await writeFile(join(root, 'note.md'), '# 标题\n正文\n', 'utf8')
  await writeFile(join(root, 'photo.png'), Buffer.alloc(1024))
  await writeFile(join(root, 'run.exe'), Buffer.alloc(16))
  await writeFile(join(root, 'big.txt'), Buffer.alloc(LIMITS.maxTextBytes + 1))
})

after(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('类型判断', () => {
  it('扩展名大小写不敏感，无扩展名落 other', () => {
    assert.equal(extensionOf('A.PNG'), 'png')
    assert.equal(kindOf('A.PNG'), 'image')
    assert.equal(kindOf('README'), 'other')
  })
})

describe('单个文件', () => {
  it('文本与图片都能通过，并带上大小与 mime', async () => {
    const text = await inspectFile(join(root, 'note.md'))
    assert.equal(text.ok, true)
    assert.equal(text.item.kind, 'text')
    assert.equal(text.item.mime, 'text/plain')
    const image = await inspectFile(join(root, 'photo.png'))
    assert.equal(image.item.kind, 'image')
    assert.equal(image.item.mime, 'image/png')
    assert.equal(image.item.size, 1024)
  })

  it('不支持的类型、超限文本、读不到的路径各有明确原因', async () => {
    const exe = await inspectFile(join(root, 'run.exe'))
    assert.equal(exe.ok, false)
    assert.equal(exe.error.code, 'TYPE')
    const big = await inspectFile(join(root, 'big.txt'))
    assert.equal(big.ok, false)
    assert.equal(big.error.code, 'TOO_LARGE')
    const missing = await inspectFile(join(root, 'nope.md'))
    assert.equal(missing.ok, false)
    assert.equal(missing.error.code, 'MISSING')
  })

  it('文件夹不算附件', async () => {
    const folder = await inspectFile(root)
    assert.equal(folder.ok, false)
    assert.equal(folder.error.code, 'TYPE')
  })
})

describe('一批文件', () => {
  it('好文件进 accepted，坏文件进 rejected', async () => {
    const result = await acceptFiles([join(root, 'note.md'), join(root, 'run.exe'), join(root, 'photo.png')])
    assert.equal(result.ok, true)
    assert.deepEqual(result.accepted.map(item => item.name).sort(), ['note.md', 'photo.png'])
    assert.deepEqual(result.rejected.map(item => item.name), ['run.exe'])
  })

  it('超过 20 个的尾部直接拒掉', async () => {
    const paths = Array.from({ length: 21 }, () => join(root, 'note.md'))
    const result = await acceptFiles(paths)
    assert.equal(result.accepted.length, 20)
    assert.match(result.rejected[0].reason, /最多 20 个/u)
  })
})

describe('读文本', () => {
  it('文本读出原文', async () => {
    const result = await readAttachmentText(join(root, 'note.md'))
    assert.equal(result.ok, true)
    assert.match(result.text, /正文/u)
  })

  it('图片与超限文本不读内容', async () => {
    assert.equal((await readAttachmentText(join(root, 'photo.png'))).ok, false)
    assert.equal((await readAttachmentText(join(root, 'big.txt'))).error.code, 'TOO_LARGE')
  })
})
