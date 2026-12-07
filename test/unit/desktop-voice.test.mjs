// 语音输入：WAV 编码/降采样/草稿拼接，以及主进程 WAV 校验与识别结果收口。
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'

import {
  VoiceError,
  VoiceTranscriber,
  decodeWave,
  normalizeTranscript,
  parseRecognizerResult
} from '../../desktop/lib/voice-transcribe.mjs'

const require = createRequire(import.meta.url)
const VoiceWav = require('../../desktop/renderer/voice-wav.cjs')

let root

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'mini-agent-voice-test-'))
})

after(async () => {
  await rm(root, { recursive: true, force: true })
})

function wavBase64(samples = new Float32Array([0, 0.5, -0.5])) {
  return Buffer.from(VoiceWav.encodeWav(samples)).toString('base64')
}

describe('WAV 编码与草稿拼接', () => {
  it('写出 16k 单声道 PCM16 头与样本', () => {
    const bytes = VoiceWav.encodeWav(new Float32Array([0, 0.5, -0.5]))
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    assert.equal(Buffer.from(bytes.subarray(0, 4)).toString('ascii'), 'RIFF')
    assert.equal(Buffer.from(bytes.subarray(8, 12)).toString('ascii'), 'WAVE')
    assert.equal(view.getUint16(22, true), 1)
    assert.equal(view.getUint32(24, true), 16_000)
    assert.equal(view.getUint16(34, true), 16)
    assert.equal(view.getUint32(40, true), 6)
    assert.equal(view.getInt16(46, true), 16_384)
  })

  it('降采样到 16k 并保留幅度', () => {
    const input = new Float32Array([1, 1, 1, 1, 1, 1, 1, 1])
    const output = VoiceWav.downsample(input, 32_000)
    assert.equal(output.length, 4)
    for (const value of output) assert.equal(value, 1)
  })

  it('草稿拼接不制造双空格，也不吞已有换行', () => {
    assert.equal(VoiceWav.appendTranscript('', ' 你好 '), '你好')
    assert.equal(VoiceWav.appendTranscript('前面', '后面'), '前面 后面')
    assert.equal(VoiceWav.appendTranscript('前面 ', '后面'), '前面 后面')
    assert.equal(VoiceWav.appendTranscript('前面\n', '后面'), '前面\n后面')
    assert.equal(VoiceWav.appendTranscript('前面', '   '), '前面')
  })

  it('录音时间固定两位', () => {
    assert.equal(VoiceWav.formatElapsed(0), '00:00')
    assert.equal(VoiceWav.formatElapsed(65_000), '01:05')
  })
})

describe('主进程 WAV 校验', () => {
  it('接受合法的 16k 单声道 WAV', () => {
    const bytes = decodeWave(wavBase64())
    assert.equal(bytes.length, 50)
  })

  it('接受 SAPI 在 fmt 后附加 cbSize 的 WAV', () => {
    const base = Buffer.from(VoiceWav.encodeWav(new Float32Array([0, 0.5, -0.5])))
    const withFact = Buffer.concat([base.subarray(0, 36), Buffer.alloc(2), base.subarray(36)])
    withFact.writeUInt32LE(18, 16)
    withFact.writeUInt32LE(withFact.readUInt32LE(4) + 2, 4)
    assert.equal(withFact.readUInt32LE(42), 6)
    const bytes = decodeWave(withFact.toString('base64'))
    assert.equal(bytes.length, 52)
  })

  it('拒绝非 WAV、立体声与空数据', () => {
    assert.throws(() => decodeWave(''), error => error.code === 'VOICE_EMPTY')
    assert.throws(() => decodeWave(Buffer.from('not a wav').toString('base64')), error => error.code === 'VOICE_EMPTY')
    const stereo = VoiceWav.encodeWav(new Float32Array([0, 0]))
    new DataView(stereo.buffer).setUint16(22, 2, true)
    assert.throws(() => decodeWave(Buffer.from(stereo).toString('base64')), error => error.code === 'VOICE_FAILED')
  })

  it('识别文本压成一行并限长', () => {
    assert.equal(normalizeTranscript('  你好\n世界  '), '你好 世界')
    assert.equal(normalizeTranscript('x'.repeat(6000)).length, 5000)
  })

  it('退出码与缺 PowerShell 映射成闭集错误码', () => {
    assert.equal(parseRecognizerResult({ code: 0, stdout: ' 你好 ', stderr: '' }), '你好')
    assert.throws(() => parseRecognizerResult({ code: 3, stdout: '', stderr: '' }), error => error.code === 'VOICE_EMPTY' && /没有识别到语音/u.test(error.message))
    assert.throws(() => parseRecognizerResult({ code: 0, stdout: '', stderr: '' }), error => error.code === 'VOICE_EMPTY' && /没有识别到语音/u.test(error.message))
    assert.throws(() => parseRecognizerResult({ code: 1, stdout: '', stderr: 'no recognizer' }), error => error.code === 'VOICE_FAILED')
    assert.throws(() => parseRecognizerResult({ missing: true, code: 0, stdout: '', stderr: '' }), error => error.code === 'VOICE_UNAVAILABLE')
  })
})

describe('转写编排', () => {
  it('写临时 WAV、调用 PowerShell、返回文本并删目录', async () => {
    let seen = ''
    const transcriber = new VoiceTranscriber({
      tmpRoot: root,
      platform: 'win32',
      execFile: (_file, _args, _options, callback) => {
        seen = _options.env.MINI_AGENT_ASR_WAV
        callback(null, '你好世界', '')
      }
    })
    const text = await transcriber.transcribe(wavBase64())
    assert.equal(text, '你好世界')
    assert.ok(seen.includes('speech.wav'))
    const names = await readdir(root)
    assert.deepEqual(names, [])
  })

  it('非 Windows 直接返回 VOICE_UNAVAILABLE', async () => {
    const transcriber = new VoiceTranscriber({ tmpRoot: root, platform: 'linux' })
    await assert.rejects(transcriber.transcribe(wavBase64()), error => error instanceof VoiceError && error.code === 'VOICE_UNAVAILABLE')
  })

  it('识别进程失败仍会清理临时目录', async () => {
    const transcriber = new VoiceTranscriber({
      tmpRoot: root,
      platform: 'win32',
      execFile: (_file, _args, _options, callback) => callback(new Error('boom'), '', 'boom')
    })
    await assert.rejects(transcriber.transcribe(wavBase64()), error => error.code === 'VOICE_FAILED')
    assert.deepEqual(await readdir(root), [])
  })
})
