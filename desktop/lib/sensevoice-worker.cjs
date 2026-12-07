/**
 * SenseVoiceSmall + Silero VAD 独立识别进程（CJS，跑在打包内置 node.exe 上）。
 *
 * 只通过 IPC 收 WAV 路径，返回纯文本；模型常驻，避免每次录音都重新加载 240MB。
 * `SHERPA_ROOT` 由主进程传 unpacked 的 node_modules，打包后仍能 require 原生模块。
 */
'use strict'

const path = require('node:path')

function fail(message) {
  process.send({ type: 'error', message: String(message) })
}

function main() {
  const sherpaRoot = process.env.SHERPA_ROOT
  const modelDir = process.env.SENSE_MODEL_DIR
  if (!sherpaRoot || !modelDir) throw new Error('缺少 SHERPA_ROOT 或 SENSE_MODEL_DIR')
  const sherpa = require(path.join(sherpaRoot, 'sherpa-onnx-node'))

  const model = path.join(modelDir, 'model.int8.onnx')
  const tokens = path.join(modelDir, 'tokens.txt')
  const vad = path.join(modelDir, 'silero_vad.onnx')
  const loadedAt = performance.now()
  const recognizer = new sherpa.OfflineRecognizer({
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      senseVoice: { model, language: 'auto', useInverseTextNormalization: 1 },
      tokens,
      numThreads: 2,
      provider: 'cpu',
      debug: 0
    }
  })
  const detector = new sherpa.Vad({
    sileroVad: {
      model: vad,
      threshold: 0.5,
      minSilenceDuration: 0.5,
      minSpeechDuration: 0.25,
      maxSpeechDuration: 30,
      windowSize: 512
    },
    sampleRate: 16000,
    numThreads: 2,
    provider: 'cpu',
    debug: 0
  }, 31.5)

  /** 与 DSH worker 一致：VAD 切段、首段回补 0.3 秒、逐段识别后拼接。 */
  function transcribe(file) {
    const wave = sherpa.readWave(file)
    if (wave.sampleRate !== 16000) throw new Error('录音必须是 16k 采样率')
    const samples = wave.samples
    detector.reset()
    const started = performance.now()
    const texts = []
    const onsetPadding = Math.round(0.3 * 16000)
    let first = true
    const drain = () => {
      while (!detector.isEmpty()) {
        const segment = detector.front(false)
        let speech = segment.samples
        if (first) {
          first = false
          const from = Math.max(0, segment.start - onsetPadding)
          if (from < segment.start) {
            const restored = new Float32Array(segment.start - from + speech.length)
            restored.set(samples.subarray(from, segment.start))
            restored.set(speech, segment.start - from)
            speech = restored
          }
        }
        const stream = recognizer.createStream()
        stream.acceptWaveform({ sampleRate: 16000, samples: speech })
        recognizer.decode(stream)
        const text = String(recognizer.getResult(stream).text ?? '').trim()
        if (text !== '') texts.push(text)
        detector.pop()
      }
    }
    for (let offset = 0; offset < samples.length; offset += 512) {
      detector.acceptWaveform(samples.subarray(offset, offset + 512))
      drain()
    }
    detector.flush()
    drain()
    return {
      text: texts.join(' ').trim(),
      seconds: Number(((performance.now() - started) / 1000).toFixed(2))
    }
  }

  process.on('message', message => {
    if (message === null || typeof message !== 'object' || message.type !== 'transcribe') return
    try {
      const result = transcribe(message.file)
      process.send({ type: 'result', id: message.id, ...result })
    } catch (error) {
      process.send({ type: 'result', id: message.id, error: error instanceof Error ? error.message : String(error) })
    }
  })
  process.on('disconnect', () => process.exit(0))
  process.send({ type: 'ready', loadMs: Math.round(performance.now() - loadedAt) })
}

try {
  main()
} catch (error) {
  fail(error instanceof Error ? error.message : String(error))
  setTimeout(() => process.exit(1), 20)
}
