// 配置落盘的安全边界：config.json 不存密钥、权限收紧、凭据只落 DSH_HOME。
import assert from 'node:assert/strict'
import { stat, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { saveProvider, saveModel, describeApiKey } from '../../src/settings/config.ts'
import { RuntimeError } from '../../src/runtime/errors.ts'

test('config.json 拒绝写入密钥字段', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-min-secret-'))
  try {
    await assert.rejects(
      () => saveProvider({ id: 'proxy', baseURL: 'https://proxy.test', models: [{ id: 'a' }], apiKey: 'sk-should-not-land' } as never, home),
      (error: unknown) => error instanceof RuntimeError && error.code === 'CONFIG' && /secret/u.test(error.message),
    )
    await assert.rejects(() => readFile(join(home, 'config.json'), 'utf8'))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('正常保存只写非敏感字段，且权限是 0600', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-min-mode-'))
  try {
    await saveProvider({ id: 'proxy', baseURL: 'https://proxy.test', models: [{ id: 'a' }], api: 'anthropic-messages' }, home)
    await saveModel({ provider: 'proxy', model: 'a', baseUrl: 'https://proxy.test' }, home)
    const raw = await readFile(join(home, 'config.json'), 'utf8')
    assert.match(raw, /anthropic-messages/u)
    assert.doesNotMatch(raw, /sk-/u)
    const info = await stat(join(home, 'config.json'))
    if (process.platform !== 'win32') assert.equal(info.mode & 0o777, 0o600)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('doctor 报告的凭据引用就是真正生效的那一个', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-min-describe-'))
  const saved = { generic: process.env['DSH_MIN_API_KEY'], anthropic: process.env['ANTHROPIC_API_KEY'] }
  try {
    // 通用覆盖优先：必须报 DSH_MIN_API_KEY，而不是装作提供商环境变量生效。
    process.env['DSH_MIN_API_KEY'] = 'generic-key'
    delete process.env['ANTHROPIC_API_KEY']
    const generic = await describeApiKey('anthropic', undefined, home)
    assert.deepEqual({ ref: generic.ref, configured: generic.configured, source: generic.source, writable: generic.writable }, { ref: 'DSH_MIN_API_KEY', configured: true, source: 'env', writable: false })

    // 没有通用覆盖时退到厂商自己的 ref（Anthropic 就是 ANTHROPIC_API_KEY）。
    delete process.env['DSH_MIN_API_KEY']
    const missing = await describeApiKey('anthropic', undefined, home)
    assert.equal(missing.ref, 'ANTHROPIC_API_KEY')
    assert.equal(missing.configured, false)
  } finally {
    if (saved.generic === undefined) delete process.env['DSH_MIN_API_KEY']
    else process.env['DSH_MIN_API_KEY'] = saved.generic
    if (saved.anthropic === undefined) delete process.env['ANTHROPIC_API_KEY']
    else process.env['ANTHROPIC_API_KEY'] = saved.anthropic
    await rm(home, { recursive: true, force: true })
  }
})
