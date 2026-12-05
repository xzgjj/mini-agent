// 复杂度闸门自测：口径（分支计数）、键稳定性、只降不升的基线判定。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'

import { compare, functionsOf } from '../../scripts/ci/check-complexity-ts.mjs'
import { ROOT } from '../../scripts/ci/lib-ci.mjs'

function measureText(source, file = 'src/runtime/fake.ts') {
  return functionsOf(path.join(ROOT, file), source)
}

test('直线函数复杂度为 1', () => {
  const found = measureText('export function a() { return 1 }')
  assert.equal(found[0]?.complexity, 1)
})

test('if/for/case/catch/三元/逻辑与或空值合并都各记 1（default 不计，与 eslint 口径一致）', () => {
  const source = `
    export function b(x: number, list: number[]) {
      if (x > 0) { x += 1 }
      for (const item of list) { if (item) x += item }
      switch (x) { case 1: break; default: break }
      try { x += 1 } catch { x -= 1 }
      const y = x > 0 ? 1 : 0
      return x && y || (y ?? 0)
    }
  `
  const found = measureText(source)
  // 1 + if + for + if + case + catch + ?: + && + || + ?? = 10
  assert.equal(found[0]?.complexity, 10)
})

test('嵌套函数单独计分，不并入外层', () => {
  const source = `
    export function outer(x: number) {
      const inner = (y: number) => y > 0 ? 1 : 0
      return x > 0 ? inner(x) : 0
    }
  `
  const found = measureText(source)
  const outer = found.find(item => item.key.endsWith('#outer'))
  const inner = found.find(item => item.key.includes('inner'))
  assert.equal(outer?.complexity, 2)
  assert.equal(inner?.complexity, 2)
})

test('类方法与构造器用 Class.name 命名，键跨次运行稳定', () => {
  const source = `
    export class A {
      constructor(private readonly x: number) {}
      run(n: number) { return n > 0 ? n : 0 }
      get size() { return this.x }
    }
  `
  const keys = measureText(source).map(item => item.key.split('#')[1])
  assert.deepEqual(keys, ['A.constructor', 'A.run', 'A.size'])
})

test('compare：未登记且超阈值 → 违规；登记后下降 → 陈旧；上升 → 违规', () => {
  const baseline = { threshold: 10, entries: { 'src/a.ts#f': 12 } }
  assert.deepEqual(compare(new Map([['src/a.ts#f', 12]]), baseline), { violations: [], stale: [] })

  const over = compare(new Map([['src/a.ts#g', 11]]), baseline)
  assert.equal(over.violations.length, 1)

  const raised = compare(new Map([['src/a.ts#f', 13]]), baseline)
  assert.match(raised.violations[0] ?? '', /只降不升/u)

  const lowered = compare(new Map([['src/a.ts#f', 8]]), baseline)
  assert.equal(lowered.stale.length, 1)

  const gone = compare(new Map(), baseline)
  assert.equal(gone.stale.length, 1)
})
