/**
 * 桌面复制端到端：真实 Electron 里点一次回答复制、拖一次选区复制，
 * 断言 UI 反馈与操作系统剪贴板内容。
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

function smoke(extra = {}) {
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

/** One-shot SSE provider: every turn answers 「收到」. */
async function providerServer() {
  const server = createServer((request, response) => {
    request.on('data', () => {})
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '收到' } }] })}\n\n`)
      response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`)
      response.end('data: [DONE]\n\n')
    })
  })
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  return { server, baseUrl: `http://127.0.0.1:${String(address.port)}` }
}

async function runCopy(extra, prefix) {
  const home = await mkdtemp(join(tmpdir(), `mini-agent-smoke-${prefix}-`))
  const { server, baseUrl } = await providerServer()
  try {
    return parse(await smoke({
      ...extra,
      DSH_MIN_HOME: home,
      DSH_HOME: home,
      DSH_MIN_BASE_URL: baseUrl,
      DSH_MIN_PROVIDER: 'deepseek',
      DSH_MIN_MODEL: 'test-model',
      DSH_MIN_PERMISSION: 'ask'
    }))
  } finally {
    server.close()
    await rm(home, { recursive: true, force: true })
  }
}

describe('Electron 复制入口', { skip: process.env.DESKTOP_E2E !== '1' && '设置 DESKTOP_E2E=1 才启动 GUI' }, () => {
  it('回答结束后出现复制按钮，点击后图标进入已复制并写入剪贴板', async () => {
    if (!existsSync(ELECTRON)) return
    const result = await runCopy({ DESKTOP_SMOKE_COPY: '1' }, 'copy')
    assert.equal(result.ui.copy.row, 'true', JSON.stringify(result.ui.copy))
    assert.equal(result.ui.copy.opacity, '1', '悬停后复制行应显形')
    assert.equal(result.ui.copy.state, 'copied', JSON.stringify(result.ui.copy))
    assert.equal(result.ui.copy.label, '已复制到剪贴板')
    assert.equal(result.clipboard, '收到')
    assert.equal(result.ui.error, '')
  })

  it('选中回答文本后弹出复制浮层，点击后复制选中内容', async () => {
    if (!existsSync(ELECTRON)) return
    const result = await runCopy({ DESKTOP_SMOKE_SELECT: '1' }, 'select')
    assert.equal(result.ui.copy.shown, 'true', JSON.stringify(result.ui.copy))
    assert.equal(result.ui.copy.esc, 'true', 'Esc 应先收起浮层')
    assert.ok(Number(result.ui.copy.top) > 40, `浮层未落在内容区：${result.ui.copy.top}`)
    assert.ok(Number(result.ui.copy.height) > 0 && Number(result.ui.copy.height) < 40, `浮层高度异常：${result.ui.copy.height}`)
    assert.equal(result.ui.copy.selectState, 'copied', JSON.stringify(result.ui.copy))
    assert.equal(result.ui.copy.selectLabel, '已复制')
    assert.equal(result.clipboard, '收到')
    assert.equal(result.ui.error, '')
  })
})
