// 审批契约：只读放行、非只读按模式拒绝或走确认、未知工具不触发审批。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { RuntimeError } from '../../src/runtime/errors.ts'
import { executeTool } from '../../src/runtime/tools.ts'
import type { ToolContext } from '../../src/runtime/types.ts'

const roots: string[] = []
async function workspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-min-approval-'))
  roots.push(dir)
  return dir
}
after(async () => {
  await Promise.all(roots.map(dir => rm(dir, { recursive: true, force: true })))
})

function requests(): { calls: string[]; confirm: ToolContext['confirm'] } {
  const calls: string[] = []
  return {
    calls,
    confirm: async request => {
      calls.push(request.tool)
      return false
    },
  }
}

const mutating = [
  ['write', { path: 'note.txt', content: 'hello' }],
  ['edit', { path: 'note.txt', old_string: 'hello', new_string: 'bye' }],
  ['bash', { command: 'echo hi' }],
] as const

for (const mode of ['plan', 'deny'] as const) {
  test(`${mode}：所有非只读工具拒绝，且不弹审批`, async () => {
    const cwd = await workspace()
    await writeFile(join(cwd, 'note.txt'), 'hello', 'utf8')
    const { calls, confirm } = requests()
    for (const [name, args] of mutating) {
      await assert.rejects(
        executeTool(name, JSON.stringify(args), { cwd, permission: mode, confirm }),
        (error: unknown) => error instanceof RuntimeError && error.code === 'PERMISSION',
        name,
      )
    }
    assert.deepEqual(calls, [])
    assert.equal(await readFile(join(cwd, 'note.txt'), 'utf8'), 'hello')
  })
}

test('ask：拒绝时非只读工具失败，批准后写入；read 从不弹审批', async () => {
  const cwd = await workspace()
  await writeFile(join(cwd, 'note.txt'), 'hello', 'utf8')
  const asked: string[] = []
  await assert.rejects(
    executeTool('write', JSON.stringify({ path: 'note.txt', content: 'no' }), {
      cwd,
      permission: 'ask',
      confirm: async request => {
        asked.push(request.tool)
        return false
      },
    }),
    (error: unknown) => error instanceof RuntimeError && error.code === 'PERMISSION',
  )
  assert.deepEqual(asked, ['write'])
  assert.equal(await readFile(join(cwd, 'note.txt'), 'utf8'), 'hello')

  await executeTool('write', JSON.stringify({ path: 'note.txt', content: 'yes' }), {
    cwd,
    permission: 'ask',
    confirm: async request => {
      asked.push(request.tool)
      return true
    },
  })
  assert.deepEqual(asked, ['write', 'write'])
  assert.equal(await readFile(join(cwd, 'note.txt'), 'utf8'), 'yes')

  const read = await executeTool('read', JSON.stringify({ path: 'note.txt' }), {
    cwd,
    permission: 'ask',
    confirm: async () => {
      throw new Error('read must never ask')
    },
  })
  assert.match(read.content, /yes/u)
})

test('acceptEdits：写入免审批，bash 仍走确认', async () => {
  const cwd = await workspace()
  const asked: string[] = []
  await executeTool('write', JSON.stringify({ path: 'auto.txt', content: 'ok' }), {
    cwd,
    permission: 'acceptEdits',
    confirm: async request => {
      asked.push(request.tool)
      return false
    },
  })
  assert.equal(asked.length, 0)
  assert.equal(await readFile(join(cwd, 'auto.txt'), 'utf8'), 'ok')
  await assert.rejects(
    executeTool('bash', JSON.stringify({ command: 'echo hi' }), {
      cwd,
      permission: 'acceptEdits',
      confirm: async request => {
        asked.push(request.tool)
        return false
      },
    }),
    (error: unknown) => error instanceof RuntimeError && error.code === 'PERMISSION',
  )
  assert.deepEqual(asked, ['bash'])
})

test('未知工具与 todo_write：前者 TOOL 错误，后者不弹审批', async () => {
  const cwd = await workspace()
  const asked: string[] = []
  await assert.rejects(
    executeTool('not_a_tool', '{}', {
      cwd,
      permission: 'ask',
      confirm: async request => {
        asked.push(request.tool)
        return true
      },
    }),
    (error: unknown) => error instanceof RuntimeError && error.code === 'TOOL',
  )
  assert.equal(asked.length, 0)

  const written: unknown[][] = []
  await executeTool('todo_write', JSON.stringify({ todos: [{ content: 'a', status: 'pending' }] }), {
    cwd,
    permission: 'ask',
    confirm: async request => {
      asked.push(request.tool)
      return false
    },
    todos: {
      get items() { return [] },
      async replace(items) { written.push([...items]) },
    },
  })
  assert.deepEqual(asked, [])
  assert.deepEqual(written, [[{ content: 'a', status: 'pending' }]])
})
