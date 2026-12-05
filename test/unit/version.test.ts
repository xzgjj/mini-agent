// 版本单一来源：代码里的 VERSION 必须与三处清单文件一致，发版不会各报一个号。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import { VERSION } from '../../src/version.ts'

const root = new URL('../../', import.meta.url)

async function manifest(relative: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(fileURLToPath(new URL(relative, root)), 'utf8')) as Record<string, unknown>
}

test('VERSION 与 package.json、锁文件、桌面壳清单一致', async () => {
  const pkg = await manifest('package.json')
  const lock = await manifest('package-lock.json')
  const desktop = await manifest('desktop/package.json')
  const desktopLock = await manifest('desktop/package-lock.json')
  assert.equal(pkg['version'], VERSION)
  assert.equal(lock['version'], VERSION)
  assert.equal((lock['packages'] as Record<string, { version?: string }>)['']?.version, VERSION)
  assert.equal(desktop['version'], VERSION)
  assert.equal(desktopLock['version'], VERSION)
})

test('对外身份字符串不再自带版本副本', async () => {
  const read = async (file: string): Promise<string> => readFile(fileURLToPath(new URL(file, root)), 'utf8')
  const surfaces = ['src/mcp/client.ts', 'src/web/fetch.ts', 'src/web/search.ts', 'src/cli/legacy.ts']
  for (const file of surfaces) {
    const source = await read(file)
    assert.equal(/mini-agent\/\d+\.\d+\.\d+|version: '\d+\.\d+\.\d+'/u.test(source), false, `${file} 仍写死版本号`)
    assert.match(source, /VERSION/u, `${file} 应从 runtime/version.ts 读取 VERSION`)
  }
})
