// 资源视图契约与模型：路径钉根、tab 复用/关闭、HTML 沙箱、URL 白名单。
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'

import { CHANNELS, assertCliRun, assertOptionalAttachmentPaths, assertAttachmentPaths, assertViewerOpenExternal, assertViewerPath } from '../../desktop/lib/contracts.mjs'

const require = createRequire(import.meta.url)
const View = require('../../desktop/renderer/resource-view.cjs')

describe('viewer 契约', () => {
  it('只接受 workspace-relative 路径', () => {
    assert.equal(assertViewerPath('docs/a.md'), 'docs/a.md')
    assert.throws(() => assertViewerPath('/etc/passwd'), /workspace-relative/)
    assert.throws(() => assertViewerPath('C:\\Windows\\win.ini'), /workspace-relative/)
    assert.throws(() => assertViewerPath('a/../../x'), /must not escape/)
    assert.throws(() => assertViewerPath('a\u0000b'), /NUL/)
    assert.throws(() => assertViewerPath(''), /non-empty/)
  })

  it('外开沿用同一套路径约束，并暴露三条通道', () => {
    assert.equal(assertViewerOpenExternal('docs/a.md'), 'docs/a.md')
    assert.equal(CHANNELS.viewerRead, 'desktop:viewer:read')
    assert.equal(CHANNELS.viewerMediaUrl, 'desktop:viewer:media-url')
    assert.equal(CHANNELS.viewerOpenExternal, 'desktop:viewer:open-external')
  })

  it('提示图片可空；空数组不再拦下普通文本回合', () => {
    assert.deepEqual(assertOptionalAttachmentPaths(undefined), [])
    assert.deepEqual(assertOptionalAttachmentPaths([]), [])
    assert.deepEqual(assertOptionalAttachmentPaths(['C:\\a.png']), ['C:\\a.png'])
    assert.throws(() => assertAttachmentPaths([]), /must not be empty/)
    assert.throws(() => assertOptionalAttachmentPaths(['']), /non-empty/)
  })

  it('CLI allowlist 放行设置读写，拒绝越权键与参数', () => {
    assert.doesNotThrow(() => assertCliRun('settings', ['show', '--json']))
    assert.doesNotThrow(() => assertCliRun('settings', ['set', 'fontSize', '16']))
    assert.throws(() => assertCliRun('settings', ['set', 'token', 'x']), /not allowed/)
    assert.throws(() => assertCliRun('settings', ['set', 'fontSize', '--json']), /not allowed/)
  })
})

describe('resource view 模型', () => {
  it('同路径复用已有 tab，只激活不重复建', () => {
    let state = View.createState()
    state = View.openTab(state, { path: 'a.md', viewerId: 'markdown' })
    state = View.openTab(state, { path: 'b.ts', viewerId: 'code' })
    state = View.openTab(state, { path: 'a.md', viewerId: 'markdown' })
    assert.equal(state.tabs.length, 2)
    assert.equal(View.activeTab(state).path, 'a.md')
  })

  it('关闭当前 tab 后回退相邻位置；关闭非当前不动 active', () => {
    let state = View.createState()
    state = View.openTab(state, { path: 'a', viewerId: 'text' })
    state = View.openTab(state, { path: 'b', viewerId: 'text' })
    state = View.openTab(state, { path: 'c', viewerId: 'text' })
    const active = state.activeId
    state = View.closeTab(state, state.tabs[0].tabId)
    assert.equal(state.activeId, active)
    state = View.closeTab(state, state.activeId)
    assert.equal(View.activeTab(state).path, 'b')
    state = View.closeTab(state, state.tabs[0].tabId)
    assert.equal(state.activeId, '')
  })

  it('HTML 沙箱默认无脚本，开启脚本也绝不带 allow-same-origin', () => {
    assert.equal(View.htmlFrameAttrs({}).sandbox, '')
    assert.equal(View.htmlFrameAttrs({ allowScripts: true }).sandbox, 'allow-scripts')
    for (const attrs of [View.htmlFrameAttrs({}), View.htmlFrameAttrs({ allowScripts: true })]) {
      assert.equal(attrs.sandbox.includes('allow-same-origin'), false)
      assert.equal(attrs.referrerpolicy, 'no-referrer')
    }
  })

  it('文本先转义；链接只放行 http/https/mailto', () => {
    assert.equal(View.escapeHtml('<img onerror=1>'), '&lt;img onerror=1&gt;')
    assert.equal(View.safeUrl('https://example.com'), 'https://example.com')
    assert.equal(View.safeUrl('mailto:a@b.c'), 'mailto:a@b.c')
    assert.equal(View.safeUrl('javascript:alert(1)'), '')
    assert.equal(View.safeUrl('file:///etc/passwd'), '')
  })
})
