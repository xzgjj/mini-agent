// 六步图像管线（image-pipeline）：能力门、入库、归一化顺序、三档预算与占位。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { IMAGE_LIMITS } from '../../src/runtime/image-budget.ts'
import { acceptsImages } from '../../src/runtime/image-gate.ts'
import { buildImageBlocks, passthroughCodec, planQualityLadder, type ImageCodec } from '../../src/runtime/image-pipeline.ts'
import { ImageStore } from '../../src/runtime/image-store.ts'
import type { ContentBlock } from '../../src/runtime/types.ts'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

let root = ''
after(async () => { if (root !== '') await rm(root, { recursive: true, force: true }) })

async function store(): Promise<ImageStore> {
  if (root === '') root = await mkdtemp(join(tmpdir(), 'dsh-min-pipeline-'))
  return new ImageStore({ root })
}

test('纯文本路由：每张图一条能力门占位，像素不入请求但字节必须落库', async () => {
  const pipelineStore = await store()
  const result = await buildImageBlocks([{ bytes: PNG, name: 'a.png' }], { store: pipelineStore, acceptsImages: false })
  assert.equal(result.images.length, 0)
  assert.equal(result.blocks.length, 1)
  const text = textOfBlocks(result.blocks)
  assert.match(text, /declares text-only input/u)
  assert.equal(result.blocks.some(block => block.type === 'image'), false)
  // 占位里必须给出可读副本：这是「只留 sha256、工作区找不到图」的回归点。
  const stored = text.match(/Stored at "([^"]+)"/u)?.[1] ?? ''
  assert.notEqual(stored, '')
  const id = text.match(/sha256:([a-f0-9]{64})/u)?.[1] ?? ''
  const back = await pipelineStore.get(id)
  assert.ok(back !== null, '降级后仍能从内容寻址存储读回字节')
  assert.equal(back.bytes.equals(PNG), true)
  assert.equal(stored, pipelineStore.pathOf(id, 'image/png'))
})

test('支持图片：一张图 = 句柄文本 + 像素块，base64 是裸串', async () => {
  const result = await buildImageBlocks([{ bytes: PNG, name: 'a.png' }], { store: await store(), acceptsImages: true })
  assert.equal(result.images.length, 1)
  assert.equal(result.blocks.length, 2)
  assert.equal(result.blocks[0]?.type, 'text')
  const image = result.blocks[1]
  assert.equal(image?.type, 'image')
  if (image?.type !== 'image' || image.source.type !== 'base64') throw new Error('expected base64 image block')
  assert.equal(image.source.mediaType, 'image/png')
  assert.equal(image.source.data.includes('data:'), false)
  assert.equal(image.source.data.includes('\n'), false)
  assert.match(result.blocks[0]?.type === 'text' ? result.blocks[0].text : '', /sha256:[a-f0-9]{64}/u)
})

test('归一化先于预算：codec 收到长边与字节预算；超出单图预算即 offload', async () => {
  const seen: number[] = []
  const huge: ImageCodec = {
    async normalize(input) {
      seen.push(input.longEdge, input.maxBytes)
      return { bytes: Buffer.concat([PNG, Buffer.alloc(input.maxBytes)]), mediaType: 'image/png' }
    },
  }
  const result = await buildImageBlocks([{ bytes: PNG, name: 'huge.png' }], {
    store: await store(),
    acceptsImages: true,
    codec: huge,
  })
  assert.deepEqual(seen, [IMAGE_LIMITS.longEdge, IMAGE_LIMITS.maxImageBytes])
  assert.equal(result.images.length, 0)
  assert.match(textOfBlocks(result.blocks), /omitted to fit request image limits/u)
  assert.match(textOfBlocks(result.blocks), /all images were omitted/u)
})

test('张数超限永远丢最旧，保留最新', async () => {
  const inputs = [0, 1, 2].map(index => ({ bytes: Buffer.concat([PNG, Buffer.from([index])]), name: `i${String(index)}.png`, at: index }))
  const result = await buildImageBlocks(inputs, {
    store: await store(),
    acceptsImages: true,
    limits: { ...IMAGE_LIMITS, maxImagesPerRequest: 1 },
  })
  assert.equal(result.images.length, 1)
  assert.equal(result.images[0]?.name, 'i2.png')
  assert.match(textOfBlocks(result.blocks), /image "i0.png"/u)
  assert.match(textOfBlocks(result.blocks), /image "i1.png"/u)
})

test('不支持的容器：严格模式抛 IMAGE_UNSUPPORTED_FORMAT，宽松模式留跳过行', async () => {
  const options = { store: await store(), acceptsImages: true }
  await assert.rejects(
    buildImageBlocks([{ bytes: Buffer.from('nope'), name: 'bad.gif' }], { ...options, onUnsupported: 'throw' }),
    /not png\/jpeg\/webp\/gif/u,
  )
  const skipped = await buildImageBlocks([{ bytes: Buffer.from('??'), name: 'bad.bin' }], options)
  assert.match(textOfBlocks(skipped.blocks), /image skipped: unsupported format "bad.bin"/u)
})

test('编码阶梯从长边预算开始逐级缩小，质量单调下降', () => {
  const ladder = planQualityLadder(1568)
  assert.equal(ladder[0]?.longEdge, 1568)
  assert.ok(ladder.every((step, index) => index === 0 || step.longEdge <= ladder[index - 1]!.longEdge))
  assert.ok(ladder.every((step, index) => index === 0 || step.quality <= ladder[index - 1]!.quality))
})

test('默认 codec 不改字节；能力判定与路由声明一致', async () => {
  const result = await passthroughCodec.normalize({ bytes: PNG, mediaType: 'image/png', longEdge: 1568, maxBytes: 1_500_000 })
  assert.deepEqual(result.bytes, PNG)
  assert.equal(acceptsImages(['text', 'image']), true)
})

function textOfBlocks(blocks: readonly ContentBlock[]): string {
  return blocks.filter((block): block is { type: 'text'; text: string } => block.type === 'text').map(block => block.text).join('\n')
}
