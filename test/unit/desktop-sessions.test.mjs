import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  displayTitle,
  normalizeDoctor,
  normalizeSessions,
  parseModelList,
  relativeTime
} from '../../desktop/lib/sessions.mjs'

describe('会话栏数据', () => {
  it('过滤非法行并按时间倒序', () => {
    const rows = normalizeSessions([
      { id: 'a1b2c3d4', title: '旧', createdAt: '2026-12-01T00:00:00.000Z', model: 'm1' },
      { id: '../x', title: '坏', createdAt: '2026-12-02T00:00:00.000Z' },
      { id: 'b1c2d3e4', title: '  新   会话 ', createdAt: '2026-12-02T00:00:00.000Z', model: 'm2' }
    ])
    assert.equal(rows.length, 2)
    assert.equal(rows[0].id, 'b1c2d3e4')
    assert.equal(rows[0].title, '新 会话')
  })

  it('空标题变成占位，长标题截断', () => {
    assert.equal(displayTitle(''), '(新会话)')
    assert.equal(displayTitle('   '), '(新会话)')
    assert.equal(displayTitle('x'.repeat(50)).length, 40)
  })

  it('相对时间在固定 now 下可复现', () => {
    const now = new Date('2026-12-03T12:00:00.000Z')
    assert.equal(relativeTime('2026-12-03T11:59:40.000Z', now), '刚刚')
    assert.equal(relativeTime('2026-12-03T11:20:00.000Z', now), '40 分钟前')
    assert.equal(relativeTime('2026-12-03T06:00:00.000Z', now), '6 小时前')
    assert.equal(relativeTime('2026-11-30T12:00:00.000Z', now), '3 天前')
  })

  it('doctor 报告只保留可展示字段，不泄漏密钥', () => {
    const value = normalizeDoctor({
      version: '0.4.0',
      provider: 'deepseek',
      model: 'deepseek-chat',
      apiKey: 'configured',
      credential: 'DEEPSEEK_API_KEY (file)',
      home: 'C:\\Users\\x\\.dsh-min'
    })
    assert.equal(value.credentialRef, 'DEEPSEEK_API_KEY')
    assert.equal(value.credentialSource, 'file')
    assert.equal(JSON.stringify(value).includes('sk-'), false)
  })

  it('模型列表按三列解析', () => {
    const rows = parseModelList('deepseek deepseek-chat https://api.deepseek.com\nopenai gpt-4o-mini https://api.openai.com\n')
    assert.deepEqual(rows, [
      { provider: 'deepseek', model: 'deepseek-chat', baseUrl: 'https://api.deepseek.com' },
      { provider: 'openai', model: 'gpt-4o-mini', baseUrl: 'https://api.openai.com' }
    ])
  })
})
