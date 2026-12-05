#!/usr/bin/env node
/**
 * 构建收尾清理：release/ 只留交付件。
 *
 * 保留：mini-agent-<版本>-<arch>-setup.exe、mini-agent-<版本>-<arch>-portable.exe
 * 删除：win-unpacked/、builder-debug.yml、*.blockmap（差分升级元数据，未接自动更新时无用）
 *
 * 被占用的文件只告警不失败：典型情况是正在运行的便携版/解包目录锁着 app.asar，
 * 此时构建本身已成功，清理留到关掉应用后执行 `npm run dist:clean`。
 */
import { readdir, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const RELEASE_DIR = process.env.MINI_AGENT_RELEASE_DIR ?? resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'release')
const INTERMEDIATES = ['win-unpacked', 'builder-debug.yml', '.icon-ico']
const DELIVERABLE = /^mini-agent-.*-(setup|portable)\.exe$/
const LOCKED = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY', 'ENOENT'])

let removed = 0
let skipped = 0

/** 删一项；被占用时告警返回 false，其它错误照常抛出 */
async function remove(name) {
  try {
    await rm(join(RELEASE_DIR, name), { recursive: true, force: true })
    removed += 1
    return true
  } catch (error) {
    if (!LOCKED.has(error.code)) throw error
    skipped += 1
    console.warn(`clean-dist: 跳过 ${name}（${error.code}，仍被占用；关掉正在运行的 mini-agent 后跑 npm run dist:clean）`)
    return false
  }
}

for (const name of INTERMEDIATES) await remove(name)

let entries = []
try {
  entries = await readdir(RELEASE_DIR, { withFileTypes: true })
} catch (error) {
  if (error.code !== 'ENOENT') throw error
}

for (const entry of entries) {
  if (entry.isFile() && entry.name.endsWith('.blockmap')) await remove(entry.name)
}

const kept = entries.filter((entry) => entry.isFile() && DELIVERABLE.test(entry.name)).map((entry) => entry.name)
console.log(`clean-dist: 清理 ${removed} 项${skipped === 0 ? '' : `，跳过 ${skipped} 项`}；交付件 ${kept.length} 个${kept.length === 0 ? '' : `：${kept.join(', ')}`}`)
