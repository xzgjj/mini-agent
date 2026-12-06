// PR checkout 只有 origin/main 时，diff 预算必须能解析基线而不是报 bad revision。
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { chooseBase } from '../../scripts/ci/lib-ci.mjs'

function refs(...names) {
  const set = new Set(names)
  return (ref) => set.has(ref)
}

describe('CI diff 基线解析', () => {
  it('PR 基线优先使用已抓取的 origin/<base>', () => {
    assert.equal(chooseBase('main', refs('origin/main', 'HEAD~1')), 'origin/main')
  })

  it('没有远端引用时保留 GITHUB_BASE_REF 原值，交由 git 报明确错误', () => {
    assert.equal(chooseBase('release', refs('origin/main')), 'release')
  })

  it('非 PR 场景依次回落到 origin/main、HEAD~1', () => {
    assert.equal(chooseBase(undefined, refs('origin/main', 'HEAD~1')), 'origin/main')
    assert.equal(chooseBase(undefined, refs('HEAD~1')), 'HEAD~1')
  })

  it('没有任何可用基线时返回 null，由调用方跳过', () => {
    assert.equal(chooseBase(undefined, refs()), null)
  })
})
