// 分层边界闸门自测：函数级判定，不读真实文件树，避免测试跟着仓库结构走。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'

import { analyzeSource, layerOf } from '../../scripts/ci/check-import-boundaries.mjs'
import { loadConfig, ROOT } from '../../scripts/ci/lib-ci.mjs'

const config = loadConfig()

function analyze(relative, source) {
  return analyzeSource(path.join(ROOT, relative), source, config)
}

test('layerOf 按目录归层，src 根归 root，scripts 归 null', () => {
  assert.equal(layerOf('src/runtime/turn.ts', config), 'runtime')
  assert.equal(layerOf('src/cli/rpc.ts', config), 'cli')
  assert.equal(layerOf('src/legacy.ts', config), 'root')
  assert.equal(layerOf('scripts/ci/x.mjs', config), null)
})

test('runtime 引用 settings/mcp/cli 全部报违规', () => {
  const source = [
    "import { loadConfig } from '../settings/config.ts'",
    "import { createMcpSources } from '../mcp/source.ts'",
    "import type { ParsedArgs } from '../cli/args.ts'",
  ].join('\n')
  const violations = analyze('src/runtime/fake.ts', source)
  assert.deepEqual(violations.map(v => v.target).sort(), ['cli', 'mcp', 'settings'])
})

test('runtime 内部相互引用与 node: 依赖不算违规', () => {
  const source = [
    "import { RuntimeError } from './errors.ts'",
    "import type { ChatMessage } from './types.ts'",
    "import { readFile } from 'node:fs/promises'",
    "const mod = await import('./turn.ts')",
  ].join('\n')
  assert.deepEqual(analyze('src/runtime/fake.ts', source), [])
})

test('tui 引用 cli 报违规，引用 runtime/settings 通过', () => {
  assert.equal(analyze('src/tui/fake.ts', "import { x } from '../cli/main.ts'").length, 1)
  assert.deepEqual(analyze('src/tui/fake.ts', "import { x } from '../runtime/turn.ts'\nimport { y } from '../settings/config.ts'"), [])
})

test('re-export 与动态 import 同样受检查', () => {
  const source = [
    "export { loadConfig } from '../settings/config.ts'",
    "const lazy = () => import('../web/runtime.ts')",
  ].join('\n')
  assert.deepEqual(analyze('src/runtime/fake.ts', source).map(v => v.target).sort(), ['settings', 'web'])
})

test('逃出 src/ 的相对导入判违规，不因未登记层被放过', () => {
  assert.deepEqual(analyze('src/cli/fake.ts', "import { x } from '../../desktop/main.mjs'").map(v => v.target), ['outside src/'])
  assert.deepEqual(analyze('src/runtime/fake.ts', "import { x } from '../../scripts/ci/lib-ci.mjs'").map(v => v.target), ['outside src/'])
})

test('src 内但不在任何层里仍按 root 判，不受逃逸规则影响', () => {
  assert.deepEqual(analyze('src/runtime/fake.ts', "import { x } from '../legacy.ts'").map(v => v.target), ['root'])
  assert.deepEqual(analyze('src/cli/fake.ts', "import { x } from '../legacy.ts'"), [])
})