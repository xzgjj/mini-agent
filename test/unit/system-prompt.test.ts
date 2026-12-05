// 系统提示：工具清单跟随权限模式，P20-6 的三条工作纪律必须始终在场。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildSystemPrompt } from '../../src/runtime/system-prompt.ts'

test('普通模式：暴露 todo_write，并包含退出码、证据与计划三条纪律', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-min-prompt-'))
  try {
    const prompt = await buildSystemPrompt(cwd, 'ask')
    const text = String(prompt.content)
    assert.match(text, /read, write, edit, todo_write, bash, web_search, web_fetch/u)
    assert.match(text, /\[exit code: N\]/u)
    assert.match(text, /show the command or test output that proves it/u)
    assert.match(text, /propose a short plan with todo_write/u)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('计划模式：只列只读工具，不宣称可写文件', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-min-prompt-plan-'))
  try {
    const prompt = await buildSystemPrompt(cwd, 'plan')
    const text = String(prompt.content)
    assert.match(text, /Tools: read, web_search, web_fetch\./u)
    assert.match(text, /plan mode \(read-only\)/u)
    assert.doesNotMatch(text, /todo_write, bash/u)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('AGENTS.md 注入在独立标签内', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-min-prompt-agents-'))
  try {
    await writeFile(join(cwd, 'AGENTS.md'), 'Run npm test before committing.\n', 'utf8')
    const prompt = await buildSystemPrompt(cwd, 'ask')
    assert.match(String(prompt.content), /<project-instructions path="AGENTS\.md">\nRun npm test before committing\.\n<\/project-instructions>/u)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})
