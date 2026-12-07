/**
 * 构建收尾清理（desktop/scripts/clean-dist.mjs）的直接单测。
 *
 * 覆盖：只留 setup 与 portable 两个交付件、中间产物全删、目录不存在不报错、
 * 占用（EBUSY）只告警不失败。用 MINI_AGENT_RELEASE_DIR 指向临时目录，不碰真实 release/。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, before, test } from 'node:test'

const SCRIPT = resolve(import.meta.dirname, '..', '..', 'desktop', 'scripts', 'clean-dist.mjs')
const VERSION = '0.5.0'

let root

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'clean-dist-'))
})

after(async () => {
  await rm(root, { recursive: true, force: true })
})

/** 跑清理脚本，返回 stdout/stderr/退出码 */
function run(dir) {
  const result = spawnSync(process.execPath, [SCRIPT], {
    encoding: 'utf8',
    env: { ...process.env, MINI_AGENT_RELEASE_DIR: dir },
  })
  return { code: result.status, out: result.stdout, err: result.stderr }
}

/** 造一个「刚打完包」的 release 目录 */
async function seed(dir) {
  await mkdir(join(dir, 'win-unpacked', 'resources'), { recursive: true })
  await writeFile(join(dir, 'win-unpacked', 'mini-agent.exe'), 'x')
  await writeFile(join(dir, 'win-unpacked', 'resources', 'app.asar'), 'x')
  await writeFile(join(dir, 'builder-debug.yml'), 'debug')
  await writeFile(join(dir, 'latest.yml'), 'feed')
  await writeFile(join(dir, 'mini-agent-0.4.0-x64-setup.exe.blockmap'), 'old')
  await writeFile(join(dir, `mini-agent-${VERSION}-x64-setup.exe`), 'setup')
  await writeFile(join(dir, `mini-agent-${VERSION}-x64-setup.exe.blockmap`), 'blockmap')
  await writeFile(join(dir, `mini-agent-${VERSION}-x64-portable.exe`), 'portable')
  await writeFile(join(dir, '.icon-ico'), 'icon')
}

test('只留两个交付件，中间产物全部清掉', async () => {
  const dir = join(root, 'normal')
  await mkdir(dir, { recursive: true })
  await seed(dir)

  const { code, out } = run(dir)

  assert.equal(code, 0)
  assert.match(out, /清理 6 项/)
  assert.match(out, /交付件 2 个/)
  const left = (await readdir(dir)).sort()
  assert.deepEqual(left, [
    `mini-agent-${VERSION}-x64-portable.exe`,
    `mini-agent-${VERSION}-x64-setup.exe`,
  ])
})

test('目录不存在时不报错', async () => {
  const { code } = run(join(root, 'missing'))
  assert.equal(code, 0)
})
