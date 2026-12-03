// DSH 凭据复用：层序、脱敏、保留注释、锁下并发写、删除。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import {
  credentialRef,
  credentialsPath,
  describeCredential,
  parseCredentials,
  parseDotEnv,
  resolveCredential,
  setCredential,
  unsetCredential,
} from '../../src/settings/credentials.ts'

const dirs: string[] = []
after(async () => {
  await Promise.all(dirs.map(dir => rm(dir, { recursive: true, force: true })))
})

async function home(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-min-cred-'))
  dirs.push(dir)
  return dir
}

test('credentialRef 从 provider 派生 DSH 变量名', () => {
  assert.equal(credentialRef('deepseek'), 'DEEPSEEK_API_KEY')
  assert.equal(credentialRef('openai'), 'OPENAI_API_KEY')
  assert.equal(credentialRef('my-gateway'), 'MY_GATEWAY_API_KEY')
})

test('解析扁平 YAML 与 .env，引号被去掉', () => {
  const map = parseCredentials('# comment\nDEEPSEEK_API_KEY: "sk-1"\nOPENAI_API_KEY: sk-2\nempty:\n')
  assert.equal(map.get('DEEPSEEK_API_KEY'), 'sk-1')
  assert.equal(map.get('OPENAI_API_KEY'), 'sk-2')
  assert.equal(map.has('empty'), false)
  assert.equal(parseDotEnv('export A="x"\nB=y').get('A'), 'x')
})

test('层序：env > credentials > project .env > user .env', async () => {
  const root = await home()
  const project = await home()
  await writeFile(project + '/.env', 'DEMO_KEY=project\n', 'utf8')
  await writeFile(join(root, '.env'), 'DEMO_KEY=user\n', 'utf8')
  await writeFile(credentialsPath(root), 'DEMO_KEY: file\n', { encoding: 'utf8', mode: 0o600 })

  assert.equal((await resolveCredential('DEMO_KEY', project, root)).source, 'file')
  process.env['DEMO_KEY'] = 'env-value'
  try {
    const env = await resolveCredential('DEMO_KEY', project, root)
    assert.equal(env.source, 'env')
    assert.equal(env.value, 'env-value')
  } finally {
    delete process.env['DEMO_KEY']
  }
})

test('文件缺省时依次落到 project-env 与 user-env', async () => {
  const root = await home()
  const project = await home()
  await writeFile(join(root, '.env'), 'ONLY_USER=u\n', 'utf8')
  assert.equal((await resolveCredential('ONLY_USER', project, root)).source, 'user-env')
  await writeFile(project + '/.env', 'ONLY_USER=p\n', 'utf8')
  assert.equal((await resolveCredential('ONLY_USER', project, root)).source, 'project-env')
})

test('describe 只给 configured/source，不给值', async () => {
  const root = await home()
  await setCredential('DEMO_KEY', 'secret-value', root)
  const status = await describeCredential('DEMO_KEY', root, root)
  assert.deepEqual(status, { ref: 'DEMO_KEY', configured: true, source: 'file', writable: true })
  assert.ok(!JSON.stringify(status).includes('secret-value'))
})

test('set 保留注释与其它键，unset 只删目标键', async () => {
  const root = await home()
  await writeFile(credentialsPath(root), '# keep me\nA: 1\nB: 2\n', 'utf8')
  await setCredential('A', 'new', root)
  const text = await readFile(credentialsPath(root), 'utf8')
  assert.match(text, /# keep me/)
  assert.match(text, /B: 2/)
  await unsetCredential('B', root)
  const after = await readFile(credentialsPath(root), 'utf8')
  assert.ok(!after.includes('B: 2'))
  assert.match(after, /A: new/)
})

test('并发 set 两个键不会丢写（锁串行化）', async () => {
  const root = await home()
  await Promise.all([setCredential('ONE', '1', root), setCredential('TWO', '2', root)])
  const text = await readFile(credentialsPath(root), 'utf8')
  assert.match(text, /ONE: 1/)
  assert.match(text, /TWO: 2/)
})

test('login --key-stdin 从管道写入且不回显', async () => {
  const root = await home()
  const bin = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'dsh-min.mjs')
  const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveRun, reject) => {
    const child = spawn(process.execPath, [bin, 'login', '--provider', 'deepseek', '--key-stdin'], {
      env: { ...process.env, DSH_HOME: root, DEEPSEEK_API_KEY: '' },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += String(chunk) })
    child.stderr.on('data', chunk => { stderr += String(chunk) })
    child.on('error', reject)
    child.on('close', code => resolveRun({ code, stdout, stderr }))
    child.stdin.end(`sk-pipe-${process.pid}\n`)
  })

  assert.equal(result.code, 0, result.stderr)
  const text = await readFile(credentialsPath(root), 'utf8')
  assert.match(text, new RegExp(`DEEPSEEK_API_KEY: sk-pipe-${String(process.pid)}`))
  assert.ok(!result.stdout.includes('sk-pipe-'), 'stdout 不应回显密钥')
  assert.ok(!result.stderr.includes('sk-pipe-'), 'stderr 不应回显密钥')
})
