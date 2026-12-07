/**
 * 语音识别插件（SenseVoiceSmall + Silero VAD）。
 *
 * 插件状态、模型目录和下载都在主进程：renderer 只拿状态与进度，不接触文件系统。
 * 模型默认放在用户目录 `~/ai_model/models/sensevoice`；已存在时插件默认启用，
 * 不存在时保持关闭，由用户在 设置 > 插件 里主动下载。真实目录可由本机配置覆盖。
 */
import { fork } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { mkdtemp, rm as rmDir } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import { decodeWave, normalizeTranscript, VoiceError } from './voice-transcribe.mjs'

/**
 * 默认模型目录只放一个中性的用户目录；真实路径由本机
 * `%APPDATA%/mini-agent/speech-plugin.json` 或 MINI_AGENT_SENSE_MODEL_DIR 指定。
 * 不把某台机器的绝对路径写进仓库，避免随源码/远端泄漏本地配置。
 */
export const DEFAULT_MODEL_DIR = process.env.MINI_AGENT_SENSE_MODEL_DIR ?? join(homedir(), 'ai_model', 'models', 'sensevoice')
export const MODEL_ORIGINS = Object.freeze(['https://hf-mirror.com', 'https://huggingface.co'])

/** 与 DSH 同一模型源；大小和 SHA-256 用来拒绝半截文件与错版本。 */
export const MODEL_SPECS = Object.freeze([
  {
    name: 'model.int8.onnx',
    path: 'csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/model.int8.onnx',
    bytes: 239_233_841,
    sha256: 'C71F0CE00BEC95B07744E116345E33D8CBBE08CEF896382CF907BF4B51A2CD51'
  },
  {
    name: 'tokens.txt',
    path: 'csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/tokens.txt',
    bytes: 315_894,
    sha256: 'F449EB28DC567533D7FA59BE34E2ABCA8784F771850C78A47FB731A31429A1DC'
  },
  {
    name: 'silero_vad.onnx',
    path: 'csukuangfj/vad/resolve/main/silero_vad.onnx',
    bytes: 1_807_522,
    sha256: 'A35EBF52FD3CE5F1469B2A36158DBA761BC47B973EA3382B3186CA15B1F5AF28'
  }
])

const STATUS = Object.freeze({
  DISABLED: 'disabled',
  READY: 'ready',
  MISSING: 'missing',
  DOWNLOADING: 'downloading',
  LOADING: 'loading',
  ERROR: 'error'
})

/** 只看大小：239MB 的模型每次开关设置都做 SHA 太慢，下载完成时再校验。 */
export async function inspectModel(modelDir, statImpl = stat) {
  const missing = []
  if (typeof modelDir !== 'string' || modelDir.trim() === '') {
    return { ready: false, missing: MODEL_SPECS.map(spec => spec.name) }
  }
  for (const spec of MODEL_SPECS) {
    const target = join(modelDir, spec.name)
    const info = await statImpl(target).catch(() => null)
    if (info === null || info.isFile() !== true || info.size !== spec.bytes) missing.push(spec.name)
  }
  return { ready: missing.length === 0, missing }
}

function urlFor(spec, origin) {
  return `${origin.replace(/\/$/u, '')}/${spec.path}`
}

async function readJson(path, readImpl) {
  try {
    const value = JSON.parse(await readImpl(path, 'utf8'))
    return value !== null && typeof value === 'object' ? value : {}
  } catch {
    return {}
  }
}

async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true })
  const temp = `${path}.${String(process.pid)}.tmp`
  await writeFile(temp, JSON.stringify(value, null, 2), 'utf8')
  await rename(temp, path)
}

async function migrateTempFile(path) {
  await rm(`${path}.part`, { force: true }).catch(() => undefined)
}

async function fetchModelResponse(spec, origin, fetchImpl) {
  const response = await fetchImpl(urlFor(spec, origin))
  if (!response.ok || response.body === null) throw new Error(`HTTP ${String(response.status)}`)
  return response
}

/** 边读边写 `.part`，同一遍算 SHA；不把 240MB 全攒在内存里。 */
async function streamPart(response, part, spec, onProgress) {
  const headerBytes = Number(response.headers.get('content-length'))
  const total = Number.isFinite(headerBytes) && headerBytes > 0 ? headerBytes : spec.bytes
  const hash = createHash('sha256')
  const handle = await open(part, 'w')
  let received = 0
  try {
    const reader = response.body.getReader()
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done === true) break
      const value = Buffer.from(chunk.value)
      received += value.length
      hash.update(value)
      await handle.write(value)
      onProgress(received, total)
    }
  } finally {
    await handle.close()
  }
  if (received !== spec.bytes) throw new Error(`文件大小不对：${String(received)} / ${String(spec.bytes)}`)
  if (hash.digest('hex').toUpperCase() !== spec.sha256) throw new Error('SHA-256 校验失败')
}

