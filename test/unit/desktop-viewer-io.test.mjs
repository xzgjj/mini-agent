// viewer-io：realpath 钉根、二进制嗅探、尺寸上限、受限 data URL。
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'

import { readViewerText, resolveViewerFile, viewerMediaDataUrl } from '../../desktop/lib/viewer-io.mjs'

let root = ''
let outside = ''
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'mini-agent-viewer-'))
  outside = await mkdtemp(join(tmpdir(), 'mini-agent-viewer-out-'))
  await mkdir(join(root, 'docs'), { recursive: true })
  await writeFile(join(root, 'docs', 'a.md'), '# hi\n')
  await writeFile(join(root, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02]))
  await writeFile(join(root, 'img.png'), PNG)
  await writeFile(join(outside, 'secret.txt'), 'secret')
  await symlink(join(outside, 'secret.txt'), join(root, 'escape.txt')).catch(() => {})
})

after(async () => {
  await rm(root, { recursive: true, force: true })
  await rm(outside, { recursive: true, force: true })
})

describe('viewer io', () => {
  it('文本按 UTF-8 读回；二进制只标记不硬解', async () => {
    assert.deepEqual((await readViewerText(root, [root], 'docs/a.md')).text, '# hi\n')
    const binary = await readViewerText(root, [root], 'bin.dat')
    assert.equal(binary.binary, true)
    assert.equal(binary.text, '')
  })

  it('路径逃逸与符号链接逃逸都被根目录校验拒绝', async () => {
    await assert.rejects(resolveViewerFile(root, [root], '../x'), /not found|outside/)
    await assert.rejects(resolveViewerFile(root, [root], 'escape.txt'), /not found|outside allowed roots/)
  })

  it('图片只签发受限 data URL；非图片拒绝', async () => {
    const result = await viewerMediaDataUrl(root, [root], 'img.png')
    assert.match(result.url, /^data:image\/png;base64,/u)
    await assert.rejects(viewerMediaDataUrl(root, [root], 'docs/a.md'), /only serves png\/jpeg\/webp\/gif/)
  })

  it('目录不是可读资源', async () => {
    await assert.rejects(resolveViewerFile(root, [root], 'docs'), /not a file/)
  })
})
