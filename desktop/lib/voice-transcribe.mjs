/**
 * 语音转写（主进程）：WAV 校验 → Windows 自带离线听写 → 文本。
 *
 * 用系统 `System.Speech` 的 DictationGrammar，不联网、不下载模型、不执行远端文件；
 * 中文 Windows 使用已安装的 zh-CN 识别器。只接受 16k 单声道 PCM16 WAV，
 * 单段 ≤ 30 秒，临时文件每次用完即删。失败以 `VoiceError.code` 收口：
 * `VOICE_UNAVAILABLE` / `VOICE_EMPTY` / `VOICE_FAILED`。
 */
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const MAX_AUDIO_BYTES = 8 * 1024 * 1024
export const MAX_SECONDS = 31
const MAX_TEXT = 5000
const POWERSHELL = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')

const SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Speech
$engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine
$engine.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))
$engine.SetInputToWaveFile($env:MINI_AGENT_ASR_WAV)
$result = $engine.Recognize()
if ($null -eq $result) { exit 3 }
if ([string]::IsNullOrWhiteSpace($result.Text)) { exit 3 }
[Console]::Out.Write($result.Text)
$engine.Dispose()
`
const ENCODED = Buffer.from(SCRIPT, 'utf16le').toString('base64')

export class VoiceError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'VoiceError'
    this.code = code
  }
}

/** 按 RIFF 块扫描，兼容 SAPI 在 fmt 后多出的 2 字节 cbSize。 */
function readWaveLayout(bytes) {
  let offset = 12
  let format = null
  let dataBytes = 0
  let chunks = 0
  while (offset + 8 <= bytes.length && chunks < 32) {
    chunks += 1
    const id = bytes.toString('ascii', offset, offset + 4)
    const size = bytes.readUInt32LE(offset + 4)
    const start = offset + 8
    if (id === 'fmt ' && start + 16 <= bytes.length) {
      format = {
        channels: bytes.readUInt16LE(start + 2),
        sampleRate: bytes.readUInt32LE(start + 4),
        bits: bytes.readUInt16LE(start + 14)
      }
    } else if (id === 'data') {
      dataBytes = Math.min(size, bytes.length - start)
      break
    }
    offset = start + size + (size % 2)
  }
  return { format, dataBytes }
}

function checkPayload(base64) {
  if (typeof base64 !== 'string' || base64.length === 0) {
    throw new VoiceError('VOICE_EMPTY', '没有收到录音数据')
  }
  if (base64.length > Math.ceil((MAX_AUDIO_BYTES * 4) / 3) + 4) {
    throw new VoiceError('VOICE_FAILED', '录音过大（上限 8MB）')
  }
  const bytes = Buffer.from(base64, 'base64')
  if (bytes.length < 44 || bytes.length > MAX_AUDIO_BYTES) {
    throw new VoiceError('VOICE_EMPTY', '录音数据不完整')
  }
  if (bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE') {
    throw new VoiceError('VOICE_FAILED', '录音格式不是 WAV')
  }
  return bytes
}

function checkFormat(bytes) {
  const { format, dataBytes } = readWaveLayout(bytes)
  if (format === null) throw new VoiceError('VOICE_FAILED', '录音缺少 fmt 块')
  const { channels, sampleRate, bits } = format
  if (channels !== 1 || sampleRate !== 16_000 || bits !== 16) {
    throw new VoiceError('VOICE_FAILED', '录音必须是 16k 单声道 PCM16')
  }
  if (dataBytes === 0) {
    throw new VoiceError('VOICE_EMPTY', '录音为空')
  }
  if (dataBytes / 32_000 > MAX_SECONDS) {
    throw new VoiceError('VOICE_FAILED', '录音超过 30 秒')
  }
}

/** 校验 base64 负载；不是合规 WAV 就直接拒绝，不落盘。 */
export function decodeWave(base64) {
  const bytes = checkPayload(base64)
  checkFormat(bytes)
  return bytes
}

/** SAPI 的听写结果可能带换行/多空格；统一成一行，限长。 */
export function normalizeTranscript(text) {
  return String(text ?? '').replace(/\s+/gu, ' ').trim().slice(0, MAX_TEXT)
}

function failure(error) {
  return error instanceof VoiceError ? error : new VoiceError('VOICE_FAILED', '语音识别失败')
}

/**
 * @param result - `{code, stdout, stderr}`；code 是进程退出码，ENOENT 用 `missing` 表达。
 */
export function parseRecognizerResult(result) {
  if (result.missing === true) {
    throw new VoiceError('VOICE_UNAVAILABLE', '系统未提供 Windows PowerShell，无法调用离线听写')
  }
  if (result.failed === true || (result.code !== 0 && result.code !== 3)) {
    throw new VoiceError('VOICE_FAILED', normalizeTranscript(result.stderr).slice(0, 200) || '语音识别进程失败')
  }
  const text = normalizeTranscript(result.stdout)
  if (result.code === 3 || text === '') {
    throw new VoiceError('VOICE_EMPTY', '没有识别到语音，请再说一次')
  }
  return text
}

function runPowerShell(file, execFileImpl) {
  return new Promise((resolve) => {
    execFileImpl(POWERSHELL, [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy', 'Bypass',
      '-EncodedCommand', ENCODED
    ], {
      timeout: 45_000,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
      env: { ...process.env, MINI_AGENT_ASR_WAV: file }
    }, (error, stdout, stderr) => {
      const missing = error !== null && error !== undefined && error.code === 'ENOENT'
      const code = typeof error?.code === 'number' ? error.code : 0
      resolve({ code, missing, failed: error !== null && error !== undefined, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
}

/** 一次录音一次临时目录；无论成功失败都删掉。 */
export class VoiceTranscriber {
  constructor(options = {}) {
    this.execFile = typeof options.execFile === 'function' ? options.execFile : execFile
    this.tmpRoot = options.tmpRoot ?? tmpdir()
    this.platform = options.platform ?? process.platform
  }

  async transcribe(base64) {
    if (this.platform !== 'win32') {
      throw new VoiceError('VOICE_UNAVAILABLE', '语音输入当前只支持 Windows')
    }
    const bytes = decodeWave(base64)
    const directory = await mkdtemp(join(this.tmpRoot, 'mini-agent-voice-'))
    const file = join(directory, 'speech.wav')
    try {
      await writeFile(file, bytes)
      return parseRecognizerResult(await runPowerShell(file, this.execFile))
    } catch (error) {
      throw failure(error)
    } finally {
      await rm(directory, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}
