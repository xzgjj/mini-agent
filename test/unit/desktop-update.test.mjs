// 更新检查：版本比较、release 解析、缓存/并发/清理，以及侧栏视图模型。
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'

import {
  CACHE_TTL_MS,
  UpdateChecker,
  compareVersions,
  parseVersion,
  releaseFromPayload
} from '../../desktop/lib/update.mjs'

const require = createRequire(import.meta.url)
const UpdateModel = require('../../desktop/renderer/update-model.cjs')

const DAY = new Date(2026, 11, 7, 12, 0, 0).getTime()
let root

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'mini-agent-update-'))
})

after(async () => {
  await rm(root, { recursive: true, force: true })
})

function payload(version, url = `https://github.com/xzgjj/mini-agent/releases/tag/v${version}`) {
  return { tag_name: `v${version}`, html_url: url, name: `v${version}` }
}

function checker(options = {}) {
  const cacheFile = options.cacheFile ?? join(root, `update-${String(Math.random()).slice(2)}.json`)
  const clock = { now: DAY }
  const instance = new UpdateChecker({
    currentVersion: options.current ?? '0.5.0',
    cacheFile,
    fetchLatest: options.fetchLatest ?? (async () => payload('0.5.1')),
    now: () => clock.now,
    ...(options.ttl === undefined ? {} : { ttl: options.ttl })
  })
  return { instance, cacheFile, clock }
}

describe('版本与 release 解析', () => {
  it('三段版本可按数字比较，预发布后缀不改变大小', () => {
    assert.deepEqual(parseVersion('v1.2.3'), [1, 2, 3])
    assert.deepEqual(parseVersion('1.2.3-beta.1'), [1, 2, 3])
    assert.equal(parseVersion('1.2'), null)
    assert.equal(compareVersions('1.2.10', '1.2.9'), 1)
    assert.equal(compareVersions('0.5.0', 'v0.5.0'), 0)
    assert.equal(compareVersions('bad', '0.5.0'), null)
  })

  it('只接受 https 发布页，畸形载荷按无 release 处理', () => {
    assert.deepEqual(releaseFromPayload(payload('0.5.1')), {
      version: '0.5.1',
      url: 'https://github.com/xzgjj/mini-agent/releases/tag/v0.5.1',
      name: 'v0.5.1'
    })
    assert.equal(releaseFromPayload(payload('0.5.1', 'http://example.com/x')), null)
    assert.equal(releaseFromPayload({ tag_name: 'nightly', html_url: 'https://example.com' }), null)
    assert.equal(releaseFromPayload(null), null)
  })
})

describe('检查状态', () => {
  it('更高的 release 进入 available，6 小时内复用缓存', async () => {
    let calls = 0
    const { instance } = checker({
      fetchLatest: async () => {
        calls += 1
        return payload('0.5.1')
      }
    })
    const first = await instance.check()
    assert.equal(first.phase, 'available')
    assert.equal(first.version, '0.5.1')
    assert.equal(calls, 1)
    const second = await instance.check()
    assert.equal(second.phase, 'available')
    assert.equal(calls, 1, '新鲜缓存不应再打网络')
  })

  it('同版本与 404 都是 current，不显示按钮', async () => {
    const same = checker({ fetchLatest: async () => payload('0.5.0') })
    assert.equal((await same.instance.check()).phase, 'current')
    const missing = checker({ fetchLatest: async () => null })
    assert.equal((await missing.instance.check()).phase, 'current')
  })

  it('缓存过期后自动重查，force 立即重查', async () => {
    let calls = 0
    const { instance, clock } = checker({
      fetchLatest: async () => {
        calls += 1
        return payload(calls === 1 ? '0.5.1' : '0.5.2')
      }
    })
    await instance.check()
    clock.now += CACHE_TTL_MS + 1
    assert.equal((await instance.check()).version, '0.5.2')
    assert.equal(calls, 2)
    await instance.check({ force: true })
    assert.equal(calls, 3)
  })

  it('并发调用共享同一个请求', async () => {
    let calls = 0
    let release
    const { instance } = checker({
      fetchLatest: () => new Promise((resolve) => {
        calls += 1
        release = () => resolve(payload('0.5.1'))
      })
    })
    const first = instance.check()
    const second = instance.check()
    for (let index = 0; index < 50 && release === undefined; index += 1) {
      await new Promise(resolve => setTimeout(resolve, 1))
    }
    release()
    const [a, b] = await Promise.all([first, second])
    assert.equal(calls, 1)
    assert.equal(a.phase, 'available')
    assert.deepEqual(a, b)
  })

  it('网络失败进入 error，不写缓存也不抛出', async () => {
    const { instance, cacheFile } = checker({
      fetchLatest: async () => { throw new Error('offline') }
    })
    const state = await instance.check()
    assert.equal(state.phase, 'error')
    await assert.rejects(readFile(cacheFile, 'utf8'), /ENOENT/)
    assert.equal(UpdateModel.view(state).visible, false)
  })
})

