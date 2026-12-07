/**
 * 便携版回归：同一台机器上连续/并发启动时，每次都必须解压到自己的临时目录。
 *
 * 旧配置把解压目录固定成 `%TEMP%\<构建 UUID>`，第二次启动会 `RMDir` 掉第一次的
 * `resources/runtime`，随后报 `dsh-min.mjs` 缺失。这里直接跑便携包两次，断言两次
 * 的 `runtime` 路径不同且都启动成功。
 *
 * 需要先 `cd desktop && npm run dist`，再设置 `DESKTOP_E2E_PORTABLE=1`；缺产物整组跳过。
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const RELEASE = resolve(ROOT, 'release')

/** 取 release 里最新的便携包，避免测试写死版本号。 */
function newestPortable() {
  if (!existsSync(RELEASE)) return null
  const files = readdirSync(RELEASE)
    .filter(name => /^mini-agent-.*-portable\.exe$/u.test(name))
    .map(name => ({ name, mtime: statSync(join(RELEASE, name)).mtimeMs }))
  files.sort((a, b) => b.mtime - a.mtime)
  return files.length === 0 ? null : join(RELEASE, files[0].name)
}

const PORTABLE = newestPortable()
const READY = process.platform === 'win32' && process.env.DESKTOP_E2E_PORTABLE === '1' && PORTABLE !== null

function runPortable(exe, home, out) {
  return new Promise((resolvePromise, reject) => {
    execFile(exe, ['--smoke'], {
      timeout: 90_000,
      windowsHide: true,
      env: {
        ...process.env,
        DSH_MIN_CWD: ROOT,
        DSH_MIN_API_KEY: 'smoke-key',
        DSH_MIN_HOME: home,
        DSH_HOME: home,
        DSH_MIN_PROVIDER: 'deepseek',
        DSH_MIN_MODEL: 'test-model',
        DESKTOP_SMOKE_OUT: out
      }
    }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${error.message}\n${stderr}`))
      else resolvePromise(stdout)
    })
  })
}

async function readSmoke(out) {
  const text = await readFile(out, 'utf8')
  const line = text.split(/\r?\n/).find(item => item.startsWith('{"ok"'))
  assert.ok(line, `没有冒烟输出: ${text}`)
  return JSON.parse(line)
}

describe('便携版多开回归', { skip: !READY && '需先打包便携版并设置 DESKTOP_E2E_PORTABLE=1' }, () => {
  it('两次并发启动使用不同临时目录，且都能启动', async () => {
    const homeA = await mkdtemp(join(tmpdir(), 'mini-agent-portable-a-'))
    const homeB = await mkdtemp(join(tmpdir(), 'mini-agent-portable-b-'))
    const outA = join(tmpdir(), `mini-agent-portable-a-${String(process.pid)}.json`)
    const outB = join(tmpdir(), `mini-agent-portable-b-${String(process.pid)}.json`)
    try {
      const first = runPortable(PORTABLE, homeA, outA)
      // 让第一个实例先开始解压，再启动第二个；旧配置在这里会争同一个临时目录。
      await new Promise(done => setTimeout(done, 1500))
      const second = runPortable(PORTABLE, homeB, outB)
      await Promise.all([first, second])

      const a = await readSmoke(outA)
      const b = await readSmoke(outB)
      assert.equal(a.ok, true, JSON.stringify(a))
      assert.equal(b.ok, true, JSON.stringify(b))
      assert.equal(a.ui.error, '')
      assert.equal(b.ui.error, '')
      assert.notEqual(a.runtime, b.runtime, '两个便携实例不应共用解压目录')
      assert.match(a.runtime, /[\\/]app[\\/]resources[\\/]runtime$/u)
      assert.match(b.runtime, /[\\/]app[\\/]resources[\\/]runtime$/u)
    } finally {
      await rm(homeA, { recursive: true, force: true })
      await rm(homeB, { recursive: true, force: true })
      await rm(outA, { force: true })
      await rm(outB, { force: true })
    }
  })
})
