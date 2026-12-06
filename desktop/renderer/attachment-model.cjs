/**
 * 附件纯模型：类型/大小/数量准入、上限常量、发送时的提示词拼装。
 *
 * 数字与 DSH `attachment-local` 保持一致：单张图片 5 MB、单条消息 20 张、
 * 图片总量 100 MB；文本附件按 256 KB/个、20 个封顶（超出由主进程再核一遍）。
 * 这里不读文件、不碰 DOM，主进程 `lib/attachments.mjs` 是唯一落盘与读取出口。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.AttachmentModel = factory()
})(globalThis, function () {
  'use strict'

  const LIMITS = Object.freeze({
    maxFiles: 20,
    maxImageBytes: 5 * 1024 * 1024,
    maxImages: 20,
    maxImageTotalBytes: 100 * 1024 * 1024,
    maxTextBytes: 256 * 1024,
    maxTextFiles: 20,
    // 单条消息里内联的文本总量；20 × 256 KB 全塞进提示词会把上下文挤爆。
    maxInlineBytes: 512 * 1024
  })

  const IMAGE_TYPES = Object.freeze({
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif'
  })

  const TEXT_EXTENSIONS = Object.freeze([
    'txt', 'md', 'markdown', 'json', 'jsonl', 'csv', 'tsv', 'log', 'yaml', 'yml', 'toml', 'ini', 'env',
    'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'rs', 'go', 'java', 'c', 'h', 'cc', 'cpp', 'hpp',
    'sh', 'ps1', 'sql', 'html', 'css', 'xml', 'diff', 'patch'
  ])

  /** 路径 → 小写扩展名（没有扩展名返回空串）。 */
  function extensionOf(name) {
    const text = String(name ?? '')
    const index = text.lastIndexOf('.')
    if (index < 0 || index === text.length - 1) return ''
    return text.slice(index + 1).toLowerCase()
  }

  /** 单个文件的类别：图片 / 文本 / 其它（其它一律拒绝）。 */
  function kindOf(name) {
    const ext = extensionOf(name)
    if (IMAGE_TYPES[ext] !== undefined) return 'image'
    if (TEXT_EXTENSIONS.includes(ext)) return 'text'
    return 'other'
  }

  function mimeOf(name) {
    return IMAGE_TYPES[extensionOf(name)] ?? 'text/plain'
  }

  /** 已选附件 → 计数与字节，用于准入判断。 */
  function summarize(items) {
    const list = Array.isArray(items) ? items : []
    let images = 0
    let texts = 0
    let imageBytes = 0
    for (const item of list) {
      if (item?.kind === 'image') {
        images += 1
        imageBytes += Number(item.size) || 0
      } else {
        texts += 1
      }
    }
    return { total: list.length, images, texts, imageBytes }
  }

  /**
   * 一批候选（主进程给的 `{ path, name, size }`）能不能进当前附件列表。
   *
   * `path` 是附件的身份：发送时图片只递路径给主进程，文本也靠它读内容。
   * 候选缺路径就没有可用的东西，整条拒收而不是收半个附件。
   * @returns `{ kept, rejected }`，`rejected` 里带人话原因。
   */
  function acceptBatch(current, candidates) {
    const kept = []
    const rejected = []
    const state = summarize(current)
    for (const candidate of Array.isArray(candidates) ? candidates : []) {
      const name = String(candidate?.name ?? '附件')
      const path = typeof candidate?.path === 'string' ? candidate.path : ''
      const size = Number(candidate?.size) || 0
      const kind = kindOf(name)
      if (path === '') {
        rejected.push({ name, reason: '缺少文件路径' })
        continue
      }
      if (kind === 'other') {
        rejected.push({ name, reason: '不支持这种类型' })
        continue
      }
      if (kind === 'image' && size > LIMITS.maxImageBytes) {
        rejected.push({ name, reason: '单张图片超过 5 MB' })
        continue
      }
      if (kind === 'text' && size > LIMITS.maxTextBytes) {
        rejected.push({ name, reason: '文本超过 256 KB' })
        continue
      }
      if (state.total >= LIMITS.maxFiles) {
        rejected.push({ name, reason: `最多 ${String(LIMITS.maxFiles)} 个附件` })
        continue
      }
      if (kind === 'image' && state.images >= LIMITS.maxImages) {
        rejected.push({ name, reason: `最多 ${String(LIMITS.maxImages)} 张图片` })
        continue
      }
      if (kind === 'image' && state.imageBytes + size > LIMITS.maxImageTotalBytes) {
        rejected.push({ name, reason: '图片总量超过 100 MB' })
        continue
      }
      if (kind === 'text' && state.texts >= LIMITS.maxTextFiles) {
        rejected.push({ name, reason: `最多 ${String(LIMITS.maxTextFiles)} 个文本` })
        continue
      }
      kept.push({ path, name, size, kind, mime: mimeOf(name) })
      state.total += 1
      if (kind === 'image') {
        state.images += 1
        state.imageBytes += size
      } else {
        state.texts += 1
      }
    }
    return { kept, rejected }
  }

  const UNITS = ['B', 'KB', 'MB', 'GB']

  /** 1234567 → `1.2 MB`，与设置页同一套写法。 */
  function formatBytes(bytes) {
    let value = Number(bytes) || 0
    let unit = 0
    while (value >= 1024 && unit < UNITS.length - 1) {
      value /= 1024
      unit += 1
    }
    return `${unit === 0 ? String(value) : value.toFixed(1)} ${UNITS[unit]}`
  }

  /** UTF-8 字节数（渲染层没有 Buffer）。 */
  function byteLength(text) {
    return new TextEncoder().encode(String(text)).length
  }

  /** 属性值里的 `&"<>` 要转义，否则文件名能把提示词结构撑坏。 */
  function escapeAttribute(value) {
    return String(value ?? '')
      .replaceAll('&', '&amp;')
      .replaceAll('"', '&quot;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
  }

  /** 正文只挡 `&` 与尖括号，保留原样的换行与缩进。 */
  function escapeText(value) {
    return String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  }

  /**
   * 发送时的提示词：正文 + 每个附件的标记块。
   * 文本附件内联内容（模型与 read 工具都能直接用），图片只给路径与元信息。
   * 内联总量超过 `LIMITS.maxInlineBytes` 时后面的附件只留路径，并写明原因。
   * @param text - 用户正文（可为空）。
   * @param items - 已读取的附件：`{ name, path, size, kind, mime, text? }`。
   */
  function composePrompt(text, items) {
    const body = typeof text === 'string' ? text.trim() : ''
    const list = Array.isArray(items) ? items : []
    if (list.length === 0) return body
    let inlineBytes = 0
    const blocks = list.map(item => {
      const head = `name="${escapeAttribute(item.name)}" path="${escapeAttribute(item.path)}" bytes="${String(item.size)}" kind="${item.kind}"`
      if (item.kind !== 'text') return `<attachment ${head} mime="${escapeAttribute(item.mime ?? '')}"/>`
      if (typeof item.text !== 'string') return `<attachment ${head} note="内容读取失败，只能给路径"/>`
      const size = byteLength(item.text)
      if (inlineBytes + size > LIMITS.maxInlineBytes) {
        return `<attachment ${head} note="内联总量已达上限，这里只给路径，需要时自行读取"/>`
      }
      inlineBytes += size
      return `<attachment ${head}>\n${escapeText(item.text)}\n</attachment>`
    })
    const head = `用户随消息附带了 ${String(list.length)} 个附件，内容如下（路径为绝对路径，可直接读取）：`
    return [body, head, ...blocks].filter(part => part !== '').join('\n\n')
  }

  return {
    LIMITS,
    IMAGE_TYPES,
    TEXT_EXTENSIONS,
    extensionOf,
    kindOf,
    mimeOf,
    summarize,
    acceptBatch,
    formatBytes,
    composePrompt
  }
})
