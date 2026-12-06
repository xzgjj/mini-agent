// 能力门（image-gate）：声明判定与三段占位文本逐字锁定。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  acceptsImages,
  allImagesOmittedText,
  offloadedImageText,
  requestImageHandleText,
  textOnlyImageText,
} from '../../src/runtime/image-gate.ts'

test('能力以 inputModalities 声明为准，缺失即纯文本', () => {
  assert.equal(acceptsImages(['text', 'image']), true)
  assert.equal(acceptsImages(['text']), false)
  assert.equal(acceptsImages(undefined), false)
})

test('三段占位文本保持 SPEC 口径', () => {
  assert.equal(
    textOnlyImageText({ name: 'x.png', sha256: 'a5382bc2', path: '/tmp/a5382bc2.png' }),
    '[image "x.png" sha256:a5382bc2; this route declares text-only input, so no pixels were sent. Stored at "/tmp/a5382bc2.png" — switch to a model that accepts images, or read the copy outside this turn.]',
  )
  assert.equal(
    offloadedImageText('x.png', 'a5382bc2', '/tmp/x.webp'),
    '[image omitted to fit request image limits; image "x.png" (sha256:a5382bc2). Normalized copy: "/tmp/x.webp".]',
  )
  assert.match(allImagesOmittedText(2), /user sent 2 image\(s\)/u)
})

test('句柄文本带名称、sha 与落库路径', () => {
  assert.equal(
    requestImageHandleText({ name: 'x.png', sha256: 'abc', path: '/tmp/x.png', version: 2 }),
    '[image "x.png" sha256:abc version=2; stored at "/tmp/x.png"]',
  )
})
