/**
 * 点击式语音输入的浏览器侧：麦克风采集 → 16k 单声道 WAV → 主进程识别。
 *
 * 只有点击麦克风才开始采集，停止后立刻释放轨道；不做常开、唤醒词或流式字幕。
 * 取消/切会话/销毁都会让迟到的识别结果失效。识别本身在
 * `lib/voice-transcribe.mjs`，这里不接触模型与文件。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./voice-wav.cjs'))
  else root.VoiceInput = factory(root.VoiceWav)
})(globalThis, function (VoiceWav) {
  'use strict'

  const FRAME = 4096

  /** 静音检测：全零或只有底噪时不把音频送去识别，直接给可读反馈。 */
  function rmsOf(samples) {
    if (samples.length === 0) return 0
    let sum = 0
    for (let index = 0; index < samples.length; index += 1) sum += samples[index] * samples[index]
    return Math.sqrt(sum / samples.length)
  }

  function messageOf(error) {    if (error === null || error === undefined) return '语音识别失败'
    if (typeof error === 'string') return error
    if (error.name === 'NotAllowedError' || error.name === 'SecurityError') {
      return '没有麦克风权限，请在系统设置里允许后重试'
    }
    if (error.name === 'NotFoundError' || error.name === 'OverconstrainedError') {
      return '没有找到可用的麦克风'
    }
    return String(error.message ?? error.code ?? '语音识别失败')
  }

  /**
   * @param options.transcribe - `(base64) => Promise<{text}>`，宿主注入的 IPC。
   * @param options.onTranscript - 识别成功后的草稿插入。
   * @param options.onError - 展示错误；不抛出到事件循环。
   * @param options.onState - 录音条状态（phase/elapsed/level）。
   */
  function create(options = {}) {
    const transcribe = typeof options.transcribe === 'function' ? options.transcribe : async () => ({ text: '' })
    const onTranscript = typeof options.onTranscript === 'function' ? options.onTranscript : () => {}
    const onError = typeof options.onError === 'function' ? options.onError : () => {}
    const onState = typeof options.onState === 'function' ? options.onState : () => {}

    let phase = 'idle'
    let runId = 0
    let stream = null
    let context = null
    let processor = null
    let source = null
    let mute = null
    let chunks = []
    let startedAt = 0
    let ticker = null
    let limiter = null
    let level = 0

    function emit() {
      onState({ phase, elapsed: startedAt === 0 ? 0 : Date.now() - startedAt, level })
    }

    function release() {
      if (ticker !== null) clearInterval(ticker)
      if (limiter !== null) clearTimeout(limiter)
      ticker = null
      limiter = null
      try { processor?.disconnect() } catch { /* 已断开 */ }
      try { source?.disconnect() } catch { /* 已断开 */ }
      try { mute?.disconnect() } catch { /* 已断开 */ }
      for (const track of stream?.getTracks() ?? []) track.stop()
      stream = null
      processor = null
      source = null
      mute = null
      if (context !== null) {
        void context.close().catch(() => undefined)
        context = null
      }
    }

    function finish() {
      phase = 'idle'
      startedAt = 0
      level = 0
      emit()
    }

    function fail(error, id) {
      if (id !== runId) return
      release()
      finish()
      onError(messageOf(error))
    }

    async function start() {
      if (phase !== 'idle') return
      runId += 1
      const id = runId
      phase = 'start'
      emit()
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true }
        })
        if (id !== runId) {
          for (const track of stream.getTracks()) track.stop()
          return
        }
        context = new AudioContext()
        source = context.createMediaStreamSource(stream)
        processor = context.createScriptProcessor(FRAME, 1, 1)
        mute = context.createGain()
        mute.gain.value = 0
        chunks = []
        processor.onaudioprocess = (event) => {
          const data = event.inputBuffer.getChannelData(0)
          chunks.push(new Float32Array(data))
          let sum = 0
          for (let index = 0; index < data.length; index += 1) sum += data[index] * data[index]
          level = Math.min(1, Math.sqrt(sum / Math.max(1, data.length)) * 4)
        }
        source.connect(processor)
        processor.connect(mute)
        mute.connect(context.destination)
        phase = 'recording'
        startedAt = Date.now()
        ticker = setInterval(emit, 200)
        limiter = setTimeout(() => { void stop() }, VoiceWav.MAX_SECONDS * 1000)
        emit()
      } catch (error) {
        fail(error, id)
      }
    }

    async function stop() {
      if (phase !== 'recording') return
      const id = runId
      const rate = context?.sampleRate ?? VoiceWav.TARGET_RATE
      const samples = new Float32Array(chunks.reduce((total, chunk) => total + chunk.length, 0))
      let offset = 0
      for (const chunk of chunks) {
        samples.set(chunk, offset)
        offset += chunk.length
      }
      chunks = []
      release()
      phase = 'transcribing'
      emit()
      if (samples.length < rate * 0.2 || rmsOf(samples) < 0.001) {
        fail('没有识别到语音，请再说一次', id)
        return
      }
      try {
        const wav = VoiceWav.encodeWav(VoiceWav.downsample(samples, rate))
        const result = await transcribe(VoiceWav.base64(wav))
        if (id !== runId) return
        const text = String(result?.text ?? '').trim()
        if (text === '') throw new Error('没有识别到语音，请再说一次')
        onTranscript(text)
        finish()
      } catch (error) {
        fail(error, id)
      }
    }

    function cancel() {
      runId += 1
      release()
      chunks = []
      if (phase !== 'idle') finish()
    }

    return { start, stop, cancel, destroy: cancel, get phase() { return phase } }
  }

  return { create }
})
