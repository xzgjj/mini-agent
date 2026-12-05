/**
 * 桌面 Markdown 端到端：假 SSE provider 回一段带标题、列表、表格、代码的回答，
 * 断言气泡里真的变成 DOM（而不是带星号的纯文本），并验证代码卡能复制原文。
 *
 * 需要 DESKTOP_E2E=1 且本机已安装 desktop/node_modules/electron；否则整组跳过。
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const DESKTOP = resolve(ROOT, 'desktop')
const ELECTRON = resolve(DESKTOP, 'node_modules', 'electron', 'dist', 'electron.exe')

/** 一段覆盖主要格式的回答；代码块用 python，正文里带中文加粗。 */
const ANSWER = [
  '## 成都天气',
  '',
  '白天 **晴**，夜间多云转小雨。',
  '',
  '- 白天 12℃',
  '- 夜间 7℃',
  '',
  '| 日期 | 天气 |',
  '| --- | --- |',
  '| 12/6 | 多云 |',
  '',
  '```python',
  'print("hi")',
  '```'
].join('\n')

function smoke(extra) {
  return new Promise((resolvePromise, reject) => {
    execFile(ELECTRON, ['.', '--smoke'], {
      cwd: DESKTOP,
      timeout: 45_000,
      windowsHide: true,
      env: { ...process.env, DSH_MIN_CWD: ROOT, DSH_MIN_API_KEY: 'smoke-key', ...extra }
    }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${error.message}\n${stderr}`))
      else resolvePromise(stdout)
    })
  })
}

function parse(output) {
  const line = output.split(/\r?\n/).find(item => item.startsWith('{"ok"'))
  assert.ok(line, `没有冒烟输出: ${output}`)
  return JSON.parse(line)
}

/** 一次性 SSE provider：把整段 Markdown 当正文发出去。 */
async function markdownProvider() {
  const server = createServer((request, response) => {
    request.on('data', () => {})
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: ANSWER } }] })}\n\n`)
      response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`)
      response.end('data: [DONE]\n\n')
    })
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  return { server, baseUrl: `http://127.0.0.1:${String(address.port)}` }
}

describe('Electron Markdown 渲染', { skip: process.env.DESKTOP_E2E !== '1' && '设置 DESKTOP_E2E=1 才启动 GUI' }, () => {
  it('回答里的标题/列表/表格/代码块都渲染成 DOM，代码卡能复制原文', async () => {
    if (!existsSync(ELECTRON)) return
    const home = await mkdtemp(join(tmpdir(), 'mini-agent-smoke-md-'))
    const { server, baseUrl } = await markdownProvider()
    try {
      const result = parse(await smoke({
        DESKTOP_SMOKE_MARKDOWN: '1',
        DSH_MIN_HOME: home,
        DSH_HOME: home,
        DSH_MIN_BASE_URL: baseUrl,
        DSH_MIN_PROVIDER: 'deepseek',
        DSH_MIN_MODEL: 'test-model',
        DSH_MIN_PERMISSION: 'ask'
      }))
      const md = result.ui.markdown
      assert.equal(md.heading, '成都天气', JSON.stringify(md))
      assert.equal(md.strong, '晴')
      assert.equal(md.items, '2')
      assert.equal(md.heads, '2')
      assert.equal(md.cell, '12/6')
      assert.equal(md.lang, 'python')
      assert.ok(Number(md.tokens) > 0, `定稿后应有语法着色：${md.tokens}`)
      assert.equal(md.source, 'kept', '气泡要保留原始 Markdown 供整条复制')
      assert.equal(md.rawStars, 'false', '渲染结果里不应残留 ** 星号')
      assert.equal(md.copy, '已复制')
      assert.equal(result.clipboard, 'print("hi")')
      assert.equal(result.ui.error, '')
    } finally {
      server.close()
      await rm(home, { recursive: true, force: true })
    }
  })
})
