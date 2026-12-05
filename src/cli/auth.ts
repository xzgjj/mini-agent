/**
 * `login` / `logout` against the DSH-shared credentials file.
 *
 * The key is written to `$DSH_HOME/.credentials.yaml` under the same ref DSH
 * uses (`DEEPSEEK_API_KEY`, ...), mode 0600. Values are never printed.
 */
import { createInterface } from 'node:readline/promises'

import { RuntimeError } from '../runtime/errors.ts'
import {
  credentialRef,
  credentialsPath,
  describeCredential,
  setCredential,
  unsetCredential,
} from '../settings/credentials.ts'
import { loadConfig, describeApiKey } from '../settings/config.ts'
import { textFlag, type ParsedArgs } from './args.ts'

/** `login` / `logout` */
export async function authCommand(parsed: ParsedArgs): Promise<number> {
  const config = await loadConfig()
  const provider = textFlag(parsed, 'provider') ?? config.model.provider
  // 用厂商自己的 env 名（HF_TOKEN、XAI_API_KEY…），与 DSH 的 credentials 条目对齐。
  // 账号（provider=account）与模型无关，单独一条引用，不参与任何模型请求。
  const ref = provider === 'account'
    ? 'MINI_AGENT_ACCOUNT'
    : (config.providers[provider]?.apiKeyEnv ?? credentialRef(provider))

  if (parsed.command === 'logout') {
    const removed = await unsetCredential(ref)
    process.stdout.write(removed ? `已从 ${credentialsPath()} 删除 ${ref}\n` : `${ref} 本来就不在凭据文件中\n`)
    return 0
  }

  if (parsed.flags.has('status')) {
    // 账号状态只看自己的凭据；模型 provider 才走 describeApiKey（含通用覆盖）。
    const status = provider === 'account'
      ? await describeCredential(ref)
      : await describeApiKey(provider, config.providers)
    process.stdout.write(status.configured
      ? `${status.ref}: configured（来源 ${status.source}${status.writable ? '' : '，只读'}）\n`
      : `${status.ref}: missing\n`)
    return 0
  }

  let value = textFlag(parsed, 'key')
  if (parsed.flags.has('key-stdin')) {
    value = await readKeyFromStdin()
  }
  if (value === null) {
    if (process.stdin.isTTY !== true) throw new RuntimeError('CONFIG', 'non-interactive login needs --key <value>')
    const rl = createInterface({ input: process.stdin, output: process.stderr })
    try {
      value = (await rl.question(`${ref}（输入会回显，建议改用环境变量）: `)).trim()
    } finally {
      rl.close()
    }
  }
  if (value === '') throw new RuntimeError('CONFIG', 'empty API key')
  await setCredential(ref, value)
  process.stdout.write(`已写入 ${credentialsPath()} · ${ref}（0600）\n`)
  process.stdout.write('DSH 与本工具共用该条目；环境变量优先级更高。\n')
  return 0
}

/** Read one line from a pipe without echoing it (desktop login path). */
async function readKeyFromStdin(): Promise<string> {
  if (process.stdin.isTTY === true) throw new RuntimeError('CONFIG', '--key-stdin is for piped input; use the interactive prompt')
  const rl = createInterface({ input: process.stdin, terminal: false })
  try {
    for await (const line of rl) return line.trim()
    return ''
  } finally {
    rl.close()
  }
}
