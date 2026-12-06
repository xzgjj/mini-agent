// 内置工具的最小单测：路径边界、读截断、编辑唯一性、审批、bash 超时。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { RuntimeError } from '../../src/runtime/errors.ts'
import { shellSpec } from '../../src/runtime/shell.ts'
import {
  BASH_DEFAULT_TIMEOUT_MS,
  executeTool,
  resolveInside,
  toolsForPermission,
} from '../../src/runtime/tools.ts'
import type { ToolContext } from '../../src/runtime/types.ts'

const roots: string[] = []
async function workspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-min-tools-'))
  roots.push(dir)
  return dir
}
after(async () => {
  await Promise.all(roots.map(dir => rm(dir, { recursive: true, force: true })))
})

function context(cwd: string, extra: Partial<ToolContext> = {}): ToolContext {
  return { cwd, permission: 'allow', ...extra }
}

test('resolveInside 拒绝逃出工作区', () => {
  const cwd = join(tmpdir(), 'dsh-min-guard')
  assert.throws(() => resolveInside(cwd, '../secret.txt'), (error: unknown) => error instanceof RuntimeError && error.code === 'PERMISSION')
  assert.equal(resolveInside(cwd, 'a/b.txt'), join(cwd, 'a', 'b.txt'))
})

test('write → read 回读带行号，edit 保留其余内容', async () => {
  const cwd = await workspace()
  await executeTool('write', JSON.stringify({ path: 'note.txt', content: 'one\ntwo\nthree' }), context(cwd))
  const read = await executeTool('read', JSON.stringify({ path: 'note.txt', offset: 2, limit: 1 }), context(cwd))
  assert.match(read.content, /2\ttwo/)
  await executeTool('edit', JSON.stringify({ path: 'note.txt', old_string: 'two', new_string: 'TWO' }), context(cwd))
  assert.equal(await readFile(join(cwd, 'note.txt'), 'utf8'), 'one\nTWO\nthree')
})

test('edit 多处匹配且未 replace_all → TOOL 错误', async () => {
  const cwd = await workspace()
  await writeFile(join(cwd, 'dup.txt'), 'a a', 'utf8')
  await assert.rejects(
    executeTool('edit', JSON.stringify({ path: 'dup.txt', old_string: 'a', new_string: 'b' }), context(cwd)),
    (error: unknown) => error instanceof RuntimeError && error.code === 'TOOL',
  )
  await executeTool('edit', JSON.stringify({ path: 'dup.txt', old_string: 'a', new_string: 'b', replace_all: true }), context(cwd))
  assert.equal(await readFile(join(cwd, 'dup.txt'), 'utf8'), 'b b')
})

test('permission=deny 时写入被拒，read 不受影响', async () => {
  const cwd = await workspace()
  await assert.rejects(
    executeTool('write', JSON.stringify({ path: 'x.txt', content: 'x' }), context(cwd, { permission: 'deny' })),
    (error: unknown) => error instanceof RuntimeError && error.code === 'PERMISSION',
  )
  await executeTool('write', JSON.stringify({ path: 'ok.txt', content: 'ok' }), context(cwd))
  const read = await executeTool('read', JSON.stringify({ path: 'ok.txt' }), context(cwd, { permission: 'deny' }))
  assert.match(read.content, /ok/)
})

test('permission=ask 且无交互 → 明确拒绝而不是挂起', async () => {
  const cwd = await workspace()
  await assert.rejects(
    executeTool('write', JSON.stringify({ path: 'x.txt', content: 'x' }), context(cwd, { permission: 'ask' })),
    (error: unknown) => error instanceof RuntimeError && /no interactive UI/.test(error.message),
  )
})

test('审批等待可被回合 signal 打断，迟到批准不写文件', async () => {
  const cwd = await workspace()
  const controller = new AbortController()
  let late: ((value: boolean) => void) | undefined
  const pending = executeTool(
    'write',
    JSON.stringify({ path: 'late.txt', content: 'x' }),
    context(cwd, {
      permission: 'ask',
      signal: controller.signal,
      confirm: () => new Promise<boolean>(resolve => { late = resolve }),
    }),
  )
  controller.abort(new RuntimeError('CANCELED', 'turn canceled'))
  await assert.rejects(pending, (error: unknown) => error instanceof RuntimeError && error.code === 'CANCELED')
  late?.(true)
  await assert.rejects(readFile(join(cwd, 'late.txt'), 'utf8'))
})

