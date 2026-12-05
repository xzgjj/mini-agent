/**
 * 余额 / 额度查询（Balance）。
 *
 * 只用「厂商账单 API + 本地 API 凭据」，不依赖账号登录：
 *   DeepSeek    GET /user/balance
 *   OpenRouter  GET /api/v1/credits（需要 Management key）
 *   Kimi        GET /v1/users/me/balance
 *   SiliconFlow GET /v1/user/info
 *
 * DSH 的「账号与余额」走 platform.deepseek.com 的登录 grant
 * （x-dsh-auth-token），mini-agent 不持有那份会话，所以无法复用；
 * 这里也不落盘任何账号 token，只在单次请求里使用 API key，且从不出现在输出里。
 */
import { RuntimeError } from '../runtime/errors.ts'
import type { ResolvedConfig } from './config.ts'
import { apiKeyFor } from './config.ts'
import { resolveCredential } from './credentials.ts'
import type { ProviderPreset } from './catalog.ts'

/** 余额形态：钱包余额（充值 + 赠金）或 credits 额度。 */
export type BalanceKind = 'wallet' | 'credits'

export type BalanceStatus = 'ok' | 'missing' | 'unsupported' | 'error'

/** 稳定错误码，UI 与测试都按它分支，不解析厂商原文。 */
export type BalanceErrorCode =
  | 'AUTH'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'RATE_LIMIT'
  | 'HTTP'
  | 'TIMEOUT'
  | 'NETWORK'
  | 'PROTOCOL'

export interface BalanceItem {
  currency: string
  /** 可用总额；credits 形态下是剩余额度。 */
  total: number
  /** 赠金余额；不适用时为 null。 */
  granted: number | null
  /** 充值余额；不适用时为 null。 */
  toppedUp: number | null
}

export interface CreditsSummary {
  total: number
  used: number
  remaining: number
}

export interface ProviderBalance {
  id: string
  label: string
  configured: boolean
  /** 该厂商是否有可调用的余额接口（与请求成功与否无关）。 */
  supported: boolean
  status: BalanceStatus
  kind: BalanceKind | null
  items: BalanceItem[]
  credits: CreditsSummary | null
  /** 厂商侧是否报告「还有可用余额」。 */
  isAvailable: boolean | null
  error: BalanceErrorCode | null
  /** 给 UI 的一句话说明（不含厂商原文与凭据）。 */
  hint: string | null
  checkedAt: string | null
}

export interface BalanceSnapshot {
  checkedAt: string
  currentProvider: string
  providers: ProviderBalance[]
}

interface BalanceQueryOptions {
  fetchImpl?: typeof fetch
  timeoutMs?: number
  now?: () => Date
}

interface CollectBalancesOptions extends BalanceQueryOptions {
  /** 只查一家；未知 id 直接报 CONFIG。 */
  providerId?: string | null
}

const DEFAULT_TIMEOUT_MS = 8_000

interface ParsedBalance {
  kind: BalanceKind
  items: BalanceItem[]
  credits: CreditsSummary | null
  isAvailable: boolean | null
}

interface BalanceRoute {
  url: string
  parse: (payload: unknown, preset: ProviderPreset) => ParsedBalance
}

/** 已知厂商的账单接口；未知端点返回 null，UI 显示「不支持」。 */
export function balanceRoute(preset: ProviderPreset): BalanceRoute | null {
  const host = hostOf(preset.baseURL)
  if (host === '') return null
  const origin = originOf(preset.baseURL)
  if (preset.id === 'deepseek' || host === 'api.deepseek.com') {
    return { url: `${origin}/user/balance`, parse: parseDeepSeek }
  }
  if (host === 'openrouter.ai') {
    return { url: `${origin}/api/v1/credits`, parse: parseOpenRouter }
  }
  if (host === 'api.moonshot.ai' || host === 'api.moonshot.cn') {
    return { url: `${origin}/v1/users/me/balance`, parse: parseMoonshot }
  }
  if (host === 'api.siliconflow.cn' || host === 'api.siliconflow.com') {
    return { url: `${origin}/v1/user/info`, parse: parseSiliconFlow }
  }
  return null
}