/**
 * 下载一个模型文件：`.part` → 大小/SHA-256 校验 → 原子 rename。
 * `onProgress(bytes, total)` 只上报已落盘字节，不把整块内存攒到结束。
 */
export async function downloadModelFile(spec, directory, options = {}) {
  const fetchImpl = options.fetch ?? globalThis.fetch
  const origins = options.origins ?? MODEL_ORIGINS
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {}
  if (typeof fetchImpl !== 'function') throw new Error('当前运行时没有 fetch，无法下载模型')
  await mkdir(directory, { recursive: true })
  const target = join(directory, spec.name)
  const part = `${target}.part`
  await migrateTempFile(target)
  let lastError = null
  for (const origin of origins) {
    try {
      await streamPart(await fetchModelResponse(spec, origin, fetchImpl), part, spec, onProgress)
      await rename(part, target)
      return target
    } catch (error) {
      lastError = error
      await rm(part, { force: true }).catch(() => undefined)
    }
  }
  throw new Error(`下载 ${spec.name} 失败：${lastError instanceof Error ? lastError.message : String(lastError)}`)
}

/** 常驻 Worker：加载一次模型，IPC 串行识别。 */
export class SenseVoiceClient {
  constructor(options = {}) {
    this.nodePath = options.nodePath
    this.workerPath = resolve(options.workerPath)
    this.sherpaRoot = resolve(options.sherpaRoot)
    this.modelDir = options.modelDir
    this.forkImpl = typeof options.fork === 'function' ? options.fork : fork
    this.timeoutMs = options.timeoutMs ?? 120_000
    this.child = null
    this.ready = null
    this.pending = new Map()
    this.nextId = 1
    this.stderr = ''
  }

  start() {
    if (this.ready !== null) return this.ready
    this.ready = new Promise((resolvePromise, rejectPromise) => {
      let settled = false
      const done = (error) => {
        if (settled) return
        settled = true
        if (error) rejectPromise(error)
        else resolvePromise()
      }
      let child
      try {
        child = this.forkImpl(this.workerPath, [], {
          execPath: this.nodePath,
          env: {
            ...process.env,
            ELECTRON_RUN_AS_NODE: '1',
            SHERPA_ROOT: this.sherpaRoot,
            SENSE_MODEL_DIR: this.modelDir
          },
          stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
          windowsHide: true
        })
      } catch (error) {
        this.ready = null
        done(error)
        return
      }
      this.child = child
      this.stderr = ''
      const timer = setTimeout(() => {
        done(new Error('SenseVoice 模型加载超时'))
        this.stop()
      }, this.timeoutMs)
      this.#wireChild(child, timer, done)
    })
    return this.ready
  }

  #wireChild(child, timer, done) {
    child.stderr?.on('data', chunk => {
      this.stderr = (this.stderr + String(chunk)).slice(-2000)
    })
    child.on('message', message => this.#handleMessage(message, timer, done))
    child.on('error', error => {
      clearTimeout(timer)
      done(error)
      this.stop()
    })
    child.on('exit', (code, signal) => this.#handleExit(child, code, signal, timer, done))
  }

  #handleMessage(message, timer, done) {
    if (message?.type === 'ready') {
      clearTimeout(timer)
      done(null)
      return
    }
    if (message?.type === 'error') {
      clearTimeout(timer)
      done(new Error(message.message ?? 'SenseVoice 加载失败'))
      this.stop()
      return
    }
    if (message?.type === 'result') this.#handleResult(message)
  }

  #handleResult(message) {
    if (typeof message.id !== 'number') return
    const request = this.pending.get(message.id)
    if (request === undefined) return
    this.pending.delete(message.id)
    clearTimeout(request.timer)
    if (typeof message.error === 'string' && message.error !== '') request.reject(new Error(message.error))
    else request.resolve(message)
  }

  #handleExit(child, code, signal, timer, done) {
    clearTimeout(timer)
    if (this.child === child) this.child = null
    this.ready = null
    const error = new Error(`SenseVoice 进程退出（${String(code ?? signal)}）${this.stderr.trim() === '' ? '' : `：${this.stderr.trim()}`}`)
    done(error)
    for (const request of this.pending.values()) {
      clearTimeout(request.timer)
      request.reject(error)
    }
    this.pending.clear()
  }

  async request(file) {
    await this.start()
    if (this.child === null) throw new Error('SenseVoice 进程未就绪')
    const id = this.nextId
    this.nextId += 1
    return await new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        rejectPromise(new Error('SenseVoice 识别超时'))
      }, this.timeoutMs)
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer })
      this.child.send({ type: 'transcribe', id, file })
    })
  }

  stop() {
    const child = this.child
    this.child = null
    this.ready = null
    for (const request of this.pending.values()) {
      clearTimeout(request.timer)
      request.reject(new Error('SenseVoice 进程已停止'))
    }
    this.pending.clear()
    if (child !== null && child !== undefined) {
      try { child.kill() } catch { /* 已退出 */ }
    }
  }
}