test('bash 返回退出码与输出；非法 timeout 被拒', async () => {
  const cwd = await workspace()
  const result = await executeTool('bash', JSON.stringify({ command: 'node -e "console.log(42)"', timeout: BASH_DEFAULT_TIMEOUT_MS }), context(cwd))
  assert.equal(result.isError, false)
  assert.match(result.content, /\[exit code: 0\]/u)
  assert.match(result.content, /42/)
  await assert.rejects(
    executeTool('bash', JSON.stringify({ command: 'x', timeout: 0 }), context(cwd)),
    (error: unknown) => error instanceof RuntimeError && error.code === 'TOOL',
  )
})

test('bash 走平台方言：win32 用 PowerShell，posix 用 /bin/sh', () => {
  const spec = shellSpec()
  if (process.platform === 'win32') {
    assert.match(spec.file, /pwsh|powershell/i)
    assert.ok(spec.args.includes('-Command'))
  } else {
    assert.equal(spec.file, '/bin/sh')
    assert.deepEqual(spec.args, ['-c'])
  }
})

test('bash 在 Windows 上能执行 PowerShell cmdlet（不再是 cmd.exe）', async () => {
  if (process.platform !== 'win32') return
  const cwd = await workspace()
  const out = await executeTool('bash', JSON.stringify({ command: 'Get-Location | Select-Object -ExpandProperty Path' }), context(cwd))
  assert.equal(out.isError, false)
  assert.match(out.content, /\[exit code: 0\]/u)
  assert.match(out.content, /dsh-min-tools-/i)
})

test('DSH_MIN_SHELL 覆盖解释器，参数按平台选择', () => {
  const win = shellSpec('win32', () => false, { DSH_MIN_SHELL: 'C:\\tools\\nu.exe' })
  assert.equal(win.file, 'C:\\tools\\nu.exe')
  assert.ok(win.args.includes('-Command'))
  const posix = shellSpec('linux', () => false, { DSH_MIN_SHELL: '/bin/bash' })
  assert.deepEqual(posix, { file: '/bin/bash', args: ['-c'] })
})

test('win32 优先 PowerShell 7，缺失时回落 powershell.exe', () => {
  const withPwsh = shellSpec('win32', path => path.endsWith('pwsh.exe'), { ProgramFiles: 'C:\\Program Files' })
  assert.match(withPwsh.file, /pwsh\.exe$/u)
  const fallback = shellSpec('win32', () => false, { ProgramFiles: 'C:\\Program Files' })
  assert.equal(fallback.file, 'powershell.exe')
})

test('toolsForPermission：plan 多给 exit_plan_mode，deny 只给 read', () => {
  assert.deepEqual(toolsForPermission('plan').map(tool => tool.function.name), ['read', 'read_image', 'exit_plan_mode'])
  assert.deepEqual(toolsForPermission('deny').map(tool => tool.function.name), ['read', 'read_image'])
  assert.deepEqual(toolsForPermission('ask').map(tool => tool.function.name), ['read', 'write', 'edit', 'todo_write', 'bash', 'read_image'])
})

test('exit_plan_mode：无 UI 报 PERMISSION，批准/拒绝由 hook 决定且不落盘', async () => {
  const cwd = await workspace()
  await assert.rejects(
    executeTool('exit_plan_mode', JSON.stringify({ plan: '1. 改 README' }), context(cwd, { permission: 'plan' })),
    (error: unknown) => error instanceof RuntimeError && /interactive approval UI/.test(error.message),
  )
  const approved = await executeTool(
    'exit_plan_mode',
    JSON.stringify({ plan: '1. 改 README' }),
    context(cwd, { permission: 'plan', approvePlan: async () => ({ approved: true }) }),
  )
  assert.match(approved.content, /approved the plan/)
  const rejected = await executeTool(
    'exit_plan_mode',
    JSON.stringify({ plan: '1. 改 README' }),
    context(cwd, { permission: 'plan', approvePlan: async () => ({ approved: false, feedback: '先补测试' }) }),
  )
  assert.match(rejected.content, /declined the plan/)
  assert.match(rejected.content, /先补测试/)
  assert.deepEqual(await readdir(cwd), [])
})

test('plan 模式只读：写入被拒且提示先出计划', async () => {
  const cwd = await workspace()
  await assert.rejects(
    executeTool('write', JSON.stringify({ path: 'x.txt', content: 'x' }), context(cwd, { permission: 'plan' })),
    (error: unknown) => error instanceof RuntimeError && error.code === 'PERMISSION' && /plan mode/.test(error.message),
  )
  await assert.rejects(
    executeTool('bash', JSON.stringify({ command: 'echo hi' }), context(cwd, { permission: 'plan' })),
    (error: unknown) => error instanceof RuntimeError && error.code === 'PERMISSION',
  )
})

