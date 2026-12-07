/**
 * 桌面更新检查（DSH DesktopUpdateCoordinator 的只读裁剪版）。
 *
 * 只做三件事：读远端最新 release、和当前版本比大小、把结果放进短缓存。
 * 不下载、不安装、不执行远端文件；网络与文件依赖全部注入，便于单测。
 * 自动检查失败保持安静：错误只在内存里，不写缓存、不打扰用户。
 */
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export const CACHE_SCHEMA = 1
/** 检查成功后的复用窗口：6 小时内不重复打网络。 */
export const CACHE_TTL_MS = 6 * 60 * 60 * 1000
/** 超过 30 天的缓存不再可信，直接丢弃。 */
export const CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
/** 崩溃遗留的临时文件只保留 1 小时。 */
export const TEMP_MAX_AGE_MS = 60 * 60 * 1000

const VERSION = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:[-+][0-9A-Za-z.-]+)?$/u

/** 解析三段版本；预发布后缀只保留在展示里，不参与大小比较。 */
export function parseVersion(value) {
  if (typeof value !== 'string') return null
  const match = VERSION.exec(value.trim())
  if (match === null) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

/** 新版返回 1，同版 0，旧版 -1；任一侧非法返回 null。 */
export function compareVersions(left, right) {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (a === null || b === null) return null
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] > b[index] ? 1 : -1
  }
  return 0
}

export function isNewer(candidate, current) {
  return compareVersions(candidate, current) === 1
}

/** 只接受 https 发布页；其他协议一律当无更新，避免打开任意 URL。 */
function httpsUrl(value) {
  if (typeof value !== 'string') return null
  try {
    const url = new URL(value)
    return url.protocol === 'https:' ? url.toString() : null
  } catch {
    return null
  }
}

/**
 * GitHub release 载荷 → 最小元数据。缺 tag/html_url 或 URL 非 https 返回 null。
 * @param payload - `GET /repos/:owner/:repo/releases/latest` 的 JSON。
 */
export function releaseFromPayload(payload) {
  if (payload === null || typeof payload !== 'object') return null
  const tag = typeof payload.tag_name === 'string' ? payload.tag_name.trim() : ''
  if (parseVersion(tag) === null) return null
  const url = httpsUrl(payload.html_url)
  if (url === null) return null
  return {
    version: tag.replace(/^v/iu, ''),
    url,
    name: typeof payload.name === 'string' ? payload.name.slice(0, 120) : ''
  }
}

function stateFrom(latest, currentVersion, checkedAt) {
  if (latest !== null && isNewer(latest.version, currentVersion)) {
    return { phase: 'available', version: latest.version, url: latest.url, checkedAt }
  }
  return { phase: 'current', version: currentVersion, checkedAt }
}

function validLatest(latest) {
  return latest === null || (
    typeof latest === 'object'
    && parseVersion(latest.version) !== null
    && httpsUrl(latest.url) !== null
  )
}

function validCache(value) {
  return value !== null
    && typeof value === 'object'
    && value.schema === CACHE_SCHEMA
    && Number.isFinite(value.checkedAt)
    && validLatest(value.latest)
}

/** 主进程只记录短错误，不把堆栈或响应体带进 UI。 */
function safeMessage(error) {
  const text = error instanceof Error ? error.message : String(error)
  return text.slice(0, 200)
}

/**
 * 有缓存用缓存，没有就请求一次；并发调用共享同一个 in-flight Promise。
 */
export class UpdateChecker {
  constructor(options) {
    this.currentVersion = String(options.currentVersion)
    this.cacheFile = String(options.cacheFile)
    this.fetchLatest = options.fetchLatest
    this.now = typeof options.now === 'function' ? options.now : Date.now
    this.ttl = Number.isFinite(options.ttl) ? options.ttl : CACHE_TTL_MS
    this.maxAge = Number.isFinite(options.maxAge) ? options.maxAge : CACHE_MAX_AGE_MS
    this.state = { phase: 'idle' }
    this.inflight = null
  }

  /** 只读快照：renderer 不会拿到内部对象引用。 */
  snapshot() {
    return { ...this.state }
  }

  /** @returns 检查后的展示状态；永不抛出。 */
  check(options = {}) {
    if (this.inflight !== null) return this.inflight
    this.inflight = this.run(options.force === true)
      .catch((error) => {
        this.state = { phase: 'error', message: safeMessage(error) }
        return this.snapshot()
      })
      .finally(() => { this.inflight = null })
    return this.inflight
  }

  async run(force) {
    const cached = await this.readCache()
    if (!force && cached !== null && this.now() - cached.checkedAt < this.ttl) {
      this.state = stateFrom(cached.latest, this.currentVersion, cached.checkedAt)
      return this.snapshot()
    }
    this.state = { phase: 'checking' }
    try {
      const latest = releaseFromPayload(await this.fetchLatest())
      const checkedAt = this.now()
      this.state = stateFrom(latest, this.currentVersion, checkedAt)
      await this.writeCache({ schema: CACHE_SCHEMA, checkedAt, latest })
    } catch (error) {
      this.state = { phase: 'error', message: safeMessage(error) }
    }
    return this.snapshot()
  }

  async readCache() {
    await this.cleanup()
    let text
    try {
      text = await readFile(this.cacheFile, 'utf8')
    } catch {
      return null
    }
    let value = null
    try {
      value = JSON.parse(text)
    } catch {
      await this.removeCache()
      return null
    }
    if (!validCache(value) || this.now() - value.checkedAt > this.maxAge) {
      await this.removeCache()
      return null
    }
    return value
  }

  async writeCache(value) {
    const temporary = `${this.cacheFile}.${String(process.pid)}.tmp`
    try {
      await mkdir(dirname(this.cacheFile), { recursive: true })
      await writeFile(temporary, `${JSON.stringify(value)}\n`, 'utf8')
      await rename(temporary, this.cacheFile)
    } catch {
      await rm(temporary, { force: true }).catch(() => undefined)
    }
  }

  async removeCache() {
    await rm(this.cacheFile, { force: true }).catch(() => undefined)
  }

  /** 崩溃遗留的 `update-check*.tmp` 超过 1 小时就删；清理失败不影响检查。 */
  async cleanup() {
    let names
    try {
      names = await readdir(dirname(this.cacheFile))
    } catch {
      return
    }
    const cutoff = this.now() - TEMP_MAX_AGE_MS
    for (const name of names) {
      if (!name.startsWith('update-check') || !name.endsWith('.tmp')) continue
      const path = join(dirname(this.cacheFile), name)
      try {
        const info = await stat(path)
        if (info.mtimeMs < cutoff) await rm(path, { force: true })
      } catch {
        // 别的进程同时删掉/占用都当作已清理。
      }
    }
  }
}
