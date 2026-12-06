// read_image：路径钉根、magic 校验、入库引用、工具结果带 image block。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { RuntimeError } from '../../src/runtime/errors.ts'
import { ImageStore } from '../../src/runtime/image-store.ts'
import { executeReadImage } from '../../src/runtime/read-image.ts'
import type { ToolContext } from '../../src/runtime/types.ts'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

let root = ''
after(async () => { if (root !== '') await rm(root, { recursive: true, force: true }) })

async function fixture(): Promise<{ cwd: string; store: ImageStore }> {
  if (root === '') root = await mkdtemp(join(tmpdir(), 'dsh-min-read-image-'))
  await writeFile(join(root, 'a.png'), PNG)
  await writeFile(join(root, 'not-image.txt'), 'plain text')
  return { cwd: root, store: new ImageStore({ root: join(root, 'store') }) }
}

test('支持图片的会话：结果 content 带 image block 与句柄，且只有一张图', async () => {
  const { cwd, store } = await fixture()
  const ctx: ToolContext = { cwd, permission: 'plan', acceptsImages: true }
  const result = await executeReadImage({ path: 'a.png' }, ctx, store)
  assert.equal(result.isError, false)
  assert.equal(result.blocks?.filter(block => block.type === 'image').length, 1)
  assert.match(result.content, /sha256:[a-f0-9]{64}/u)
  assert.match(result.content, /stored at/u)
})

test('纯文本模型：结果只有占位文本，不装像素，但字节仍落库可回收', async () => {
  const { cwd, store } = await fixture()
  const result = await executeReadImage({ path: 'a.png' }, { cwd, permission: 'plan', acceptsImages: false }, store)
  assert.equal(result.blocks?.some(block => block.type === 'image'), false)
  assert.match(result.content, /declares text-only input/u)
  const id = result.content.match(/sha256:([a-f0-9]{64})/u)?.[1] ?? ''
  assert.ok((await store.get(id)) !== null, '降级占位指向的副本必须可读')
})

test('格式以 magic bytes 判定：伪装成 .png 的文本报 IMAGE_UNSUPPORTED_FORMAT', async () => {
  const { cwd, store } = await fixture()
  await assert.rejects(
    executeReadImage({ path: 'not-image.txt' }, { cwd, permission: 'plan', acceptsImages: true }, store),
    (error: unknown) => {
      assert.ok(error instanceof RuntimeError)
      assert.equal(error.code, 'IMAGE_UNSUPPORTED_FORMAT')
      return true
    },
  )
})

test('路径逃逸工作区被 PERMISSION 拒绝；缺路径是 TOOL 错误', async () => {
  const { cwd, store } = await fixture()
  await assert.rejects(
    executeReadImage({ path: '../secret.png' }, { cwd, permission: 'plan', acceptsImages: true }, store),
    (error: unknown) => error instanceof RuntimeError && error.code === 'PERMISSION',
  )
  await assert.rejects(executeReadImage({}, { cwd, permission: 'plan' }, store), /path must be a non-empty string/u)
})
