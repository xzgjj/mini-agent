/**
 * 日志基础设施的直测：命名、单次上限截断、份数/寿命/总量清理、根目录守卫、运行时 warn 落盘。
 * 全部用临时目录，不碰真实 logs/。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSink, logPath, pruneDir, taskSlug, totalBytes, trimTotal } from '../../scripts/run-logged.mjs'
import { auditRoot } from '../../scripts/check-root-hygiene.mjs'
import { createFileLog, dailyFile, pruneStale, resolveLevel, shouldWrite } from '../../src/runtime/log-file.ts'

const DAY = 86_400_000
const temp = () => mkdtempSync(join(tmpdir(), 'dsh-log-'))

test('日志名带时间戳与任务，不靠 -final2 后缀区分', () => {
  const file = logPath('ci', ['npm', 'run', 'ci', '--', 'vitest', 'run', 'tests/'], new Date(2026, 11, 7, 10, 8, 12), join('C:', 'logs'))
  assert.match(file, /ci[\\/]20261207-100812-npm-run-ci-vitest-run-tests\.log$/u)
  assert.equal(taskSlug(['npm', 'run']), 'npm-run')
  assert.equal(taskSlug(['---']), 'task')
})

test('单次写盘超过上限即截断并停写', () => {
  const file = join(temp(), 'a.log')
  const sink = createSink(file, 200)
  sink.write('x'.repeat(500))
  assert.equal(sink.truncated, true)
  assert.ok(statSync(file).size <= 200)
  assert.match(readFileSync(file, 'utf8'), /\[truncated/u)
  sink.write('y'.repeat(500))
  assert.ok(statSync(file).size <= 200)
})

test('每类只保留最近 3 份', () => {
  const dir = temp()
  const now = Date.now()
  for (const index of [0, 1, 2, 3, 4]) {
    const file = join(dir, `${String(index)}.log`)
    writeFileSync(file, 'x')
    const stamp = new Date(now - index * 1000)
    utimesSync(file, stamp, stamp)
  }
  const removed = pruneDir(dir)
  assert.equal(removed.length, 2)
  assert.deepEqual(readdirSync(dir).sort(), ['0.log', '1.log', '2.log'])
})

test('超过 7 天的日志被清理', () => {
  const dir = temp()
  const stale = join(dir, 'stale.log')
  writeFileSync(stale, 'x')
  const past = new Date(Date.now() - 10 * DAY)
  utimesSync(stale, past, past)
  const removed = pruneDir(dir, { now: Date.now(), maxAgeMs: 7 * DAY, keep: 10 })
  assert.deepEqual(removed, [stale])
})

test('logs/ 总量超限时从最旧的删起', () => {
  const root = temp()
  mkdirSync(join(root, 'ci'))
  mkdirSync(join(root, 'build'))
  const old = join(root, 'ci', 'old.log')
  const fresh = join(root, 'build', 'new.log')
  writeFileSync(old, 'a'.repeat(100))
  writeFileSync(fresh, 'b'.repeat(100))
  utimesSync(old, new Date(2026, 0, 1), new Date(2026, 0, 1))
  utimesSync(fresh, new Date(2026, 11, 7), new Date(2026, 11, 7))
  const removed = trimTotal(root, 150)
  assert.equal(removed.length, 1)
  assert.match(removed[0], /old\.log$/u)
  assert.equal(totalBytes(root), 100)
})

test('根目录守卫拦住日志与生成物 JSON', () => {
  const clean = auditRoot(['README.md', 'package.json', 'tsconfig.json', '.gitignore'])
  assert.deepEqual(clean, [])
  const problems = auditRoot(['README.md', 'package.json', '.ci-a.log', 'audit-metrics.json', '.dsh-portable.log.err', 'tsc.log'])
  assert.equal(problems.length, 4)
})

test('运行时日志只记 warn+，只留当天，超限重置', () => {
  const dir = temp()
  writeFileSync(join(dir, 'main-20200101.log'), 'old\n')
  const today = dailyFile(dir, 'main')
  writeFileSync(today, 'x'.repeat(300))
  const log = createFileLog({ dir, level: 'warn', maxBytes: 200 })
  log.error('boom')
  const text = readFileSync(log.file, 'utf8')
  assert.match(text, /\[log reset at/u)
  assert.match(text, /\[error\] boom/u)
  assert.equal(existsSync(join(dir, 'main-20200101.log')), false)
  assert.equal(dailyFile(dir, 'main').endsWith('.log'), true)
})

test('级别解析与阈值判定', () => {
  assert.equal(resolveLevel(undefined), 'warn')
  assert.equal(resolveLevel('DEBUG'), 'debug')
  assert.equal(resolveLevel('nonsense'), 'warn')
  assert.equal(shouldWrite('info', 'warn'), false)
  assert.equal(shouldWrite('error', 'warn'), true)
  assert.equal(shouldWrite('error', 'off'), false)
  const off = createFileLog({ dir: join(temp(), 'off'), level: 'off' })
  off.warn('never')
  assert.equal(existsSync(off.file), false)
  const dir = temp()
  writeFileSync(join(dir, 'main-keep.log'), 'x')
  assert.deepEqual(pruneStale(dir, 'main', join(dir, 'main-keep.log')), [])
})
