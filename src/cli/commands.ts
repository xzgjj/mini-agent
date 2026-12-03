/**
 * Non-interactive subcommands: sessions, model, doctor, update.
 * Each returns a process exit code; none of them prompts.
 */
import { spawnSync } from 'node:child_process'
import { access } from 'node:fs/promises'

import { RuntimeError } from '../runtime/errors.ts'
import { SessionStore } from '../runtime/store.ts'
import {
  PROVIDERS,
  configPath,
  homeDir,
  loadConfig,
  modelChoices,
  saveModel,
} from '../settings/config.ts'
import type { ParsedArgs } from './args.ts'
import { VERSION } from '../version.ts'
import { credentialRef, describeCredential } from '../settings/credentials.ts'

/** `sessions [list|show|rm|new]` */
export async function sessionsCommand(parsed: ParsedArgs): Promise<number> {
  const store = new SessionStore()
  const action = parsed.positionals[0] ?? 'list'
  if (action === 'list') {
    const metas = await store.list()
    if (parsed.flags.has('json')) {
      process.stdout.write(`${JSON.stringify(metas, null, 2)}\n`)
      return 0
    }
    if (metas.length === 0) {
      process.stdout.write('没有会话。用 dsh-min -p "..." --save 或交互模式创建。\n')
      return 0
    }
    for (const meta of metas) {
      process.stdout.write(`${meta.id}  ${meta.createdAt.slice(0, 16)}  ${meta.model.padEnd(22)}  ${meta.title || '(无标题)'}\n`)
    }
    return 0
  }
  if (action === 'show') {
    const id = parsed.positionals[1]
    if (id === undefined) throw new RuntimeError('CONFIG', 'sessions show needs a session id')
    const session = await store.load(id)
    process.stdout.write(`# ${session.meta.id} ${session.meta.title}\n# ${session.meta.cwd} · ${session.meta.model}\n`)
    if (session.checkpoint !== null) {
      process.stdout.write(`# 压缩检查点：前 ${String(session.checkpoint.upto)} 条已摘要（${session.checkpoint.at}）\n`)
    }
    process.stdout.write('\n')
    for (const message of session.messages) {
      const content = message.content ?? ''
      process.stdout.write(`[${message.role}] ${content.slice(0, 500)}${content.length > 500 ? '…' : ''}\n`)
    }
    return 0
  }
  if (action === 'rm') {
    const id = parsed.positionals[1]
    if (id === undefined) throw new RuntimeError('CONFIG', 'sessions rm needs a session id')
    await store.remove(id)
    process.stdout.write(`已删除 ${id}\n`)
    return 0
  }
  if (action === 'new') {
    const meta = await store.create({ cwd: process.cwd(), model: (await loadConfig()).model.model })
    process.stdout.write(`${meta.id}\n`)
    return 0
  }
  throw new RuntimeError('CONFIG', `unknown sessions action: ${action} (list|show|rm|new)`)
}

/** `model [show|list|set <provider/model|model>]` */
export async function modelCommand(parsed: ParsedArgs): Promise<number> {
  const action = parsed.positionals[0] ?? 'show'
  if (action === 'list') {
    for (const choice of modelChoices()) {
      process.stdout.write(`${choice.provider.padEnd(10)} ${choice.model.padEnd(18)} ${choice.baseUrl}\n`)
    }
    return 0
  }
  if (action === 'show') {
    const config = await loadConfig()
    const payload = {
      provider: config.model.provider,
      model: config.model.model,
      baseUrl: config.model.baseUrl,
      permission: config.permission,
      apiKey: config.apiKey === '' ? 'missing' : 'configured',
      configPath: configPath(),
    }
    if (parsed.flags.has('json')) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
    else for (const [key, value] of Object.entries(payload)) process.stdout.write(`${key.padEnd(12)} ${value}\n`)
    return 0
  }
  if (action === 'set') {
    const value = parsed.positionals[1]
    if (value === undefined) throw new RuntimeError('CONFIG', 'model set needs <provider/model> or <model>')
    if (value.includes('/')) {
      const [provider, ...rest] = value.split('/')
      const model = rest.join('/')
      if (!provider || !model) throw new RuntimeError('CONFIG', 'model set needs provider/model')
      await saveModel({ provider, model, baseUrl: PROVIDERS[provider]?.baseUrl ?? (await loadConfig()).model.baseUrl })
      process.stdout.write(`已切换到 ${provider}/${model}\n`)
    } else {
      await saveModel({ model: value })
      process.stdout.write(`已切换到模型 ${value}\n`)
    }
    return 0
  }
  throw new RuntimeError('CONFIG', `unknown model action: ${action} (show|list|set)`)
}

/** `doctor` — environment report; never prints secret values. */
export async function doctorCommand(parsed: ParsedArgs): Promise<number> {
  const config = await loadConfig()
  const store = new SessionStore()
  const sessions = await store.list()
  const git = spawnSync('git', ['--version'], { encoding: 'utf8' })
  const configExists = await access(configPath()).then(() => true, () => false)
  const credential = await describeCredential(credentialRef(config.model.provider))
  const rows: [string, string][] = [
    ['version', VERSION],
    ['node', process.version],
    ['home', homeDir()],
    ['config', configExists ? configPath() : `${configPath()} (missing, defaults in use)`],
    ['provider', config.model.provider],
    ['model', config.model.model],
    ['baseUrl', config.model.baseUrl],
    ['apiKey', config.apiKey === '' ? 'missing' : 'configured'],
    ['credential', `${credential.ref} (${credential.source})`],
    ['permission', config.permission],
    ['sessions', `${String(sessions.length)} in ${store.root}`],
    ['git', git.status === 0 ? git.stdout.trim() : 'not available'],
  ]
  if (parsed.flags.has('json')) {
    process.stdout.write(`${JSON.stringify(Object.fromEntries(rows), null, 2)}\n`)
  } else {
    for (const [key, value] of rows) process.stdout.write(`${key.padEnd(12)} ${value}\n`)
  }
  return 0
}

/** `update` — installation-aware guidance, no self-modifying magic. */
export async function updateCommand(parsed: ParsedArgs): Promise<number> {
  if (parsed.flags.has('check')) {
    process.stdout.write(`当前版本 ${VERSION}；检查最新版本请运行: npm view mini-agent version\n`)
    return 0
  }
  process.stdout.write(
    `升级方式（按安装渠道选一个）:\n` +
    `  npm 安装:   npm install -g mini-agent@latest\n` +
    `  源码安装:   git -C <repo> pull && npm install && npm run build\n` +
    `安装脚本:   powershell -File scripts/install.ps1  或  sh scripts/install.sh\n`,
  )
  return 0
}

/** Convenience for `whoami` before P3 owns the credential store. */
export async function whoamiCommand(parsed: ParsedArgs): Promise<number> {
  const config = await loadConfig()
  const payload = { provider: config.model.provider, model: config.model.model, apiKey: config.apiKey === '' ? 'missing' : 'configured' }
  if (parsed.flags.has('json')) process.stdout.write(`${JSON.stringify(payload)}\n`)
  else process.stdout.write(`${payload.provider}/${payload.model} (key ${payload.apiKey})\n`)
  return 0
}
