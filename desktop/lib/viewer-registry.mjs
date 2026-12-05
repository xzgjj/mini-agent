/**
 * 渲染层资源视图注册表（viewer registry）。
 *
 * 描述符只属于渲染层：不进 `/tools` 投影、不带写审批。注册返回 disposer，
 * 重复 id 当场抛错；派发完全由 `viewer-match.mjs` 决定，容器只负责画。
 */

/** 内置描述符；priority 越大越先匹配，兜底 -100 且 detect 恒 false。 */
export const BUILTIN_VIEWERS = Object.freeze([
  { id: 'markdown', title: 'Markdown', exts: ['md', 'markdown'], priority: 20, fetchStrategy: 'fsRead' },
  { id: 'html', title: 'HTML', exts: ['html', 'htm'], priority: 15, fetchStrategy: 'custom' },
  { id: 'image', title: '图片', exts: ['png', 'jpg', 'jpeg', 'webp', 'gif'], priority: 10, fetchStrategy: 'mediaUrl' },
  {
    id: 'code',
    title: '代码',
    exts: ['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'rs', 'go', 'java', 'c', 'h', 'cpp', 'hpp', 'cs', 'rb', 'php', 'sh', 'ps1', 'sql', 'json', 'jsonl', 'yml', 'yaml', 'toml', 'xml', 'css', 'scss'],
    priority: 5,
    fetchStrategy: 'fsRead'
  },
  { id: 'text', title: '文本', exts: ['txt', 'log', 'ini', 'cfg', 'env'], priority: 0, fetchStrategy: 'fsRead' },
  { id: 'binary-download', title: '二进制', exts: [], priority: -100, fetchStrategy: 'binary-download', detect: () => false }
])

const STRATEGIES = ['none', 'fsRead', 'mediaUrl', 'custom', 'binary-download']

/** 冻结描述符的字段形状，坏描述符在注册时失败而不是渲染时崩。 */
function validate(descriptor) {
  if (descriptor === null || typeof descriptor !== 'object') throw new TypeError('viewer descriptor must be an object')
  const { id } = descriptor
  if (typeof id !== 'string' || id.trim() === '') throw new TypeError('viewer.id must be a non-empty string')
  assertField(descriptor, id)
  return descriptor
}

function assertField(descriptor, id) {
  if (!Array.isArray(descriptor.exts) || descriptor.exts.some(ext => typeof ext !== 'string')) {
    throw new TypeError(`viewer ${id}: exts must be string[]`)
  }
  if (descriptor.fetchStrategy !== undefined && !STRATEGIES.includes(descriptor.fetchStrategy)) {
    throw new TypeError(`viewer ${id}: unknown fetchStrategy ${String(descriptor.fetchStrategy)}`)
  }
  for (const key of ['detect', 'component']) {
    if (descriptor[key] !== undefined && typeof descriptor[key] !== 'function') {
      throw new TypeError(`viewer ${id}: ${key} must be a function`)
    }
  }
}

/**
 * 建一个注册表。`register` 返回 disposer；注销后不留孤儿。
 * 同 priority 按注册顺序稳定排序（Array.sort 在现代 V8 上是稳定的）。
 */
export function createViewerRegistry(initial = BUILTIN_VIEWERS) {
  const items = []
  const ids = new Set()

  function register(descriptor) {
    const valid = validate(descriptor)
    if (ids.has(valid.id)) throw new TypeError(`duplicate viewer id: ${valid.id}`)
    const entry = {
      priority: 0,
      fetchStrategy: 'none',
      ...valid,
      exts: [...valid.exts]
    }
    items.push(entry)
    ids.add(entry.id)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const index = items.indexOf(entry)
      if (index >= 0) items.splice(index, 1)
      ids.delete(entry.id)
    }
  }

  for (const descriptor of initial) register(descriptor)

  return {
    register,
    get(id) {
      return items.find(item => item.id === id) ?? null
    },
    /** 优先级降序快照；调用方不能改内部顺序。 */
    list() {
      return [...items].sort((left, right) => (right.priority ?? 0) - (left.priority ?? 0))
    },
    size() {
      return items.length
    }
  }
}
