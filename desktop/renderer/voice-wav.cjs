/**
 * 语音输入的纯数据处理：降采样、PCM16 WAV 编码、草稿拼接。
 *
 * 不碰 DOM、不碰麦克风，浏览器与 Node 都能跑；录音与识别在
 * `voice-input.cjs`（采集）和 `lib/voice-transcribe.mjs`（识别）。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.VoiceWav = factory()
})(globalThis, function () {
  'use strict'

  const TARGET_RATE = 16_000
  const MAX_SECONDS = 30

  /** 线性插值到 16k；源已是 16k 时原样返回。 */
  function downsample(samples, fromRate, toRate = TARGET_RATE) {
    const input = samples instanceof Float32Array ? samples : new Float32Array(samples ?? [])
    if (fromRate === toRate || input.length === 0) return input
    const ratio = fromRate / toRate
    const length = Math.max(1, Math.floor(input.length / ratio))
    const output = new Float32Array(length)
    for (let index = 0; index < length; index += 1) {
      const position = index * ratio
      const left = Math.floor(position)
      const right = Math.min(input.length - 1, left + 1)
      const mix = position - left
      output[index] = input[left] * (1 - mix) + input[right] * mix
    }
    return output
  }

  /** 单声道 Float32（-1..1）→ 44 字节头 + PCM16 小端。 */
  function encodeWav(samples, sampleRate = TARGET_RATE) {
    const input = samples instanceof Float32Array ? samples : new Float32Array(samples ?? [])
    const bytes = new Uint8Array(44 + input.length * 2)
    const view = new DataView(bytes.buffer)
    const ascii = (offset, text) => {
      for (let index = 0; index < text.length; index += 1) view.setUint8(offset + index, text.charCodeAt(index))
    }
    ascii(0, 'RIFF')
    view.setUint32(4, 36 + input.length * 2, true)
    ascii(8, 'WAVE')
    ascii(12, 'fmt ')
    view.setUint32(16, 16, true)
    view.setUint16(20, 1, true)
    view.setUint16(22, 1, true)
    view.setUint32(24, sampleRate, true)
    view.setUint32(28, sampleRate * 2, true)
    view.setUint16(32, 2, true)
    view.setUint16(34, 16, true)
    ascii(36, 'data')
    view.setUint32(40, input.length * 2, true)
    for (let index = 0; index < input.length; index += 1) {
      const clamped = Math.max(-1, Math.min(1, input[index]))
      view.setInt16(44 + index * 2, Math.round(clamped * 32767), true)
    }
    return bytes
  }

  /** 把识别文字接到草稿末尾：不吞用户已有空格，也不制造双空格。 */
  function appendTranscript(existing, transcript) {
    const left = String(existing ?? '')
    const right = String(transcript ?? '').trim()
    if (right === '') return left
    if (left.trim() === '') return right
    return /[\s\n]$/u.test(left) ? left + right : `${left} ${right}`
  }

  /** 录音条的时间：mm:ss，超过一小时只显示 mm:ss 也够用。 */
  function formatElapsed(ms) {
    const seconds = Math.max(0, Math.floor(Number(ms) / 1000))
    return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`
  }

  function base64(bytes) {
    const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes ?? [])
    let binary = ''
    for (let offset = 0; offset < input.length; offset += 0x8000) {
      binary += String.fromCharCode(...input.subarray(offset, offset + 0x8000))
    }
    return btoa(binary)
  }

  return { TARGET_RATE, MAX_SECONDS, downsample, encodeWav, appendTranscript, formatElapsed, base64 }
})
