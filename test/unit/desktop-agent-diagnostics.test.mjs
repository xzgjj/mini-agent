// 子进程失败的诊断：stderr 尾巴、退出信息、运行前置检查。
// 回归自「Agent 启动失败：… agent exited with code 1」——GUI 没有 stderr，
// 用户只能看到退出码，于是去查登录和 API key，真实原因是运行时文件缺失。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  STDERR_TAIL_LIMIT,
  describeExit,
  exitMessage,
  failureHint,
  lastStderrLine,
  preflightRuntime,
  tailAppend,
} from '../../desktop/lib/agent-diagnostics.mjs'

test('stderr 尾巴只保留末尾，不随对话增长', () => {
  let tail = ''
  for (let index = 0; index < 500; index += 1) tail = tailAppend(tail, `line-${String(index)}\n`)
  assert.equal(tail.length <= STDERR_TAIL_LIMIT, true)
  assert.match(tail, /line-499/u)
  assert.doesNotMatch(tail, /line-0\n/u)
})

test('最后一行为空白时不计入诊断', () => {
  assert.equal(lastStderrLine('boom\n\n  \n'), 'boom')
  assert.equal(lastStderrLine(''), '')
})

test('退出信息保留原前缀，并带上出错那一行', () => {
  assert.equal(exitMessage(1, ''), 'agent exited with code 1')
  assert.equal(exitMessage(1, 'Error: boom\n'), 'agent exited with code 1: Error: boom')
})

test('运行时缺失给出重装提示而不是裸退出码', () => {
  const message = describeExit({ code: 1, stderr: "Error [ERR_MODULE_NOT_FOUND]: Cannot find module 'x'\n" })
  assert.match(message, /agent exited with code 1/u)
  assert.match(message, /运行时文件缺失/u)
})

test('配置损坏、密钥失效、路径消失各有各的说法', () => {
  assert.match(failureHint({ code: 1, stderr: '/home/u/.dsh-min/config.json is not valid JSON: x' }), /config\.json\.bak/u)
  assert.match(failureHint({ code: 1, stderr: 'Error: 401 Unauthorized' }), /API key/u)
  assert.match(failureHint({ code: 1, stderr: 'Error: ENOENT: no such file or directory' }), /路径不存在/u)
})

test('没有 stderr 时说明可能被杀毒软件隔离', () => {
  assert.match(describeExit({ code: 1, stderr: '' }), /没有输出/u)
  assert.match(describeExit({ code: null, signal: 'SIGKILL', stderr: '' }), /SIGKILL/u)
})

test('前置检查列出缺失的两个文件', () => {
  const ok = preflightRuntime({ nodePath: 'n', binPath: 'b', exists: () => true })
  assert.deepEqual(ok, { ok: true, missing: [] })
  const broken = preflightRuntime({ nodePath: 'n', binPath: 'b', exists: () => false })
  assert.equal(broken.ok, false)
  assert.equal(broken.missing.length, 2)
  assert.match(broken.missing[0], /node 运行时/u)
  assert.match(broken.missing[1], /入口脚本/u)
})