/** 一家厂商的一次查询；凭据为空时只报 missing，不发请求。 */
export async function queryProviderBalance(
  preset: ProviderPreset,
  apiKey: string,
  options: BalanceQueryOptions = {},
): Promise<ProviderBalance> {
  const base = emptyRow(preset, apiKey !== '')
  if (apiKey === '') {
    return { ...base, status: 'missing', hint: '未配置 API 凭据，去「模型」页写入 key' }
  }
  const route = balanceRoute(preset)
  if (route === null) {
    return { ...base, status: 'unsupported', hint: '该厂商未提供 API 余额接口，套餐额度请到厂商控制台查看' }
  }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const now = options.now ?? (() => new Date())
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, timeoutMs)
  try {
    const response = await fetchImpl(route.url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      redirect: 'error',
      signal: controller.signal,
    })
    if (!response.ok) return failure(base, httpError(response.status), describeStatus(response.status))
    const payload = await readJson(response)
    if (payload === null) return failure(base, 'PROTOCOL', '返回内容不是合法 JSON')
    try {
      return {
        ...base,
        supported: true,
        status: 'ok',
        checkedAt: now().toISOString(),
        ...route.parse(payload, preset),
      }
    } catch {
      return failure(base, 'PROTOCOL', '厂商返回的余额格式无法识别')
    }
  } catch {
    if (controller.signal.aborted) return failure(base, 'TIMEOUT', '查询超时，请稍后重试')
    return failure(base, 'NETWORK', '网络不可达或连接被拒绝')
  } finally {
    clearTimeout(timer)
  }
}

/** 所有已配置厂商 + 置顶的 DeepSeek；DeepSeek 永远排第一。 */
export async function collectBalances(
  config: ResolvedConfig,
  options: CollectBalancesOptions = {},
): Promise<BalanceSnapshot> {
  const all = Object.values(config.providers)
  const wanted = options.providerId ?? null
  if (wanted !== null && !all.some(preset => preset.id === wanted)) {
    throw new RuntimeError('CONFIG', `unknown provider "${wanted}"`)
  }
  const resolved = await Promise.all(
    all
      .filter(preset => preset.disabled !== true)
      .map(async preset => ({ preset, apiKey: await balanceApiKey(preset, config) })),
  )
  const visible = resolved
    .filter(item => (wanted !== null
      ? item.preset.id === wanted
      : item.preset.id === 'deepseek' || item.preset.id === config.model.provider || item.apiKey !== ''))
    .sort((left, right) => rank(left.preset.id, config.model.provider) - rank(right.preset.id, config.model.provider)
      || left.preset.id.localeCompare(right.preset.id))
  const providers = await Promise.all(
    visible.map(item => queryProviderBalance(item.preset, item.apiKey, options)),
  )
  return {
    checkedAt: (options.now ?? (() => new Date()))().toISOString(),
    currentProvider: config.model.provider,
    providers,
  }
}

/** 终端直读：每行一家，金额带币种，不打印完整响应。 */
export function formatBalanceText(snapshot: BalanceSnapshot): string {
  const lines = [`余额 · ${snapshot.checkedAt} · 当前 ${snapshot.currentProvider}`]
  for (const row of snapshot.providers) {
    if (row.status === 'ok') {
      const money = row.items.map(item => `${item.currency} ${item.total.toFixed(2)}`).join(' / ')
      const extra = row.kind === 'credits' && row.credits !== null
        ? `（已用 ${row.credits.used.toFixed(2)} / 总额 ${row.credits.total.toFixed(2)}）`
        : walletExtra(row)
      lines.push(`${row.label.padEnd(18)} ${money}${extra}`)
      continue
    }
    if (row.status === 'missing') {
      lines.push(`${row.label.padEnd(18)} 未配置凭据`)
      continue
    }
    if (row.status === 'unsupported') {
      lines.push(`${row.label.padEnd(18)} 不支持（${row.hint ?? '无余额接口'}）`)
      continue
    }
    lines.push(`${row.label.padEnd(18)} 查询失败（${row.error ?? 'UNKNOWN'}）`)
  }
  return lines.join('\n')
}

function walletExtra(row: ProviderBalance): string {
  const item = row.items[0]
  if (item === undefined) return ''
  const parts: string[] = []
  if (item.granted !== null) parts.push(`赠金 ${item.granted.toFixed(2)}`)
  if (item.toppedUp !== null) parts.push(`充值 ${item.toppedUp.toFixed(2)}`)
  return parts.length === 0 ? '' : `（${parts.join(' · ')}）`
}

/**
 * 当前模型沿用 `DSH_MIN_API_KEY` 的通用覆盖；别家只认自己的 env/凭据条目，
 * 避免把一把通用 key 发给一串不相关的厂商。
 */
