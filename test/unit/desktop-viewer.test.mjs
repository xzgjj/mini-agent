// 资源视图注册表与派发：id 唯一、disposer、priority/detect/exts/fallback。
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { BUILTIN_VIEWERS, createViewerRegistry } from '../../desktop/lib/viewer-registry.mjs'
import { extensionOf, matchViewer } from '../../desktop/lib/viewer-match.mjs'

describe('viewer registry', () => {
  it('内置描述符按 priority 降序，兜底恒 false 且排最后', () => {
    const registry = createViewerRegistry()
    const list = registry.list()
    assert.equal(list[0].id, 'markdown')
    assert.equal(list.at(-1).id, 'binary-download')
    assert.equal(list.at(-1).detect(), false)
    assert.equal(list.every((item, index) => index === 0 || item.priority <= list[index - 1].priority), true)
  })

  it('重复 id 当场失败，坏描述符也失败', () => {
    const registry = createViewerRegistry([])
    registry.register({ id: 'x', exts: [] })
    assert.throws(() => registry.register({ id: 'x', exts: [] }), /duplicate viewer id/)
    assert.throws(() => registry.register({ id: '', exts: [] }), /non-empty string/)
    assert.throws(() => registry.register({ id: 'y', exts: 'md' }), /exts must be string\[\]/)
    assert.throws(() => registry.register({ id: 'z', exts: [], fetchStrategy: 'ftp' }), /unknown fetchStrategy/)
  })

  it('disposer 幂等，注销后可重新注册', () => {
    const registry = createViewerRegistry([])
    const dispose = registry.register({ id: 'x', exts: ['x'] })
    dispose()
    dispose()
    assert.equal(registry.size(), 0)
    registry.register({ id: 'x', exts: ['x'] })
    assert.equal(registry.size(), 1)
  })

  it('内置扩展名覆盖常见文档与图片', () => {
    const registry = createViewerRegistry()
    assert.equal(extensionOf('a/b/README.MD'), 'md')
    assert.equal(matchViewer('a/b/README.MD', undefined, registry.list()).viewer.id, 'markdown')
    assert.equal(matchViewer('x/main.rs', undefined, registry.list()).viewer.id, 'code')
    assert.equal(matchViewer('x/photo.JPEG', undefined, registry.list()).viewer.id, 'image')
  })
})

describe('viewer match', () => {
  it('detect 优先于扩展名，扩展名优先于兜底', () => {
    const list = [
      { id: 'sniff', exts: [], priority: 50, detect: path => path.endsWith('magic.bin') },
      { id: 'by-ext', exts: ['bin'], priority: 1 },
      { id: 'fallback', exts: [], priority: -100 }
    ]
    assert.deepEqual(matchViewer('a/magic.bin', undefined, list), { viewer: list[0], why: 'detect:sniff' })
    assert.deepEqual(matchViewer('a/other.bin', undefined, list), { viewer: list[1], why: 'exts:bin' })
    assert.deepEqual(matchViewer('a/no-extension', undefined, list), { viewer: list[2], why: 'fallback' })
  })

  it('没有兜底时明确返回 no viewer，而不是硬塞一个', () => {
    const result = matchViewer('a/unknown.zzz', undefined, [{ id: 'md', exts: ['md'] }])
    assert.equal(result.viewer, undefined)
    assert.equal(result.why, 'no viewer')
  })

  it('点文件与无扩展名文件不会把 .env 当成扩展名', () => {
    assert.equal(extensionOf('.env'), '')
    assert.equal(extensionOf('dir/.gitignore'), '')
    assert.equal(extensionOf('trailing.'), '')
  })

  it('内置注册表本身可被原样派发（防止描述符漏字段）', () => {
    const registry = createViewerRegistry()
    for (const descriptor of BUILTIN_VIEWERS) assert.equal(registry.get(descriptor.id)?.id, descriptor.id)
  })
})
