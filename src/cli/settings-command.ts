/**
 * `settings [show|set]`：读写 P23-4 的七项用户设置。
 *
 * 桌面设置页与脚本化调用共用这一条命令，避免 UI 直接改 config.json；
 * 所有取值都经 `src/settings/ui.ts` 的解析器校验，非法值在落盘前失败。
 */
import { RuntimeError } from '../runtime/errors.ts'
import { loadConfig, saveSubagentConfig, saveUiSettings } from '../settings/config.ts'
import type { SubagentConfig, UiSettings } from '../settings/ui.ts'
import type { ParsedArgs } from './args.ts'

const UI_KEYS = ['fontSize', 'locale', 'density'] as const
const SUBAGENT_KEYS = ['enabled', 'permission', 'maxDepth', 'maxConcurrent'] as const

export async function settingsCommand(parsed: ParsedArgs): Promise<number> {
  const action = parsed.positionals[0] ?? 'show'
  if (action === 'show') return await show(parsed.flags.has('json'))
  if (action === 'set') return await set(parsed)
  throw new RuntimeError('CONFIG', `unknown settings action: ${action} (show|set)`)
}

async function show(json: boolean): Promise<number> {
  const config = await loadConfig()
  const payload = {
    ui: { fontSize: config.ui.fontSize, locale: config.ui.locale, density: config.ui.density },
    subagent: config.subagent,
  }
  if (json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
    return 0
  }
  process.stdout.write(`ui.fontSize        ${String(payload.ui.fontSize)}\n`)
  process.stdout.write(`ui.locale          ${payload.ui.locale}\n`)
  process.stdout.write(`ui.density         ${payload.ui.density}\n`)
  process.stdout.write(`subagent.enabled   ${String(payload.subagent.enabled)}\n`)
  process.stdout.write(`subagent.permission ${payload.subagent.permission}\n`)
  process.stdout.write(`subagent.maxDepth  ${String(payload.subagent.maxDepth)}\n`)
  process.stdout.write(`subagent.maxConcurrent ${String(payload.subagent.maxConcurrent)}\n`)
  return 0
}

async function set(parsed: ParsedArgs): Promise<number> {
  const key = parsed.positionals[1] ?? ''
  const raw = parsed.positionals[2] ?? ''
  if (raw === '') throw new RuntimeError('CONFIG', 'settings set needs <key> <value>')
  if ((UI_KEYS as readonly string[]).includes(key)) {
    await saveUiSettings({ [key]: parseUi(key, raw) } as Partial<UiSettings>)
  } else if ((SUBAGENT_KEYS as readonly string[]).includes(key)) {
    await saveSubagentConfig({ [key]: parseSubagent(key, raw) } as Partial<SubagentConfig>)
  } else {
    throw new RuntimeError('CONFIG', `unknown settings key: ${key}`)
  }
  process.stdout.write(`已更新 ${key}\n`)
  return 0
}

function parseUi(key: string, raw: string): string | number {
  if (key === 'fontSize') return Number(raw)
  return raw
}

function parseSubagent(key: string, raw: string): string | number | boolean {
  if (key === 'enabled') return raw === 'true'
  if (key === 'maxDepth' || key === 'maxConcurrent') return Number(raw)
  return raw
}
