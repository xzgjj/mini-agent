// P23-4 七项设置：默认值、非法值 CONFIG、落盘后原样读回。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { RuntimeError } from '../../src/runtime/errors.ts'
import { saveSubagentConfig, saveUiSettings } from '../../src/settings/config.ts'
import { DEFAULT_SUBAGENT_CONFIG, DEFAULT_UI_SETTINGS, resolveSubagentConfig, resolveUiSettings } from '../../src/settings/ui.ts'

const roots: string[] = []
after(async () => { for (const dir of roots) await rm(dir, { recursive: true, force: true }) })

async function home(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-min-ui-'))
  roots.push(dir)
  return dir
}

test('缺省读到七项默认值', () => {
  assert.deepEqual(resolveUiSettings(undefined), DEFAULT_UI_SETTINGS)
  assert.deepEqual(resolveSubagentConfig(undefined), DEFAULT_SUBAGENT_CONFIG)
})

test('越界 / 非法枚举是 CONFIG，不夹到边界', () => {
  const cases: Array<[() => unknown, RegExp]> = [
    [() => resolveUiSettings({ fontSize: 11 }), /fontSize/u],
    [() => resolveUiSettings({ locale: 'fr-FR' }), /locale/u],
    [() => resolveUiSettings({ density: 'wide' }), /density/u],
    [() => resolveSubagentConfig({ enabled: 'yes' }), /enabled/u],
    [() => resolveSubagentConfig({ permission: 'root' }), /permission/u],
    [() => resolveSubagentConfig({ maxDepth: 9 }), /maxDepth/u],
    [() => resolveSubagentConfig({ maxConcurrent: 0 }), /maxConcurrent/u],
  ]
  for (const [run, pattern] of cases) {
    assert.throws(run, (error: unknown) => error instanceof RuntimeError && error.code === 'CONFIG' && pattern.test(error.message))
  }
})

test('保存只改目标键，其余配置保留；文件里是合并后的值', async () => {
  const dir = await home()
  await saveUiSettings({ fontSize: 16 }, dir)
  await saveSubagentConfig({ enabled: true, maxDepth: 2 }, dir)
  await saveSubagentConfig({ permission: 'read-only' }, dir)
  const raw = JSON.parse(await readFile(join(dir, 'config.json'), 'utf8')) as Record<string, unknown>
  assert.deepEqual(raw['ui'], { fontSize: 16 })
  assert.deepEqual(raw['subagent'], { enabled: true, maxDepth: 2, permission: 'read-only' })
})