describe('缓存清理', () => {
  it('坏缓存被丢弃并改为无 release 的合法缓存', async () => {
    const { instance, cacheFile } = checker({ fetchLatest: async () => null })
    await writeFile(cacheFile, '{not-json')
    await instance.check()
    const saved = JSON.parse(await readFile(cacheFile, 'utf8'))
    assert.equal(saved.latest, null)
    assert.equal(saved.schema, 1)
  })

  it('超过 1 小时的 update-check*.tmp 被删除，新临时文件保留', async () => {
    const { instance, cacheFile } = checker({ fetchLatest: async () => payload('0.5.1') })
    await instance.check()
    const oldTemp = join(root, 'update-check.old.tmp')
    const newTemp = join(root, 'update-check.new.tmp')
    await writeFile(oldTemp, 'stale')
    await writeFile(newTemp, 'fresh')
    const longAgo = new Date(DAY - 2 * 60 * 60 * 1000)
    const justNow = new Date(DAY - 60 * 1000)
    await utimes(oldTemp, longAgo, longAgo)
    await utimes(newTemp, justNow, justNow)
    await instance.check()
    const names = await readdir(root)
    assert.ok(!names.includes('update-check.old.tmp'))
    assert.ok(names.includes('update-check.new.tmp'))
    assert.equal(cacheFile.endsWith('.json'), true)
  })
})

describe('侧栏更新按钮视图', () => {
  it('只有 available 且 https 才显示，文案带版本', () => {
    assert.deepEqual(UpdateModel.view({ phase: 'available', version: '0.5.1', url: 'https://github.com/x' }), {
      visible: true,
      label: '更新 0.5.1',
      tooltip: '发现新版本 0.5.1，点击打开发布页'
    })
    assert.equal(UpdateModel.view({ phase: 'current', version: '0.5.0' }).visible, false)
    assert.equal(UpdateModel.view({ phase: 'available', version: '0.5.1', url: 'http://x' }).visible, false)
    assert.equal(UpdateModel.view({ phase: 'error' }).visible, false)
    assert.equal(UpdateModel.view(null).visible, false)
  })
})

describe('设置「通用」更新行', () => {
  it('未检查/检查中/已最新/失败都给明确状态与动作', () => {
    assert.deepEqual(UpdateModel.settingsView(null, '0.5.0'), {
      status: '尚未检查',
      hint: '启动时会自动检查一次；也可以现在手动检查。',
      action: 'check',
      actionLabel: '检查更新',
      disabled: false
    })
    const checking = UpdateModel.settingsView({ phase: 'checking' }, '0.5.0')
    assert.equal(checking.status, '正在检查更新…')
    assert.equal(checking.disabled, true)
    const current = UpdateModel.settingsView({ phase: 'current', checkedAt: DAY }, '0.5.0')
    assert.equal(current.status, '已是最新版本（当前 0.5.0）')
    assert.equal(current.actionLabel, '重新检查')
    assert.match(current.hint, /上次检查/)
    const failed = UpdateModel.settingsView({ phase: 'error' }, '0.5.0')
    assert.equal(failed.actionLabel, '重试')
    assert.equal(failed.status, '检查更新失败')
  })

  it('有可用版本时动作变成打开发布页', () => {
    const view = UpdateModel.settingsView({
      phase: 'available',
      version: '0.5.1',
      url: 'https://github.com/xzgjj/mini-agent/releases/tag/v0.5.1',
      checkedAt: DAY
    }, '0.5.0')
    assert.equal(view.status, '发现新版本 0.5.1')
    assert.equal(view.action, 'open')
    assert.equal(view.actionLabel, '打开发布页')
    assert.equal(view.disabled, false)
  })
})
