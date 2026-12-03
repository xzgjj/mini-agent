import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const DESKTOP = resolve(ROOT, 'desktop')
const ELECTRON = resolve(DESKTOP, 'node_modules', 'electron', 'dist', 'electron.exe')

function smoke() {
  return new Promise((resolvePromise, reject) => {
    execFile(ELECTRON, ['.', '--smoke'], {
      cwd: DESKTOP,
      timeout: 45_000,
      windowsHide: true,
      env: { ...process.env, DSH_MIN_CWD: ROOT, DSH_MIN_API_KEY: 'smoke-key' }
    }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${error.message}\n${stderr}`))
      else resolvePromise(stdout)
    })
  })
}

describe('Electron 壳冒烟', { skip: process.env.DESKTOP_E2E !== '1' && '设置 DESKTOP_E2E=1 才启动 GUI' }, () => {
  it('窗口可启动、尺寸与运行时路径正确、能退出', async () => {
    if (!existsSync(ELECTRON)) return
    const output = await smoke()
    const line = output.split(/\r?\n/).find(item => item.startsWith('{"ok"'))
    assert.ok(line, `没有冒烟输出: ${output}`)
    const result = JSON.parse(line)
    assert.equal(result.ok, true)
    assert.equal(result.window, true)
    assert.equal(result.size[0], 1280)
    assert.ok(result.size[1] >= 820 && result.size[1] <= 822, `内容区高度 ${String(result.size[1])}`)
    assert.equal(result.workspace, ROOT)
  })
})