/**
 * 设置页里的一个插件：启用/停用、模型检查、下载、加载和识别。
 * 所有耗时动作都不阻塞主进程事件循环（下载为异步流，识别在子进程）。
 */
export class SpeechPlugin {
  constructor(options = {}) {
    this.configFile = options.configFile
    this.defaultModelDir = options.defaultModelDir ?? DEFAULT_MODEL_DIR
    this.modelDir = this.defaultModelDir
    this.nodePath = options.nodePath
    this.workerPath = options.workerPath
    this.sherpaRoot = options.sherpaRoot
    this.readImpl = options.readFile ?? readFile
    this.statImpl = options.stat ?? stat
    this.fetchImpl = options.fetch
    this.onState = typeof options.onState === 'function' ? options.onState : () => {}
    this.enabled = false
    this.status = STATUS.DISABLED
    this.missing = MODEL_SPECS.map(spec => spec.name)
    this.progress = null
    this.message = ''
    this.client = null
    this.downloading = false
    this.tmpRoot = options.tmpRoot ?? tmpdir()
  }

  state() {
    return {
      enabled: this.enabled,
      status: this.status,
      modelDir: this.modelDir,
      missing: [...this.missing],
      progress: this.progress,
      message: this.message,
      loaded: this.client !== null && this.client.child !== null && this.client.ready !== null
    }
  }

  emit() {
    this.onState(this.state())
  }

  async init() {
    const config = await readJson(this.configFile, this.readImpl)
    if (typeof config.modelDir === 'string' && config.modelDir.trim() !== '') this.modelDir = resolve(config.modelDir)
    const inspection = await inspectModel(this.modelDir, this.statImpl)
    this.missing = inspection.missing
    this.enabled = typeof config.enabled === 'boolean' ? config.enabled : inspection.ready
    this.status = this.enabled ? (inspection.ready ? STATUS.READY : STATUS.MISSING) : STATUS.DISABLED
    this.emit()
    return this.state()
  }

  async save() {
    if (this.configFile === undefined || this.configFile === null) return
    await writeJson(this.configFile, { enabled: this.enabled, modelDir: this.modelDir })
  }

  async refresh() {
    const inspection = await inspectModel(this.modelDir, this.statImpl)
    this.missing = inspection.missing
    if (!this.enabled) this.status = STATUS.DISABLED
    else if (this.status === STATUS.DOWNLOADING || this.status === STATUS.LOADING) return this.state()
    else this.status = inspection.ready ? (this.client?.child ? STATUS.READY : STATUS.READY) : STATUS.MISSING
    this.emit()
    return this.state()
  }

  async setEnabled(value) {
    const enabled = value === true
    if (this.enabled === enabled && this.status !== STATUS.ERROR) return this.state()
    this.enabled = enabled
    this.message = ''
    await this.save().catch(() => undefined)
    if (!enabled) {
      this.stopClient()
      this.status = STATUS.DISABLED
      this.progress = null
      this.emit()
      return this.state()
    }
    const inspection = await inspectModel(this.modelDir, this.statImpl)
    this.missing = inspection.missing
    if (!inspection.ready) return await this.download()
    return await this.load()
  }

  async setModelDir(directory) {
    if (typeof directory !== 'string' || directory.trim() === '' || directory.includes('\u0000') || directory.length > 4096) {
      throw new TypeError('模型目录不合法')
    }
    this.stopClient()
    this.modelDir = resolve(directory.trim())
    this.progress = null
    this.message = ''
    await this.save().catch(() => undefined)
    const inspection = await inspectModel(this.modelDir, this.statImpl)
    this.missing = inspection.missing
    this.status = !this.enabled ? STATUS.DISABLED : inspection.ready ? STATUS.READY : STATUS.MISSING
    this.emit()
    return this.state()
  }

