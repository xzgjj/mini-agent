// config.json 的一代备份：本地模型配置与 API 引用不能因为一次写坏就消失。
// 回归自「更新后模型配置没了」——配置只在本地，坏了没有第二份。
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { configBackupPath, saveModel, savePermission } from '../../src/settings/config.ts'

test('覆盖配置前先留一份上一版', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-min-backup-'))
  try {
    await saveModel({ provider: 'proxy', model: 'a', baseUrl: 'https://proxy.test' }, home)
    const first = await readFile(join(home, 'config.json'), 'utf8')
    await savePermission('allow', home)
    const backup = await readFile(configBackupPath(home), 'utf8')
    assert.equal(backup, first)
    assert.match(await readFile(join(home, 'config.json'), 'utf8'), /"permission": "allow"/u)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('内容没变就不反复写备份', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-min-backup-idle-'))
  try {
    await savePermission('ask', home)
    await writeFile(configBackupPath(home), 'sentinel', 'utf8')
    await savePermission('ask', home)
    assert.equal(await readFile(configBackupPath(home), 'utf8'), 'sentinel')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('手工修复的配置也能被备份路径指到', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-min-backup-path-'))
  try {
    assert.equal(configBackupPath(home), join(home, 'config.json.bak'))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
