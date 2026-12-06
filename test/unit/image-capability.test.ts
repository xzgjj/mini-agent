// 图片能力来源：显式声明 > 模型目录 > 未知（未知不等于纯文本）。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { loadConfig, resolveImageCapability } from '../../src/settings/config.ts'

const homes: string[] = []
after(async () => {
  for (const home of homes) await rm(home, { recursive: true, force: true })
})

async function withHome(extra: Record<string, unknown>, env: Record<string, string> = {}): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), 'dsh-min-image-cap-'))
  homes.push(home)
  await writeFile(join(home, 'config.json'), JSON.stringify(extra), 'utf8')
  process.env['DSH_MIN_HOME'] = home
  for (const [key, value] of Object.entries(env)) process.env[key] = value
}

test('三态解析：声明优先于目录，目录缺失才是 unknown', () => {
  assert.equal(resolveImageCapability(['text', 'image'], ['text']), 'yes')
  assert.equal(resolveImageCapability(['text'], ['text', 'image']), 'no')
  assert.equal(resolveImageCapability([], ['text', 'image']), 'yes')
  assert.equal(resolveImageCapability([], ['text']), 'no')
  assert.equal(resolveImageCapability([], undefined), 'unknown')
})

test('deepseek-v4-pro 目录声明纯文本：不发图', async () => {
  await withHome({})
  const config = await loadConfig({ provider: 'deepseek', model: 'deepseek-v4-pro', baseUrl: 'http://127.0.0.1:9' })
  assert.equal(config.imageCapability, 'no')
  assert.deepEqual(config.inputModalities, ['text'])
})

test('MiMo 目录声明收图：默认路由可以直接看图', async () => {
  await withHome({})
  const config = await loadConfig({ provider: 'xiaomi', model: 'mimo-v2.6-pro', baseUrl: 'http://127.0.0.1:9' })
  assert.equal(config.imageCapability, 'yes')
  assert.deepEqual(config.inputModalities, ['text', 'image'])
})

test('deepseek-flash 目录声明收图：默认路由直接发像素，不该再走代看', async () => {
  await withHome({})
  const config = await loadConfig({ provider: 'deepseek', model: 'deepseek-flash', baseUrl: 'http://127.0.0.1:9' })
  assert.equal(config.imageCapability, 'yes')
  assert.deepEqual(config.inputModalities, ['text', 'image'])
})

test('用户声明覆盖目录：给纯文本模型开图，或给多模态模型关图', async () => {
  await withHome({ model: { provider: 'deepseek', model: 'deepseek-v4-pro', inputModalities: ['text', 'image'] } })
  const opened = await loadConfig({ baseUrl: 'http://127.0.0.1:9' })
  assert.equal(opened.imageCapability, 'yes')

  await withHome({ model: { provider: 'xiaomi', model: 'mimo-v2.6-pro', inputModalities: ['text'] } })
  const closed = await loadConfig({ baseUrl: 'http://127.0.0.1:9' })
  assert.equal(closed.imageCapability, 'no')
})

test('目录里没有的自定义模型是 unknown，不会被当成纯文本', async () => {
  await withHome({
    model: { provider: 'moonshot', model: 'kimi-k2' },
    providers: { moonshot: { baseURL: 'http://127.0.0.1:9', models: [{ id: 'kimi-k2' }] } },
  })
  const config = await loadConfig()
  assert.equal(config.imageCapability, 'unknown')
  assert.deepEqual(config.inputModalities, [])
})