test('acceptEdits：写入免审批，shell 仍需交互审批', async () => {
  const cwd = await workspace()
  const write = await executeTool('write', JSON.stringify({ path: 'auto.txt', content: 'ok' }), context(cwd, { permission: 'acceptEdits' }))
  assert.equal(write.isError, false)
  await assert.rejects(
    executeTool('bash', JSON.stringify({ command: 'echo hi' }), context(cwd, { permission: 'acceptEdits' })),
    (error: unknown) => error instanceof RuntimeError && /no interactive UI/.test(error.message),
  )
})

test('未知工具与坏 JSON 都是 TOOL 错误', async () => {
  const cwd = await workspace()
  await assert.rejects(executeTool('nope', '{}', context(cwd)), (error: unknown) => error instanceof RuntimeError && error.code === 'TOOL')
  await assert.rejects(executeTool('read', '{', context(cwd)), (error: unknown) => error instanceof RuntimeError && error.code === 'TOOL')
})

test('bash 超时保留已产生的部分输出，并标记 timed out', async () => {
  const cwd = await workspace()
  // 用 Node 脚本而不是 PowerShell/cmd 片段：Windows 与 POSIX runner 都能执行。
  await writeFile(
    join(cwd, 'slow.mjs'),
    "process.stdout.write('before-timeout\\n')\nsetTimeout(() => {}, 5000)\n",
    'utf8',
  )
  const out = await executeTool(
    'bash',
    JSON.stringify({ command: 'node slow.mjs', timeout: 1_500 }),
    context(cwd),
  )
  assert.equal(out.isError, true)
  assert.match(out.content, /before-timeout/u)
  assert.match(out.content, /\[timed out after 1500 ms\]/u)
})

test('read 超过字节预算时截断并给出续读提示', async () => {
  const cwd = await workspace()
  const line = `${'x'.repeat(199)}\n`
  await writeFile(join(cwd, 'large.txt'), line.repeat(400), 'utf8')
  const out = await executeTool('read', JSON.stringify({ path: 'large.txt' }), context(cwd))
  assert.equal(out.isError, false)
  assert.match(out.content, /Showing lines 1-\d+ of 400\. Use offset=\d+ to continue\./u)
  assert.ok(Buffer.byteLength(out.content, 'utf8') <= 51_200 + 200)
})

test('read 拒绝二进制文件，并允许 readRoots 内的外部路径', async () => {
  const cwd = await workspace()
  const outside = await workspace()
  await writeFile(join(cwd, 'blob.bin'), Buffer.from([0x61, 0x00, 0x62]))
  await assert.rejects(
    executeTool('read', JSON.stringify({ path: 'blob.bin' }), context(cwd)),
    (error: unknown) => error instanceof RuntimeError && /looks binary/u.test(error.message),
  )
  await writeFile(join(outside, 'allowed.txt'), 'outside\n', 'utf8')
  await assert.rejects(
    executeTool('read', JSON.stringify({ path: join(outside, 'allowed.txt') }), context(cwd)),
    (error: unknown) => error instanceof RuntimeError && error.code === 'PERMISSION',
  )
  const allowed = await executeTool('read', JSON.stringify({ path: join(outside, 'allowed.txt') }), context(cwd, { readRoots: [outside] }))
  assert.match(allowed.content, /outside/u)
})

test('todo_write：整表替换、拒绝重复与多个 in_progress', async () => {
  const cwd = await workspace()
  const writes: unknown[][] = []
  const todos = {
    get items() { return [] },
    async replace(items: readonly unknown[]) { writes.push([...items]) },
  }
  const out = await executeTool(
    'todo_write',
    JSON.stringify({ todos: [{ content: 'a', status: 'in_progress' }, { content: 'b', status: 'pending' }] }),
    context(cwd, { todos } as never),
  )
  assert.match(out.content, /Updated 2 tasks \(0 completed\)\./u)
  assert.deepEqual(writes[0], [{ content: 'a', status: 'in_progress' }, { content: 'b', status: 'pending' }])
  await assert.rejects(
    executeTool('todo_write', JSON.stringify({ todos: [{ content: 'a', status: 'pending' }, { content: 'a', status: 'completed' }] }), context(cwd, { todos } as never)),
    /duplicate todo content/u,
  )
  await assert.rejects(
    executeTool('todo_write', JSON.stringify({ todos: [{ content: 'a', status: 'in_progress' }, { content: 'b', status: 'in_progress' }] }), context(cwd, { todos } as never)),
    /at most one todo may be in_progress/u,
  )
})
