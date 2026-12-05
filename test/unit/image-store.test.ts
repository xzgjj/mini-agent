// 图像入库（image-store）：magic 嗅探、内容寻址去重、读回校验、错误码。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ImageStore, extensionOf, sniffImage } from '../../src/runtime/image-store.ts'
import { RuntimeError } from '../../src/runtime/errors.ts'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46])
const WEBP = Buffer.from('RIFF\u0000\u0000\u0000\u0000WEBPVP8 ', 'binary')
const GIF = Buffer.from('GIF89a\u0001\u0000\u0001\u0000', 'binary')

let root = ''
after(async () => { if (root !== '') await rm(root, { recursive: true, force: true }) })

test('格式只认 magic bytes，不看扩展名', () => {
  assert.equal(sniffImage(PNG), 'image/png')
  assert.equal(sniffImage(JPEG), 'image/jpeg')
  assert.equal(sniffImage(WEBP), 'image/webp')
  assert.equal(sniffImage(GIF), 'image/gif')
  assert.equal(sniffImage(Buffer.from('not an image')), null)
  assert.equal(extensionOf('image/jpeg'), 'jpg')
})

test('内容寻址：同一张图只落一个对象，id 是 sha256', async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh-min-images-'))
  const store = new ImageStore({ root })
  const first = await store.put(PNG)
  const second = await store.put(PNG)
  assert.equal(first.id, second.id)
  assert.match(first.id, /^[a-f0-9]{64}$/u)
  assert.equal(first.path, second.path)
  const read = await store.get(first.id)
  assert.deepEqual(read?.bytes, PNG)
  assert.equal(read?.mediaType, 'image/png')
})

test('入库拒绝非 png/jpeg/webp/gif，并给出专用错误码', async () => {
  const store = new ImageStore({ root })
  await assert.rejects(store.put(Buffer.from('not-image')), (error: unknown) => {
    assert.ok(error instanceof RuntimeError)
    assert.equal(error.code, 'IMAGE_UNSUPPORTED_FORMAT')
    return true
  })
})

test('读回校验内容：篡改文件后 get 返回 null，不返回坏字节', async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh-min-images-'))
  const store = new ImageStore({ root })
  const stored = await store.put(PNG)
  await writeFile(stored.path, Buffer.concat([PNG, Buffer.from('tamper')]))
  assert.equal(await store.get(stored.id), null)
  assert.equal(await store.get('../etc/passwd'), null)
})