  async download() {
    if (this.downloading) return this.state()
    this.downloading = true
    this.enabled = true
    this.status = STATUS.DOWNLOADING
    this.progress = { file: '', downloaded: 0, total: MODEL_SPECS.reduce((sum, spec) => sum + spec.bytes, 0), ratio: 0 }
    this.message = ''
    this.emit()
    let done = 0
    const total = this.progress.total
    try {
      await mkdir(this.modelDir, { recursive: true })
      for (const spec of MODEL_SPECS) {
        const target = join(this.modelDir, spec.name)
        const existing = await this.statImpl(target).catch(() => null)
        if (existing?.isFile() === true && existing.size === spec.bytes) {
          done += spec.bytes
          continue
        }
        this.progress = { file: spec.name, downloaded: done, total, ratio: done / total }
        this.emit()
        await downloadModelFile(spec, this.modelDir, {
          fetch: this.fetchImpl,
          onProgress: (received) => {
            const current = done + received
            this.progress = { file: spec.name, downloaded: current, total, ratio: Math.min(1, current / total) }
            this.emit()
          }
        })
        done += spec.bytes
      }
      const inspection = await inspectModel(this.modelDir, this.statImpl)
      this.missing = inspection.missing
      if (!inspection.ready) throw new Error(`模型文件不完整：${inspection.missing.join('、')}`)
      this.progress = null
      await this.save().catch(() => undefined)
      return await this.load()
    } catch (error) {
      this.progress = null
      this.status = STATUS.ERROR
      this.message = error instanceof Error ? error.message : '模型下载失败'
      this.emit()
      return this.state()
    } finally {
      this.downloading = false
    }
  }

  async load() {
    if (!this.enabled) {
      this.status = STATUS.DISABLED
      this.emit()
      return this.state()
    }
    const inspection = await inspectModel(this.modelDir, this.statImpl)
    this.missing = inspection.missing
    if (!inspection.ready) {
      this.status = STATUS.MISSING
      this.message = '模型文件缺失，请先下载'
      this.emit()
      return this.state()
    }
    this.stopClient()
    this.status = STATUS.LOADING
    this.message = ''
    this.emit()
    try {
      this.client = new SenseVoiceClient({
        nodePath: this.nodePath,
        workerPath: this.workerPath,
        sherpaRoot: this.sherpaRoot,
        modelDir: this.modelDir
      })
      await this.client.start()
      this.status = STATUS.READY
      this.emit()
    } catch (error) {
      this.stopClient()
      this.status = STATUS.ERROR
      this.message = error instanceof Error ? error.message : '模型加载失败'
      this.emit()
    }
    return this.state()
  }

  async reload() {
    this.stopClient()
    if (!this.enabled) {
      this.status = STATUS.DISABLED
      this.emit()
      return this.state()
    }
    return await this.load()
  }

  stopClient() {
    if (this.client !== null) {
      this.client.stop()
      this.client = null
    }
  }

  /** 转写前的可读拒绝：插件关、模型缺、下载/加载中、加载失败各有各的说法。 */
  #assertUsable() {
    if (!this.enabled) {
      throw new VoiceError('VOICE_UNAVAILABLE', '语音识别插件未启用，请在 设置 > 插件 里开启')
    }
    if (this.status === STATUS.MISSING || this.missing.length > 0) {
      throw new VoiceError('VOICE_UNAVAILABLE', '语音模型未安装，请在 设置 > 插件 里下载')
    }
    if (this.status === STATUS.DOWNLOADING) {
      throw new VoiceError('VOICE_UNAVAILABLE', '语音模型正在下载，请稍后再试')
    }
    if (this.status === STATUS.LOADING) {
      throw new VoiceError('VOICE_UNAVAILABLE', '语音模型正在加载，请稍后再试')
    }
    if (this.status === STATUS.ERROR) {
      throw new VoiceError('VOICE_FAILED', this.message === '' ? '语音模型加载失败' : this.message)
    }
  }

  async #ensureReady() {
    this.#assertUsable()
    if (this.client !== null && this.client.child !== null) return
    const loaded = await this.load()
    if (loaded.status !== STATUS.READY) {
      throw new VoiceError('VOICE_FAILED', loaded.message === '' ? '语音模型加载失败' : loaded.message)
    }
  }

  async #recognize(file) {
    const result = await this.client.request(file)
    const text = normalizeTranscript(result.text)
    if (text === '') throw new VoiceError('VOICE_EMPTY', '没有识别到语音，请再说一次')
    return text
  }

  async transcribe(base64) {
    await this.#ensureReady()
    const bytes = decodeWave(base64)
    const directory = await mkdtemp(join(this.tmpRoot, 'mini-agent-sense-'))
    const file = join(directory, 'speech.wav')
    try {
      await writeFile(file, bytes)
      return await this.#recognize(file)
    } catch (error) {
      if (error instanceof VoiceError) throw error
      throw new VoiceError('VOICE_FAILED', error instanceof Error ? error.message : '语音识别失败')
    } finally {
      await rmDir(directory, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  dispose() {
    this.stopClient()
  }
}
