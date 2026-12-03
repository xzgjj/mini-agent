import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'

import { authorizeDirectory, isInside } from '../../desktop/lib/paths.mjs'

let root = ''

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'mini-agent-paths-'))
  await mkdir(join(root, 'inside', 'nested'), { recursive: true })
  await mkdir(join(root, 'sibling'), { recursive: true })
})

after(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('工作区边界', () => {
  it('只接受根目录本身及其后代', () => {
    assert.equal(isInside(root, root), true)
    assert.equal(isInside(root, join(root, 'inside')), true)
    assert.equal(isInside(root, join(root, 'sibling')), true)
    assert.equal(isInside(root, join(root, '..')), false)
    assert.equal(isInside(join(root, 'inside'), join(root, 'sibling')), false)
  })

  it('realpath 后仍必须落在授权根内', async () => {
    const real = await authorizeDirectory(join(root, 'inside', 'nested'), [root])
    assert.equal(isInside(root, real), true)
  })

  it('不存在的目录、越界目录和空值都拒绝', async () => {
    await assert.rejects(() => authorizeDirectory(join(root, 'missing'), [root]), /not a directory/)
    await assert.rejects(() => authorizeDirectory(join(root, '..'), [root]), /outside allowed roots/)
    await assert.rejects(() => authorizeDirectory('', [root]), /required/)
  })
})