async function balanceApiKey(preset: ProviderPreset, config: ResolvedConfig): Promise<string> {
  if (preset.id === config.model.provider) return await apiKeyFor(preset.id, config.providers)
  return (await resolveCredential(preset.apiKeyEnv)).value
}

function rank(id: string, current: string): number {  if (id === 'deepseek') return 0
  if (id === current) return 1
  return 2
}

function emptyRow(preset: ProviderPreset, configured: boolean): ProviderBalance {
  return {
    id: preset.id,
    label: preset.label,
    configured,
    supported: false,
    status: 'error',
    kind: null,
    items: [],
    credits: null,
    isAvailable: null,
    error: null,
    hint: null,
    checkedAt: null,
  }
}

function failure(base: ProviderBalance, error: BalanceErrorCode, hint: string): ProviderBalance {
  return { ...base, supported: true, status: 'error', error, hint }
}

async function readJson(response: Response): Promise<unknown | null> {
  try {
    return await response.json()
  } catch {
    return null
  }
}

function httpError(status: number): BalanceErrorCode {
  if (status === 401) return 'AUTH'
  if (status === 403) return 'FORBIDDEN'
  if (status === 404) return 'NOT_FOUND'
  if (status === 429) return 'RATE_LIMIT'
  return 'HTTP'
}

function describeStatus(status: number): string {
  if (status === 401) return 'API 凭据无效或已过期'
  if (status === 403) return '凭据无权限（OpenRouter 余额需要 Management key）'
  if (status === 404) return '余额接口不存在，可能不是官方端点'
  if (status === 429) return '查询太频繁，请稍后重试'
  return `厂商返回异常状态（HTTP ${String(status)}）`
}

function parseDeepSeek(payload: unknown): ParsedBalance {
  const root = asRecord(payload)
  const infos = root?.['balance_infos']
  if (!Array.isArray(infos) || infos.length === 0) throw new Error('deepseek: missing balance_infos')
  const items = infos.map(info => {
    const row = asRecord(info)
    const total = money(row?.['total_balance'])
    if (total === null) throw new Error('deepseek: missing total_balance')
    return {
      currency: text(row?.['currency']) ?? 'CNY',
      total,
      granted: money(row?.['granted_balance']),
      toppedUp: money(row?.['topped_up_balance']),
    }
  })
  const available = root?.['is_available']
  return {
    kind: 'wallet',
    items,
    credits: null,
    isAvailable: typeof available === 'boolean' ? available : null,
  }
}

function parseOpenRouter(payload: unknown): ParsedBalance {
  const data = asRecord(asRecord(payload)?.['data'])
  const total = money(data?.['total_credits'])
  const used = money(data?.['total_usage'])
  if (total === null || used === null) throw new Error('openrouter: missing credits')
  const remaining = round2(total - used)
  return {
    kind: 'credits',
    items: [{ currency: 'USD', total: remaining, granted: null, toppedUp: null }],
    credits: { total, used, remaining },
    isAvailable: remaining > 0,
  }
}

function parseMoonshot(payload: unknown, preset: ProviderPreset): ParsedBalance {
  const data = asRecord(asRecord(payload)?.['data'])
  const available = money(data?.['available_balance'])
  if (available === null) throw new Error('moonshot: missing available_balance')
  const currency = hostOf(preset.baseURL) === 'api.moonshot.cn' ? 'CNY' : 'USD'
  return {
    kind: 'wallet',
    items: [{
      currency,
      total: available,
      granted: money(data?.['voucher_balance']),
      toppedUp: money(data?.['cash_balance']),
    }],
    credits: null,
    isAvailable: available > 0,
  }
}

function parseSiliconFlow(payload: unknown): ParsedBalance {
  const data = asRecord(asRecord(payload)?.['data'])
  const total = money(data?.['totalBalance']) ?? money(data?.['balance'])
  if (total === null) throw new Error('siliconflow: missing totalBalance')
  return {
    kind: 'wallet',
    items: [{
      currency: 'CNY',
      total,
      granted: money(data?.['balance']),
      toppedUp: money(data?.['chargeBalance']),
    }],
    credits: null,
    isAvailable: total > 0,
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

/** 厂商金额既可能是 number，也可能是字符串；只接受有限数值。 */
function money(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string' || value.trim() === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function hostOf(raw: string): string {
  try {
    return new URL(raw).hostname.toLowerCase()
  } catch {
    return ''
  }
}

function originOf(raw: string): string {
  try {
    return new URL(raw).origin
  } catch {
    return ''
  }
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}
