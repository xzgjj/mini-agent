// CLI 参数解析：子命令、布尔开关、值开关、短选项、未知标志留给命令校验。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { UsageError, intFlag, parseArgv, textFlag } from '../../src/cli/args.ts'

test('子命令 + 位置参数', () => {
  const parsed = parseArgv(['sessions', 'show', 'abcd1234'])
  assert.equal(parsed.command, 'sessions')
  assert.deepEqual(parsed.positionals, ['show', 'abcd1234'])
})

test('布尔标志不吞下一个 token', () => {
  const parsed = parseArgv(['--json', '-p', 'hi'])
  assert.equal(parsed.flags.get('json'), true)
  assert.equal(textFlag(parsed, 'print'), 'hi')
})

test('值标志、等号形式与短选项', () => {
  assert.equal(parseArgv(['--model=deepseek/deepseek-chat']).flags.get('model'), 'deepseek/deepseek-chat')
  assert.equal(textFlag(parseArgv(['-m', 'x']), 'model'), 'x')
  assert.equal(parseArgv(['--permission', 'allow']).flags.get('permission'), 'allow')
})

test('缺失值的短选项 → UsageError', () => {
  assert.throws(() => parseArgv(['-p']), UsageError)
})

test('intFlag 拒绝非整数与越界', () => {
  assert.equal(intFlag(parseArgv(['--timeout', '1000']), 'timeout', 10, 1), 1000)
  assert.throws(() => intFlag(parseArgv(['--timeout', '1.5']), 'timeout', 10, 1), UsageError)
  assert.throws(() => intFlag(parseArgv(['--timeout', '0']), 'timeout', 10, 1), UsageError)
})
